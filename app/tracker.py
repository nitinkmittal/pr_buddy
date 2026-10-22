import uuid
from datetime import datetime, timezone

FAILED_CHECKS = {"FAILURE", "ERROR"}
REVIEW_EVENT_TYPES = {"APPROVED": "approved", "CHANGES_REQUESTED": "changes_requested", "COMMENTED": "commented"}


def create_event(event_type: str, pr: dict, message: str) -> dict:
    return {
        "id": uuid.uuid4().hex,
        "type": event_type,
        "message": message,
        "at": datetime.now(timezone.utc).isoformat(),
        "pr": {k: pr.get(k) for k in ("id", "number", "title", "url", "repo", "author")},
    }


def index_by_id(prs: list[dict]) -> dict[str, dict]:
    return {pr["id"]: pr for pr in prs}


def build_review_list_events(prev: list[dict], curr: list[dict]) -> list[dict]:
    events = []
    before, after = index_by_id(prev), index_by_id(curr)
    for pr_id, pr in after.items():
        old = before.get(pr_id)
        if old is None:
            events.append(create_event("review_requested", pr, f"{pr['author']} requested your review"))
        elif old["head_sha"] and pr["head_sha"] != old["head_sha"]:
            events.append(create_event("new_commits", pr, f"{pr['author']} pushed new commits"))
    for pr_id, pr in before.items():
        if pr_id not in after:
            events.append(create_event("review_request_cleared", pr, "No longer waiting on your review"))
    return events


def build_reviewed_events(prev: list[dict], curr: list[dict]) -> list[dict]:
    """PRs I've already reviewed: tell me when the author pushes again, so I know to take another look."""
    before = index_by_id(prev)
    return [
        create_event("new_commits", pr, f"{pr['author']} pushed new commits after your review")
        for pr in curr
        if (old := before.get(pr["id"])) and old["head_sha"] and pr["head_sha"] != old["head_sha"]
    ]


def build_new_review_events(old: dict, pr: dict, viewer: str) -> list[dict]:
    seen = {(r["author"], r["submitted_at"]) for r in old["reviews"]}
    events = []
    for review in pr["reviews"]:
        if (review["author"], review["submitted_at"]) in seen or review["author"] == viewer:
            continue
        event_type = REVIEW_EVENT_TYPES.get(review["state"])
        if event_type:
            verb = {"approved": "approved", "changes_requested": "requested changes on", "commented": "reviewed"}[event_type]
            events.append(create_event(event_type, pr, f"{review['author']} {verb} your PR"))
    return events


def build_mine_events(prev: list[dict], curr: list[dict], viewer: str) -> list[dict]:
    events = []
    before, after = index_by_id(prev), index_by_id(curr)
    for pr_id, pr in after.items():
        old = before.get(pr_id)
        if old is None:
            continue
        review_events = build_new_review_events(old, pr, viewer)
        events.extend(review_events)
        new_comments = pr["comments"] - old["comments"]
        if new_comments > 0 and not review_events:
            plural = "s" if new_comments > 1 else ""
            events.append(create_event("commented", pr, f"{new_comments} new comment{plural} on your PR"))
        if pr["checks"] in FAILED_CHECKS and old["checks"] not in FAILED_CHECKS:
            events.append(create_event("checks_failed", pr, "CI checks are failing"))
        elif pr["checks"] == "SUCCESS" and old["checks"] != "SUCCESS":
            events.append(create_event("checks_passed", pr, "All CI checks passed"))
        if pr["mergeable"] == "CONFLICTING" and old["mergeable"] != "CONFLICTING":
            events.append(create_event("merge_conflict", pr, "Your PR has merge conflicts"))
    return events


def list_removed_prs(prev: list[dict], curr: list[dict]) -> list[dict]:
    after = index_by_id(curr)
    return [pr for pr in prev if pr["id"] not in after]


def build_closed_events(removed: list[dict], states: dict[str, str]) -> list[dict]:
    events = []
    for pr in removed:
        state = states.get(pr["id"])
        if state == "MERGED":
            events.append(create_event("pr_merged", pr, "Your PR was merged 🎉"))
        elif state == "CLOSED":
            events.append(create_event("pr_closed", pr, "Your PR was closed"))
    return events


def carry_unknown_mergeable(prev: list[dict], curr: list[dict]) -> list[dict]:
    """GitHub reports UNKNOWN while recomputing mergeability; keep the last known value."""
    before = index_by_id(prev)
    for pr in curr:
        old = before.get(pr["id"])
        if pr["mergeable"] == "UNKNOWN" and old:
            pr["mergeable"] = old["mergeable"]
    return curr


def carry_missing_prs(prev: list[dict], curr: list[dict], grace: int = 1) -> list[dict]:
    """Keep PRs that vanished for up to `grace` polls; GitHub search sometimes drops results."""
    seen = {pr["id"] for pr in curr}
    carried = [
        {**pr, "missing_polls": pr.get("missing_polls", 0) + 1}
        for pr in prev
        if pr["id"] not in seen and pr.get("missing_polls", 0) < grace
    ]
    return curr + carried


def resolve_pr_status(pr: dict) -> str:
    """Single headline status for one of the viewer's PRs."""
    if pr["is_draft"]:
        return "draft"
    if pr["mergeable"] == "CONFLICTING":
        return "conflict"
    if pr["checks"] in FAILED_CHECKS:
        return "checks_failing"
    if pr["review_decision"] == "CHANGES_REQUESTED":
        return "changes_requested"
    if pr["review_decision"] == "APPROVED":
        return "approved"
    if pr["pending_reviewers"]:
        return "waiting_review"
    return "open"
