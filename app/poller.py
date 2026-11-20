import asyncio
import json
import logging
import os
from datetime import datetime, timedelta, timezone

import httpx

from . import settings as settings_store
from .github import GitHubClient, GitHubError, PartialResultsError, build_claim_comment, drop_finished_claims
from .tracker import (
    build_closed_events,
    build_mine_events,
    build_review_list_events,
    build_reviewed_events,
    carry_missing_prs,
    carry_unknown_mergeable,
    index_by_id,
    list_removed_prs,
    resolve_pr_status,
)

log = logging.getLogger("pr-buddy")
STATE_PATH = settings_store.DATA_DIR / "state.json"
MAX_EVENTS = 100
# After this many partial searches in a row, tell the user instead of quietly waiting.
PARTIAL_LIMIT = 3


def build_scope_key(settings: dict) -> str:
    keys = ("include_team_requests", "include_drafts", "repo_include", "repo_exclude", "github_graphql_url")
    return json.dumps([settings[k] for k in keys])


def get_token() -> str:
    return os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""


class Poller:
    def __init__(self):
        self.subscribers: set[asyncio.Queue] = set()
        self.desk_clients = 0
        self.wake = asyncio.Event()
        self.snapshot = {"viewer": None, "to_review": [], "reviewed": [], "mine": [], "rate_limit": None}
        self.events: list[dict] = []
        self.last_poll: str | None = None
        self.error: str | None = None
        self.has_baseline = False
        self.polling = False
        self.partial_count = 0
        self.client: GitHubClient | None = None
        self.client_key = None
        self.heartbeat = datetime.now(timezone.utc)
        self.load_state()

    def load_state(self):
        if not STATE_PATH.exists():
            return
        try:
            saved = json.loads(STATE_PATH.read_text())
        except json.JSONDecodeError:
            return
        self.snapshot = saved.get("snapshot", self.snapshot)
        self.events = saved.get("events", [])
        self.last_poll = saved.get("last_poll")
        self.has_baseline = bool(self.last_poll)

    def save_state(self):
        payload = {"snapshot": self.snapshot, "events": self.events, "last_poll": self.last_poll}
        settings_store.write_json_atomic(STATE_PATH, payload)

    def build_public_state(self) -> dict:
        mine = [{**pr, "status": resolve_pr_status(pr)} for pr in self.snapshot["mine"]]
        return {
            "viewer": self.snapshot["viewer"],
            "rate_limit": self.snapshot["rate_limit"],
            "to_review": self.snapshot["to_review"],
            "reviewed": self.snapshot.get("reviewed", []),
            "mine": mine,
            "events": self.events,
            "last_poll": self.last_poll,
            "error": self.error,
            "token_configured": bool(get_token()),
            "polling": self.polling,
            "desk_connected": self.desk_clients > 0,
            **self.build_display_settings(),
        }

    @staticmethod
    def build_display_settings() -> dict:
        settings = settings_store.load_settings()
        return {"theme": settings["theme"], "alert_settings": {k: settings[k] for k in settings_store.ALERT_KEYS}}

    def add_subscriber(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=50)
        self.subscribers.add(queue)
        return queue

    def remove_subscriber(self, queue: asyncio.Queue):
        self.subscribers.discard(queue)

    def broadcast(self, message: dict):
        for queue in list(self.subscribers):
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(message)

    def check_alive(self) -> bool:
        """False when the poll loop has stopped or hung well past its interval."""
        limit = settings_store.load_settings()["poll_interval_seconds"] + 180
        return (datetime.now(timezone.utc) - self.heartbeat).total_seconds() < limit

    def get_client(self, settings: dict) -> GitHubClient:
        token = get_token()
        if not token:
            raise GitHubError("GH_TOKEN is not set.")
        key = (token, settings["github_graphql_url"])
        if self.client_key != key:
            # The old client may still be mid-request elsewhere; it's dropped, not closed.
            self.client, self.client_key = GitHubClient(token, settings["github_graphql_url"]), key
        return self.client

    def find_pr(self, pr_id: str) -> dict | None:
        return next((pr for key in ("to_review", "reviewed", "mine") for pr in self.snapshot.get(key, []) if pr["id"] == pr_id), None)

    async def claim_review(self, pr_id: str, force: bool) -> dict:
        """Before a review: stop if someone else started one recently (unless forced), else post our marker."""
        settings = settings_store.load_settings()
        review = settings["claude_review"]
        client = self.get_client(settings)
        viewer, claims = await client.fetch_claims(pr_id)
        claims = drop_finished_claims(claims, (self.find_pr(pr_id) or {}).get("reviews") or [])
        since = datetime.now(timezone.utc) - timedelta(minutes=review["claim_minutes"])
        recent = [c for c in claims if datetime.fromisoformat(c["at"]) >= since]
        others = [c for c in recent if c["login"] != viewer]
        if others and not force:
            return {"status": "claimed", "claims": others}
        posted = False
        if review["announce"] and not any(c["login"] == viewer for c in recent):
            at = await client.post_comment(pr_id, build_claim_comment(viewer))
            claims = [{"login": viewer, "at": at}] + [c for c in claims if c["login"] != viewer]
            posted = True
        for key in ("to_review", "reviewed", "mine"):
            for pr in self.snapshot.get(key, []):
                if pr["id"] == pr_id:
                    pr["review_claims"] = claims
        self.broadcast({"type": "state", "state": self.build_public_state()})
        return {"status": "ok", "posted": posted}

    def request_refresh(self):
        self.wake.set()

    async def run_poll(self, client: GitHubClient, settings: dict) -> list[dict]:
        fresh = await client.fetch_dashboard(settings)
        viewer = fresh["viewer"]["login"]
        fresh["scope"] = build_scope_key(settings)
        for key in ("to_review", "reviewed", "mine"):
            fresh[key] = carry_unknown_mergeable(self.snapshot.get(key, []), fresh[key])
        new_events: list[dict] = []
        # Diff only against a comparable baseline: same user and same filters, else just reset.
        same_viewer = self.snapshot["viewer"] and self.snapshot["viewer"]["login"] == viewer
        if self.has_baseline and same_viewer and self.snapshot.get("scope") == fresh["scope"]:
            fresh["to_review"] = carry_missing_prs(self.snapshot["to_review"], fresh["to_review"])
            # A PR leaving "to review" because I reviewed it lands in "reviewed"; don't carry it in both.
            fresh["to_review"] = [pr for pr in fresh["to_review"] if pr["id"] not in index_by_id(fresh.get("reviewed", []))]
            fresh["reviewed"] = carry_missing_prs(self.snapshot.get("reviewed", []), fresh.get("reviewed", []))
            removed = list_removed_prs(self.snapshot["mine"], fresh["mine"])
            if removed:
                states = await client.fetch_pr_states([pr["id"] for pr in removed])
                # Still open means search just missed it; keep it instead of reporting a change.
                fresh["mine"] += [pr for pr in removed if states.get(pr["id"]) == "OPEN"]
                new_events += build_closed_events(removed, states)
            new_events += build_review_list_events(self.snapshot["to_review"], fresh["to_review"])
            new_events += build_mine_events(self.snapshot["mine"], fresh["mine"], viewer)
            new_events += build_reviewed_events(self.snapshot.get("reviewed", []), fresh.get("reviewed", []))
        notify = settings["notify"]
        new_events = [e for e in new_events if notify.get(e["type"], True)]
        self.snapshot = fresh
        self.has_baseline = True
        self.events = (new_events[::-1] + self.events)[:MAX_EVENTS]
        return new_events

    async def run_forever(self):
        while True:
            self.wake.clear()
            settings = settings_store.load_settings()
            token = get_token()
            if not token:
                self.error = "GH_TOKEN is not set. Start with ./start.sh (uses your gh login) or add GH_TOKEN to .env."
            else:
                client = self.get_client(settings)
                self.polling = True
                self.broadcast({"type": "state", "state": self.build_public_state()})
                try:
                    new_events = await self.run_poll(client, settings)
                    self.error = None
                    self.partial_count = 0
                    self.last_poll = datetime.now(timezone.utc).isoformat()
                    self.save_state()
                    if new_events:
                        self.broadcast({"type": "events", "events": new_events})
                except PartialResultsError as exc:
                    # Usually a transient search glitch; if it keeps happening (e.g. SSO not authorised), say so.
                    log.warning("skipped poll: %s", exc)
                    self.partial_count += 1
                    if self.partial_count >= PARTIAL_LIMIT:
                        self.error = f"{exc}. If your org uses SAML SSO, authorise your token for it."
                except (GitHubError, httpx.HTTPError) as exc:
                    log.warning("poll failed: %s", exc)
                    self.error = str(exc) or exc.__class__.__name__
                except Exception as exc:
                    # Never let one odd response or a disk error stop polling for good.
                    log.exception("poll crashed")
                    self.error = f"Checking GitHub failed unexpectedly ({exc.__class__.__name__}). Retrying."
                finally:
                    self.polling = False
            self.heartbeat = datetime.now(timezone.utc)
            self.broadcast({"type": "state", "state": self.build_public_state()})
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=settings["poll_interval_seconds"])
            except asyncio.TimeoutError:
                pass
