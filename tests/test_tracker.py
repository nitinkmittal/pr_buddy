from app.tracker import (
    build_closed_events,
    build_mine_events,
    build_review_list_events,
    carry_missing_prs,
    carry_unknown_mergeable,
    list_removed_prs,
    resolve_pr_status,
)


def build_pr(pr_id="PR1", **overrides):
    pr = {
        "id": pr_id, "number": 1, "title": "Fix bug", "url": "https://github.com/o/r/pull/1",
        "repo": "o/r", "author": "alice", "author_avatar": None, "is_draft": False,
        "created_at": "2026-10-01T00:00:00Z", "updated_at": "2026-10-01T00:00:00Z",
        "review_decision": None, "mergeable": "MERGEABLE", "comments": 0, "head_sha": "aaa",
        "checks": "PENDING", "pending_reviewers": ["bob"], "reviews": [],
    }
    pr.update(overrides)
    return pr


def get_types(events):
    return [e["type"] for e in events]


def test_new_review_request_and_cleared():
    events = build_review_list_events([build_pr("A")], [build_pr("B")])
    assert sorted(get_types(events)) == ["review_request_cleared", "review_requested"]


def test_new_commits_on_pr_under_review():
    events = build_review_list_events([build_pr(head_sha="aaa")], [build_pr(head_sha="bbb")])
    assert get_types(events) == ["new_commits"]


def test_unchanged_review_list_is_quiet():
    assert build_review_list_events([build_pr()], [build_pr()]) == []


def test_review_events_skip_own_reviews():
    old = build_pr(author="me")
    new = build_pr(author="me", reviews=[
        {"author": "bob", "state": "APPROVED", "submitted_at": "t1"},
        {"author": "me", "state": "COMMENTED", "submitted_at": "t2"},
    ])
    events = build_mine_events([old], [new], viewer="me")
    assert get_types(events) == ["approved"]
    assert "bob" in events[0]["message"]


def test_comment_count_increase_without_review():
    events = build_mine_events([build_pr(comments=1)], [build_pr(comments=3)], viewer="me")
    assert get_types(events) == ["commented"]
    assert events[0]["message"].startswith("2 new comments")


def test_checks_and_conflict_transitions():
    old = build_pr(checks="PENDING", mergeable="MERGEABLE")
    new = build_pr(checks="FAILURE", mergeable="CONFLICTING")
    assert get_types(build_mine_events([old], [new], "me")) == ["checks_failed", "merge_conflict"]
    assert get_types(build_mine_events([new], [build_pr(checks="SUCCESS", mergeable="CONFLICTING")], "me")) == ["checks_passed"]


def test_new_authored_pr_is_quiet():
    assert build_mine_events([], [build_pr()], "me") == []


def test_closed_and_merged():
    removed = list_removed_prs([build_pr("A"), build_pr("B"), build_pr("C")], [build_pr("C")])
    events = build_closed_events(removed, {"A": "MERGED", "B": "CLOSED"})
    assert get_types(events) == ["pr_merged", "pr_closed"]


def test_resolve_pr_status_priority():
    assert resolve_pr_status(build_pr(is_draft=True, mergeable="CONFLICTING")) == "draft"
    assert resolve_pr_status(build_pr(mergeable="CONFLICTING", checks="FAILURE")) == "conflict"
    assert resolve_pr_status(build_pr(checks="ERROR")) == "checks_failing"
    assert resolve_pr_status(build_pr(review_decision="APPROVED")) == "approved"
    assert resolve_pr_status(build_pr()) == "waiting_review"
    assert resolve_pr_status(build_pr(pending_reviewers=[])) == "open"


def test_unknown_mergeable_keeps_previous_value():
    prev = [build_pr(mergeable="CONFLICTING")]
    curr = carry_unknown_mergeable(prev, [build_pr(mergeable="UNKNOWN")])
    assert curr[0]["mergeable"] == "CONFLICTING"
    assert build_mine_events(prev, curr, "me") == []


def test_missing_pr_is_kept_for_one_poll_then_dropped():
    first = carry_missing_prs([build_pr("A"), build_pr("B")], [build_pr("A")])
    assert [p["id"] for p in first] == ["A", "B"] and first[1]["missing_polls"] == 1
    assert build_review_list_events([build_pr("A"), build_pr("B")], first) == []
    second = carry_missing_prs(first, [build_pr("A")])
    assert [p["id"] for p in second] == ["A"]
    assert [e["type"] for e in build_review_list_events(first, second)] == ["review_request_cleared"]


def test_returning_pr_resets_missing_count():
    first = carry_missing_prs([build_pr("A")], [])
    back = carry_missing_prs(first, [build_pr("A")])
    assert back == [build_pr("A")]
