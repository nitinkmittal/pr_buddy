import asyncio
import fnmatch
import os
import ssl

import httpx

PR_FIELDS = """
  id number title url isDraft state createdAt updatedAt
  author { __typename login avatarUrl }
  repository { nameWithOwner }
  additions deletions changedFiles
  reviewDecision
  mergeable
  totalCommentsCount
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
  }
  latestReviews(first: 20) { nodes { author { login } state submittedAt } }
"""

# Search returns IDs only: heavy fields make GitHub search silently drop results.
SEARCH_QUERY = """
query($reviewQuery: String!, $mineQuery: String!) {
  viewer { login avatarUrl }
  rateLimit { remaining resetAt }
  toReview: search(query: $reviewQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
  mine: search(query: $mineQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
}
"""

DETAILS_QUERY = f"""
query($ids: [ID!]!) {{
  nodes(ids: $ids) {{ ... on PullRequest {{ {PR_FIELDS} }} }}
}}
"""
DETAILS_BATCH = 10
SEARCH_LIMIT = 100
SEARCH_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 2

PR_STATE_QUERY = """
query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id state merged } }
}
"""


class GitHubError(Exception):
    pass


class PartialResultsError(GitHubError):
    """GitHub search dropped results; the caller should keep its last snapshot."""


def build_search_queries(settings: dict) -> tuple[str, str]:
    base = "is:pr is:open archived:false"
    review_filter = "review-requested:@me" if settings["include_team_requests"] else "user-review-requested:@me"
    draft_filter = "" if settings["include_drafts"] else " draft:false"
    return f"{base} {review_filter}{draft_filter}", f"{base} author:@me"


def parse_pull_request(node: dict) -> dict:
    commit = (node.get("commits") or {}).get("nodes") or [{}]
    commit = commit[-1].get("commit") or {}
    rollup = commit.get("statusCheckRollup") or {}
    reviewers = []
    for req in (node.get("reviewRequests") or {}).get("nodes") or []:
        reviewer = req.get("requestedReviewer") or {}
        name = reviewer.get("login") or (f"team:{reviewer['slug']}" if reviewer.get("slug") else None)
        if name:
            reviewers.append(name)
    reviews = [
        {"author": (r.get("author") or {}).get("login", "ghost"), "state": r["state"], "submitted_at": r.get("submittedAt")}
        for r in (node.get("latestReviews") or {}).get("nodes") or []
    ]
    author = node.get("author") or {}
    return {
        "id": node["id"],
        "number": node["number"],
        "title": node["title"],
        "url": node["url"],
        "repo": node["repository"]["nameWithOwner"],
        "author": author.get("login", "ghost"),
        "author_avatar": author.get("avatarUrl"),
        "is_bot": author.get("__typename") == "Bot" or author.get("login", "").endswith("[bot]"),
        "additions": node.get("additions") or 0,
        "deletions": node.get("deletions") or 0,
        "changed_files": node.get("changedFiles") or 0,
        "is_draft": node.get("isDraft", False),
        "created_at": node.get("createdAt"),
        "updated_at": node.get("updatedAt"),
        "review_decision": node.get("reviewDecision"),
        "mergeable": node.get("mergeable"),
        "comments": node.get("totalCommentsCount") or 0,
        "head_sha": commit.get("oid"),
        "checks": rollup.get("state"),
        "pending_reviewers": reviewers,
        "reviews": reviews,
    }


def check_repo_allowed(repo: str, include: list[str], exclude: list[str]) -> bool:
    repo = repo.lower()
    if include and not any(fnmatch.fnmatch(repo, p.lower()) for p in include):
        return False
    return not any(fnmatch.fnmatch(repo, p.lower()) for p in exclude)


def filter_pull_requests(prs: list[dict], settings: dict) -> list[dict]:
    return [pr for pr in prs if check_repo_allowed(pr["repo"], settings["repo_include"], settings["repo_exclude"])]


def build_ssl_context() -> ssl.SSLContext:
    # httpx defaults to certifi; honour SSL_CERT_FILE so corporate CAs are trusted.
    return ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or None)


