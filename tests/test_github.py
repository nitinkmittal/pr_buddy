from app.github import (
    build_reviewers,
    build_search_queries,
    check_repo_allowed,
    count_checks,
    count_unresolved_threads,
    parse_pull_request,
    parse_threads,
)
from app.settings import DEFAULT_SETTINGS, merge_settings, validate_settings


def test_parse_pull_request_flattens_graphql_node():
    node = {
        "id": "X", "number": 7, "title": "Add thing", "url": "u", "isDraft": False,
        "state": "OPEN", "createdAt": "c", "updatedAt": "u2",
        "author": {"__typename": "User", "login": "alice", "avatarUrl": "a"},
        "additions": 10, "deletions": 2, "changedFiles": 3,
        "repository": {"nameWithOwner": "org/repo"},
        "reviewDecision": "REVIEW_REQUIRED", "mergeable": "MERGEABLE", "totalCommentsCount": 4,
        "commits": {"nodes": [{"commit": {"oid": "sha1", "statusCheckRollup": {"state": "SUCCESS"}}}]},
        "reviewRequests": {"nodes": [
            {"requestedReviewer": {"__typename": "User", "login": "bob"}},
            {"requestedReviewer": {"__typename": "Team", "slug": "core"}},
        ]},
        "latestReviews": {"nodes": [{"author": {"login": "carol"}, "state": "COMMENTED", "submittedAt": "t"}]},
    }
    pr = parse_pull_request(node)
    assert pr["repo"] == "org/repo"
    assert not pr["is_bot"] and (pr["additions"], pr["deletions"], pr["changed_files"]) == (10, 2, 3)
    assert pr["checks"] == "SUCCESS" and pr["head_sha"] == "sha1"
    assert pr["pending_reviewers"] == ["bob", "team:core"]
    assert pr["reviews"] == [{"author": "carol", "state": "COMMENTED", "submitted_at": "t", "commit": None}]


def test_parse_pull_request_handles_missing_commit_and_author():
    node = {"id": "X", "number": 1, "title": "t", "url": "u", "repository": {"nameWithOwner": "o/r"},
            "author": None, "commits": {"nodes": []}}
    pr = parse_pull_request(node)
    assert pr["author"] == "ghost" and pr["checks"] is None and pr["head_sha"] is None


def test_repo_filters():
    assert check_repo_allowed("Org/Repo", [], [])
    assert check_repo_allowed("org/repo", ["org/*"], [])
    assert not check_repo_allowed("other/repo", ["org/*"], [])
    assert not check_repo_allowed("org/sandbox", ["org/*"], ["org/sandbox"])


def test_search_queries_follow_settings():
    settings = dict(DEFAULT_SETTINGS, include_team_requests=False, include_drafts=False)
    review, reviewed, mine = build_search_queries(settings)
    assert "user-review-requested:@me" in review and "draft:false" in review
    assert "reviewed-by:@me" in reviewed and "-user-review-requested:@me" in reviewed and "-author:@me" in reviewed
    assert "author:@me" in mine


def test_settings_merge_ignores_unknown_and_clamps_interval():
    merged = validate_settings(merge_settings(DEFAULT_SETTINGS, {"poll_interval_seconds": 1, "bogus": 1, "notify": {"approved": False}}))
    assert merged["poll_interval_seconds"] == 20
    assert "bogus" not in merged
    assert merged["notify"]["approved"] is False and merged["notify"]["review_requested"] is True


def test_parse_pull_request_flags_bots():
    node = {"id": "X", "number": 1, "title": "t", "url": "u", "repository": {"nameWithOwner": "o/r"},
            "author": {"__typename": "Bot", "login": "dependabot"}}
    assert parse_pull_request(node)["is_bot"]


def test_settings_theme_falls_back_to_system():
    assert validate_settings(merge_settings(DEFAULT_SETTINGS, {"theme": "neon"}))["theme"] == "system"
    assert validate_settings(merge_settings(DEFAULT_SETTINGS, {"theme": "ember"}))["theme"] == "ember"


def test_write_json_atomic_replaces_file_and_leaves_no_temp(tmp_path):
    from app.settings import write_json_atomic
    target = tmp_path / "nested" / "settings.json"
    write_json_atomic(target, {"a": 1})
    write_json_atomic(target, {"a": 2})
    assert target.read_text().count('"a": 2') == 1
    assert [f.name for f in target.parent.iterdir()] == ["settings.json"]


def test_count_checks_groups_states_from_runs_and_statuses():
    rollup = {"state": "FAILURE", "contexts": {
        "checkRunCountsByState": [{"state": "SUCCESS", "count": 5}, {"state": "SKIPPED", "count": 2}, {"state": "TIMED_OUT", "count": 1}, {"state": "IN_PROGRESS", "count": 1}],
        "statusContextCountsByState": [{"state": "ERROR", "count": 1}, {"state": "PENDING", "count": 2}],
    }}
    assert count_checks(rollup) == {"passed": 5, "skipped": 2, "failed": 2, "running": 3}
    assert count_checks(None) is None and count_checks({"state": "SUCCESS"}) is None


def test_build_reviewers_merges_reviews_and_requests():
    reviews = [
        {"author": {"login": "alice", "avatarUrl": "a"}, "state": "APPROVED"},
        {"author": {"login": "bob", "avatarUrl": "b"}, "state": "CHANGES_REQUESTED"},
        {"author": {"login": "dan", "avatarUrl": "d"}, "state": "DISMISSED"},
    ]
    requests = [
        {"requestedReviewer": {"__typename": "User", "login": "bob", "avatarUrl": "b"}},
        {"requestedReviewer": {"__typename": "Team", "slug": "core"}},
    ]
    by_login = {r["login"]: r for r in build_reviewers(reviews, requests)}
    assert by_login["alice"]["state"] == "APPROVED"
    assert by_login["bob"]["state"] == "PENDING"  # re-requested after requesting changes
    assert by_login["core"] == {"login": "core", "avatar": None, "state": "PENDING", "is_team": True}
    assert "dan" not in by_login


def test_count_unresolved_threads_by_author():
    def thread(login, resolved):
        return {"isResolved": resolved, "comments": {"nodes": [{"author": {"login": login}}]}}
    threads = [thread("kshitij", False), thread("kshitij", False), thread("kshitij", True), thread("claude", False), {"isResolved": False, "comments": {"nodes": []}}]
    assert count_unresolved_threads(threads) == {"kshitij": 2, "claude": 1, "ghost": 1}


def test_threads_record_who_started_and_who_spoke_last():
    nodes = [
        {"isResolved": False, "isOutdated": False, "comments": {"totalCount": 2, "nodes": [{"author": {"login": "me"}}]},
         "latest": {"nodes": [{"author": {"login": "alice"}, "createdAt": "2026-01-02T00:00:00Z"}]}},
        {"isResolved": True, "isOutdated": True, "comments": {"totalCount": 1, "nodes": [{"author": None}]}, "latest": {"nodes": []}},
    ]
    assert parse_threads(nodes) == [
        {"by": "me", "last_by": "alice", "last_at": "2026-01-02T00:00:00Z", "resolved": False, "outdated": False, "comments": 2},
        {"by": "ghost", "last_by": "ghost", "last_at": None, "resolved": True, "outdated": True, "comments": 1},
    ]
