import asyncio
from datetime import datetime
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
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 1) {
    checkRunCountsByState { state count } statusContextCountsByState { state count }
  } } } } }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on User { login avatarUrl } ... on Team { slug } } }
  }
  latestReviews(first: 20) { nodes { author { login avatarUrl } state submittedAt commit { oid } } }
  reviewThreads(first: 100) { nodes {
    isResolved isOutdated
    comments(first: 1) { totalCount nodes { author { login } } }
    latest: comments(last: 1) { nodes { author { login } createdAt } }
  } }
  comments(last: 20) { nodes { author { login } createdAt body } }
"""

# Search returns IDs only: heavy fields make GitHub search silently drop results.
SEARCH_QUERY = """
query($reviewQuery: String!, $reviewedQuery: String!, $mineQuery: String!) {
  viewer { login avatarUrl }
  rateLimit { remaining resetAt }
  toReview: search(query: $reviewQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
  reviewed: search(query: $reviewedQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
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


# Hidden tag in the "started reviewing" comment; other PR Buddy users look for it.
CLAIM_MARKER = "<!-- pr-buddy:review-started -->"

CLAIMS_QUERY = """
query($id: ID!) {
  viewer { login }
  node(id: $id) { ... on PullRequest { comments(last: 50) { nodes { author { login } createdAt body } } } }
}
"""

ADD_COMMENT_MUTATION = """
mutation($id: ID!, $body: String!) {
  addComment(input: {subjectId: $id, body: $body}) { commentEdge { node { createdAt } } }
}
"""


class GitHubError(Exception):
    pass


class PartialResultsError(GitHubError):
    """GitHub search dropped results; the caller should keep its last snapshot."""


def build_search_queries(settings: dict) -> tuple[str, str, str]:
    """Searches for: waiting on my review, already reviewed by me (and not waiting on me again), authored by me."""
    base = "is:pr is:open archived:false"
    review_filter = "review-requested:@me" if settings["include_team_requests"] else "user-review-requested:@me"
    draft_filter = "" if settings["include_drafts"] else " draft:false"
    # GitHub drops my review request once I review, so these would otherwise vanish from the dashboard.
    reviewed = f"{base} reviewed-by:@me -author:@me -{review_filter}"
    return f"{base} {review_filter}{draft_filter}", reviewed, f"{base} author:@me"


# GitHub check-run and commit-status states, grouped the way the dashboard shows them.
CHECK_GROUPS = {
    "passed": {"SUCCESS"},
    "skipped": {"SKIPPED", "NEUTRAL"},
    "failed": {"FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"},
    "running": {"PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"},
}
REVIEW_STATES = {"APPROVED", "CHANGES_REQUESTED", "COMMENTED"}


def count_checks(rollup: dict) -> dict | None:
    contexts = rollup.get("contexts") if rollup else None
    if not contexts:
        return None
    counts = {group: 0 for group in CHECK_GROUPS}
    for item in (contexts.get("checkRunCountsByState") or []) + (contexts.get("statusContextCountsByState") or []):
        for group, states in CHECK_GROUPS.items():
            if item["state"] in states:
                counts[group] += item["count"]
    return counts


def count_unresolved_threads(thread_nodes: list[dict]) -> dict[str, int]:
    """Open review conversations per person who started them; comments asking for changes often live here."""
    counts: dict[str, int] = {}
    for thread in thread_nodes:
        if thread.get("isResolved"):
            continue
        first = ((thread.get("comments") or {}).get("nodes") or [{}])[0]
        login = (first.get("author") or {}).get("login", "ghost")
        counts[login] = counts.get(login, 0) + 1
    return counts


def parse_review_claims(comment_nodes: list[dict]) -> list[dict]:
    """Latest "started reviewing" comment per person, newest first."""
    latest: dict[str, str] = {}
    for comment in comment_nodes:
        login = (comment.get("author") or {}).get("login")
        if login and CLAIM_MARKER in (comment.get("body") or "") and comment.get("createdAt", "") > latest.get(login, ""):
            latest[login] = comment["createdAt"]
    return sorted(({"login": login, "at": at} for login, at in latest.items()), key=lambda c: c["at"], reverse=True)


def build_claim_comment(login: str) -> str:
    # The marker is an HTML comment: invisible on GitHub, but how other PR Buddy users spot the claim.
    return f"👀 {login} started reviewing this PR with Claude\n{CLAIM_MARKER}"


def drop_finished_claims(claims: list[dict], reviews: list[dict]) -> list[dict]:
    """A "started reviewing" claim ends once that person submits a review after it."""
    reviewed_at = {r["author"]: r.get("submitted_at") or "" for r in reviews}
    return [c for c in claims if not reviewed_at.get(c["login"]) or parse_time(reviewed_at[c["login"]]) < parse_time(c["at"])]


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def parse_threads(thread_nodes: list[dict]) -> list[dict]:
    """Each review conversation: who started it, whether it's resolved, and who spoke last."""
    threads = []
    for thread in thread_nodes:
        first = ((thread.get("comments") or {}).get("nodes") or [{}])[0]
        last = ((thread.get("latest") or {}).get("nodes") or [first])[-1]
        threads.append({
            "by": (first.get("author") or {}).get("login", "ghost"),
            "last_by": (last.get("author") or {}).get("login", "ghost"),
            "last_at": last.get("createdAt"),
            "resolved": bool(thread.get("isResolved")),
            "outdated": bool(thread.get("isOutdated")),
            "comments": (thread.get("comments") or {}).get("totalCount") or 1,
        })
    return threads


def build_reviewers(review_nodes: list[dict], request_nodes: list[dict]) -> list[dict]:
    """One entry per reviewer with their current state; a pending (re-)request wins over an older review."""
    reviewers: dict[str, dict] = {}
    for review in review_nodes:
        author = review.get("author") or {}
        if author.get("login") and review.get("state") in REVIEW_STATES:
            reviewers[author["login"]] = {"login": author["login"], "avatar": author.get("avatarUrl"), "state": review["state"], "is_team": False}
    for request in request_nodes:
        reviewer = request.get("requestedReviewer") or {}
        if reviewer.get("login"):
            reviewers[reviewer["login"]] = {"login": reviewer["login"], "avatar": reviewer.get("avatarUrl"), "state": "PENDING", "is_team": False}
        elif reviewer.get("slug"):
            reviewers[f"team:{reviewer['slug']}"] = {"login": reviewer["slug"], "avatar": None, "state": "PENDING", "is_team": True}
    return list(reviewers.values())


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
        {"author": (r.get("author") or {}).get("login", "ghost"), "state": r["state"], "submitted_at": r.get("submittedAt"),
         "commit": (r.get("commit") or {}).get("oid")}
        for r in (node.get("latestReviews") or {}).get("nodes") or []
    ]
    author = node.get("author") or {}
    review_nodes = (node.get("latestReviews") or {}).get("nodes") or []
    request_nodes = (node.get("reviewRequests") or {}).get("nodes") or []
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
        "check_counts": count_checks(rollup),
        "reviewers": build_reviewers(review_nodes, request_nodes),
        "unresolved_threads": count_unresolved_threads((node.get("reviewThreads") or {}).get("nodes") or []),
        "threads": parse_threads((node.get("reviewThreads") or {}).get("nodes") or []),
        "pending_reviewers": reviewers,
        "review_claims": drop_finished_claims(parse_review_claims((node.get("comments") or {}).get("nodes") or []), reviews),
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
        review_query, reviewed_query, mine_query = build_search_queries(settings)
        variables = {"reviewQuery": review_query, "reviewedQuery": reviewed_query, "mineQuery": mine_query}
        missing = ""
        for attempt in range(SEARCH_ATTEMPTS):
            if attempt:
                await asyncio.sleep(RETRY_DELAY_SECONDS / 2)
            data = await self.run_query(SEARCH_QUERY, variables)
            id_lists, missing = {}, ""
            for key in ("toReview", "reviewed", "mine"):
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
        details = await self.fetch_details(list(dict.fromkeys(id_lists["toReview"] + id_lists["reviewed"] + id_lists["mine"])))

        def parse_ids(key: str) -> list[dict]:
            prs = [parse_pull_request(details[i]) for i in id_lists[key] if i in details]
            return filter_pull_requests(prs, settings)

        return {
            "viewer": data["viewer"],
            "rate_limit": data["rateLimit"],
            "to_review": parse_ids("toReview"),
            "reviewed": parse_ids("reviewed"),
            "mine": parse_ids("mine"),
        }

    async def fetch_pr_states(self, ids: list[str]) -> dict[str, str]:
        """Map PR id -> MERGED / CLOSED / OPEN for PRs that left the open list."""
        if not ids:
            return {}
        data = await self.run_query(PR_STATE_QUERY, {"ids": ids})
        return {n["id"]: ("MERGED" if n.get("merged") else n.get("state", "CLOSED")) for n in data["nodes"] if n}

    async def fetch_claims(self, pr_id: str) -> tuple[str, list[dict]]:
        """Fresh (viewer login, claims) for one PR, so two people clicking at once see each other."""
        data = await self.run_query(CLAIMS_QUERY, {"id": pr_id})
        comments = ((data.get("node") or {}).get("comments") or {}).get("nodes") or []
        return data["viewer"]["login"], parse_review_claims(comments)

    async def post_comment(self, pr_id: str, body: str) -> str:
        # Not retried: a retry after a timeout could post the comment twice.
        data = await self.run_query_once(ADD_COMMENT_MUTATION, {"id": pr_id, "body": body})
        return data["addComment"]["commentEdge"]["node"]["createdAt"]

    async def close(self):
        await self.http.aclose()