class GitHubClient:
    def __init__(self, token: str, graphql_url: str):
        self.graphql_url = graphql_url
        self.http = httpx.AsyncClient(
            timeout=30,
            verify=build_ssl_context(),
            headers={"Authorization": f"Bearer {token}", "User-Agent": "pr-buddy"},
        )

    async def run_query_once(self, query: str, variables: dict) -> dict:
        resp = await self.http.post(self.graphql_url, json={"query": query, "variables": variables})
        if resp.status_code == 401:
            raise GitHubError("GitHub rejected the token (401). Check GH_TOKEN.")
        if resp.status_code >= 400:
            raise GitHubError(f"GitHub API error {resp.status_code}: {resp.text[:200]}")
        try:
            payload = resp.json()
        except ValueError:
            raise GitHubError(f"GitHub sent an unreadable response (HTTP {resp.status_code}).") from None
        if payload.get("errors") and not payload.get("data"):
            raise GitHubError("; ".join(e.get("message", "unknown") for e in payload["errors"]))
        return payload["data"]

    async def run_query(self, query: str, variables: dict) -> dict:
        """Run a query, retrying once on transient network or response errors."""
        try:
            return await self.run_query_once(query, variables)
        except (httpx.TransportError, GitHubError) as exc:
            if "401" in str(exc):
                raise
            await asyncio.sleep(RETRY_DELAY_SECONDS)
            return await self.run_query_once(query, variables)

    async def fetch_details(self, ids: list[str]) -> dict[str, dict]:
        batches = [ids[i:i + DETAILS_BATCH] for i in range(0, len(ids), DETAILS_BATCH)]
        results = await asyncio.gather(*(self.run_query(DETAILS_QUERY, {"ids": b}) for b in batches))
        return {n["id"]: n for data in results for n in data["nodes"] if n and n.get("id")}

    async def search_ids(self, settings: dict) -> tuple[dict, dict[str, list[str]]]:
        """Search until both lists are complete; GitHub drops results on roughly 1 in 10 calls."""
        review_query, mine_query = build_search_queries(settings)
        missing = ""
        for attempt in range(SEARCH_ATTEMPTS):
            if attempt:
                await asyncio.sleep(RETRY_DELAY_SECONDS / 2)
            data = await self.run_query(SEARCH_QUERY, {"reviewQuery": review_query, "mineQuery": mine_query})
            id_lists, missing = {}, ""
            for key in ("toReview", "mine"):
                ids = list(dict.fromkeys(n["id"] for n in data[key]["nodes"] if n and n.get("id")))
                expected = min(data[key]["issueCount"], SEARCH_LIMIT)
                if len(ids) < expected:
                    missing = f"{len(ids)} of {expected}"
                id_lists[key] = ids
            if not missing:
                return data, id_lists
        raise PartialResultsError(f"GitHub search kept returning partial results ({missing})")

    async def fetch_dashboard(self, settings: dict) -> dict:
        data, id_lists = await self.search_ids(settings)
        details = await self.fetch_details(list(dict.fromkeys(id_lists["toReview"] + id_lists["mine"])))

        def parse_ids(key: str) -> list[dict]:
            prs = [parse_pull_request(details[i]) for i in id_lists[key] if i in details]
            return filter_pull_requests(prs, settings)

        return {
            "viewer": data["viewer"],
            "rate_limit": data["rateLimit"],
            "to_review": parse_ids("toReview"),
            "mine": parse_ids("mine"),
        }

    async def fetch_pr_states(self, ids: list[str]) -> dict[str, str]:
        """Map PR id -> MERGED / CLOSED / OPEN for PRs that left the open list."""
        if not ids:
            return {}
        data = await self.run_query(PR_STATE_QUERY, {"ids": ids})
        return {n["id"]: ("MERGED" if n.get("merged") else n.get("state", "CLOSED")) for n in data["nodes"] if n}

    async def close(self):
        await self.http.aclose()
