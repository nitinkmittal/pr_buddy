import asyncio

import pytest

from app import github
from app.github import GitHubClient, PartialResultsError
from app.settings import DEFAULT_SETTINGS, merge_settings


def build_node(pr_id, repo="o/r"):
    return {"id": pr_id, "number": 1, "title": "t", "url": "u", "repository": {"nameWithOwner": repo},
            "author": {"__typename": "User", "login": "a"}}


class FakeClient(GitHubClient):
    def __init__(self, review_ids, review_count, mine_ids=(), partial_first=0):
        self.review_ids, self.review_count, self.mine_ids = review_ids, review_count, list(mine_ids)
        self.detail_calls = []
        self.partial_first = partial_first
        self.searches = 0

    async def run_query(self, query, variables):
        if query is github.SEARCH_QUERY:
            self.searches += 1
            if self.searches <= self.partial_first:
                return {
                    "viewer": {"login": "me"}, "rateLimit": {"remaining": 1, "resetAt": "x"},
                    "toReview": {"issueCount": self.review_count, "nodes": [{"id": i} for i in self.review_ids[:1]]},
                    "reviewed": {"issueCount": 0, "nodes": []},
                    "mine": {"issueCount": 0, "nodes": []},
                }
            return {
                "viewer": {"login": "me"}, "rateLimit": {"remaining": 1, "resetAt": "x"},
                "toReview": {"issueCount": self.review_count, "nodes": [{"id": i} for i in self.review_ids]},
                "reviewed": {"issueCount": 0, "nodes": []},
                "mine": {"issueCount": len(self.mine_ids), "nodes": [{"id": i} for i in self.mine_ids]},
            }
        self.detail_calls.append(variables["ids"])
        return {"nodes": [build_node(i) for i in variables["ids"]]}


def run_fetch(client):
    return asyncio.run(client.fetch_dashboard(merge_settings(DEFAULT_SETTINGS, {})))


def test_fetch_dashboard_keeps_search_order_and_batches_details(monkeypatch):
    monkeypatch.setattr(github, "DETAILS_BATCH", 2)
    client = FakeClient(["C", "A", "B"], 3, mine_ids=["A", "D"])
    result = run_fetch(client)
    assert [p["id"] for p in result["to_review"]] == ["C", "A", "B"]
    assert [p["id"] for p in result["mine"]] == ["A", "D"]
    assert client.detail_calls == [["C", "A"], ["B", "D"]]


def test_fetch_dashboard_retries_partial_search(monkeypatch):
    monkeypatch.setattr(github, "RETRY_DELAY_SECONDS", 0)
    client = FakeClient(["A", "B", "C"], 3, partial_first=2)
    assert len(run_fetch(client)["to_review"]) == 3
    assert client.searches == 3


def test_fetch_dashboard_gives_up_on_persistent_partial_results(monkeypatch):
    monkeypatch.setattr(github, "RETRY_DELAY_SECONDS", 0)
    with pytest.raises(PartialResultsError):
        run_fetch(FakeClient(["A"], 5))
