import asyncio

from app import poller as poller_module
from app.settings import DEFAULT_SETTINGS, merge_settings
from tests.test_tracker import build_pr


class FakeClient:
    def __init__(self, to_review, mine=(), states=None, reviewed=()):
        self.to_review, self.mine, self.states, self.reviewed = to_review, list(mine), states or {}, list(reviewed)

    async def fetch_dashboard(self, settings):
        return {"viewer": {"login": "me"}, "rate_limit": None, "to_review": list(self.to_review), "reviewed": list(self.reviewed), "mine": list(self.mine)}

    async def fetch_pr_states(self, ids):
        return {i: self.states[i] for i in ids if i in self.states}


def run_poll(poller, client, settings):
    return asyncio.run(poller.run_poll(client, settings))


def test_filter_change_resets_baseline_instead_of_alerting(tmp_path, monkeypatch):
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    poller = poller_module.Poller()
    settings = merge_settings(DEFAULT_SETTINGS, {})
    assert run_poll(poller, FakeClient([build_pr("A")]), settings) == []
    assert [e["type"] for e in run_poll(poller, FakeClient([build_pr("A"), build_pr("B")]), settings)] == ["review_requested"]
    widened = merge_settings(settings, {"repo_exclude": ["x/y"]})
    assert run_poll(poller, FakeClient([build_pr("A"), build_pr("B"), build_pr("C")]), widened) == []


def test_open_pr_missing_from_search_is_kept(tmp_path, monkeypatch):
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    poller = poller_module.Poller()
    settings = merge_settings(DEFAULT_SETTINGS, {})
    run_poll(poller, FakeClient([], mine=[build_pr("M1"), build_pr("M2")]), settings)
    events = run_poll(poller, FakeClient([], mine=[build_pr("M1")], states={"M2": "OPEN"}), settings)
    assert events == [] and {p["id"] for p in poller.snapshot["mine"]} == {"M1", "M2"}
    events = run_poll(poller, FakeClient([], mine=[build_pr("M1")], states={"M2": "MERGED"}), settings)
    assert [e["type"] for e in events] == ["pr_merged"]


def test_reviewing_moves_pr_to_reviewed_and_new_commits_alert(tmp_path, monkeypatch):
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    poller = poller_module.Poller()
    settings = merge_settings(DEFAULT_SETTINGS, {})
    run_poll(poller, FakeClient([build_pr("P", head_sha="a")]), settings)
    # I reviewed it: GitHub drops the request, the PR now comes back from the "reviewed" search.
    events = run_poll(poller, FakeClient([], reviewed=[build_pr("P", head_sha="a")]), settings)
    assert [p["id"] for p in poller.snapshot["reviewed"]] == ["P"] and poller.snapshot["to_review"] == []
    assert all(e["type"] != "review_requested" for e in events)
    events = run_poll(poller, FakeClient([], reviewed=[build_pr("P", head_sha="b")]), settings)
    assert [e["type"] for e in events] == ["new_commits"] and "after your review" in events[0]["message"]


def test_unexpected_error_is_reported_and_polling_continues(tmp_path, monkeypatch):
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setenv("GH_TOKEN", "x")
    calls = []

    class BrokenClient(FakeClient):
        def __init__(self, *args):
            super().__init__([])

        async def fetch_dashboard(self, settings):
            calls.append(1)
            raise TypeError("'NoneType' object is not subscriptable")

        async def close(self):
            pass

    monkeypatch.setattr(poller_module, "GitHubClient", BrokenClient)

    async def run_twice():
        poller = poller_module.Poller()
        task = asyncio.create_task(poller.run_forever())
        await asyncio.sleep(0.05)
        poller.request_refresh()
        await asyncio.sleep(0.05)
        task.cancel()
        return poller

    poller = asyncio.run(run_twice())
    assert len(calls) == 2 and "unexpectedly" in poller.error and poller.check_alive()
