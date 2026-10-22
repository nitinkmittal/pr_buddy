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

DASHBOARD_QUERY = f"""
query($reviewQuery: String!, $mineQuery: String!) {{
  viewer {{ login avatarUrl }}
  rateLimit {{ remaining resetAt }}
  toReview: search(query: $reviewQuery, type: ISSUE, first: 50) {{
    nodes {{ ... on PullRequest {{ {PR_FIELDS} }} }}
  }}
  mine: search(query: $mineQuery, type: ISSUE, first: 50) {{
    nodes {{ ... on PullRequest {{ {PR_FIELDS} }} }}
  }}
}}
"""

PR_STATE_QUERY = """
query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id state merged } }
}
"""


class GitHubError(Exception):
    pass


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

    async def run_query(self, query: str, variables: dict) -> dict:
        resp = await self.http.post(self.graphql_url, json={"query": query, "variables": variables})
        if resp.status_code == 401:
            raise GitHubError("GitHub rejected the token (401). Check GH_TOKEN.")
        if resp.status_code >= 400:
            raise GitHubError(f"GitHub API error {resp.status_code}: {resp.text[:200]}")
        payload = resp.json()
        if payload.get("errors") and not payload.get("data"):
            raise GitHubError("; ".join(e.get("message", "unknown") for e in payload["errors"]))
        return payload["data"]

    async def fetch_dashboard(self, settings: dict) -> dict:
        review_query, mine_query = build_search_queries(settings)
        data = await self.run_query(DASHBOARD_QUERY, {"reviewQuery": review_query, "mineQuery": mine_query})

        def parse_nodes(key: str) -> list[dict]:
            nodes = [n for n in data[key]["nodes"] if n and n.get("id")]
            return filter_pull_requests([parse_pull_request(n) for n in nodes], settings)

        return {
            "viewer": data["viewer"],
            "rate_limit": data["rateLimit"],
            "to_review": parse_nodes("toReview"),
            "mine": parse_nodes("mine"),
        }

    async def fetch_pr_states(self, ids: list[str]) -> dict[str, str]:
        """Map PR id -> MERGED / CLOSED / OPEN for PRs that left the open list."""
        if not ids:
            return {}
        data = await self.run_query(PR_STATE_QUERY, {"ids": ids})
        return {n["id"]: ("MERGED" if n.get("merged") else n.get("state", "CLOSED")) for n in data["nodes"] if n}

    async def close(self):
        await self.http.aclose()
