import asyncio
from datetime import datetime, timedelta, timezone

from app import poller as poller_module
from app.github import CLAIM_MARKER, build_claim_comment, drop_finished_claims, parse_review_claims
from tests.test_tracker import build_pr


def build_comment(login, minutes_ago, body=CLAIM_MARKER):
    at = (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"author": {"login": login}, "createdAt": at, "body": body}


def test_claims_keep_the_latest_marker_per_person():
    old, new = build_comment("alice", 90), build_comment("alice", 5)
    claims = parse_review_claims([old, build_comment("bob", 10, "lgtm"), new, {"author": None, "body": CLAIM_MARKER}])
    assert claims == [{"login": "alice", "at": new["createdAt"]}]


def test_claim_comment_carries_the_marker():
    body = build_claim_comment("me")
    assert body == f"👀 me started reviewing this PR with Claude\n{CLAIM_MARKER}"
    assert parse_review_claims([{"author": {"login": "me"}, "createdAt": "2026-01-01T00:00:00Z", "body": body}])


class FakeClaimClient:
    def __init__(self, comments):
        self.comments, self.posted = comments, []

    async def fetch_claims(self, pr_id):
        return "me", parse_review_claims(self.comments)

    async def post_comment(self, pr_id, body):
        self.posted.append(body)
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_claim(tmp_path, monkeypatch, comments, force=False, settings=None):
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(poller_module.settings_store, "SETTINGS_PATH", tmp_path / "settings.json")
    if settings:
        poller_module.settings_store.save_settings(settings)
    poller = poller_module.Poller()
    poller.snapshot["to_review"] = [build_pr("P")]
    client = FakeClaimClient(comments)
    monkeypatch.setattr(poller, "get_client", lambda s: client)
    return asyncio.run(poller.claim_review("P", force)), client, poller


def test_someone_elses_recent_claim_blocks_unless_forced(tmp_path, monkeypatch):
    result, client, _ = run_claim(tmp_path, monkeypatch, [build_comment("alice", 10)])
    assert result["status"] == "claimed" and result["claims"][0]["login"] == "alice" and not client.posted
    result, client, poller = run_claim(tmp_path, monkeypatch, [build_comment("alice", 10)], force=True)
    assert result == {"status": "ok", "posted": True} and len(client.posted) == 1
    assert [c["login"] for c in poller.find_pr("P")["review_claims"]] == ["me", "alice"]


def test_old_claims_expire_and_my_own_recent_claim_is_not_repeated(tmp_path, monkeypatch):
    result, client, _ = run_claim(tmp_path, monkeypatch, [build_comment("alice", 31)])
    assert result["posted"] and len(client.posted) == 1
    result, client, _ = run_claim(tmp_path, monkeypatch, [build_comment("me", 5)])
    assert result == {"status": "ok", "posted": False} and not client.posted


def test_announcing_can_be_turned_off(tmp_path, monkeypatch):
    result, client, _ = run_claim(tmp_path, monkeypatch, [], settings={"claude_review": {"announce": False, "claim_minutes": 60}})
    assert result == {"status": "ok", "posted": False} and not client.posted
    result, client, _ = run_claim(tmp_path, monkeypatch, [build_comment("alice", 45)])
    assert result["status"] == "claimed"


def test_a_claim_ends_once_that_person_submits_a_review():
    claims = [{"login": "me", "at": "2026-01-01T10:00:00Z"}, {"login": "alice", "at": "2026-01-01T10:00:00Z"}]
    reviews = [{"author": "me", "submitted_at": "2026-01-01T10:20:00Z"}, {"author": "alice", "submitted_at": "2026-01-01T09:00:00Z"}]
    assert drop_finished_claims(claims, reviews) == [{"login": "alice", "at": "2026-01-01T10:00:00Z"}]
    assert drop_finished_claims(claims, []) == claims


def test_a_teammate_who_already_reviewed_no_longer_blocks(tmp_path, monkeypatch):
    done = build_pr("P")
    done["reviews"] = [{"author": "alice", "state": "APPROVED", "submitted_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}]
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(poller_module.settings_store, "SETTINGS_PATH", tmp_path / "settings.json")
    poller = poller_module.Poller()
    poller.snapshot["to_review"] = [done]
    client = FakeClaimClient([build_comment("alice", 10)])
    monkeypatch.setattr(poller, "get_client", lambda s: client)
    assert asyncio.run(poller.claim_review("P", False))["status"] == "ok"
