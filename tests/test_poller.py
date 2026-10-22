import asyncio

from app import poller as poller_module
from app.settings import DEFAULT_SETTINGS, merge_settings
from tests.test_tracker import build_pr


class FakeClient:
    def __init__(self, to_review):
        self.to_review = to_review

    async def fetch_dashboard(self, settings):
        return {"viewer": {"login": "me"}, "rate_limit": None, "to_review": self.to_review, "mine": []}

    async def fetch_pr_states(self, ids):
        return {}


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
