import copy
import json
import os
from pathlib import Path

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
SETTINGS_PATH = DATA_DIR / "settings.json"

EVENT_TYPES = [
    "review_requested",
    "review_request_cleared",
    "new_commits",
    "approved",
    "changes_requested",
    "commented",
    "checks_failed",
    "checks_passed",
    "merge_conflict",
    "pr_merged",
    "pr_closed",
]

THEMES = ["system", "night", "deepsea", "ember", "daylight", "meadow", "lilac"]
# Changing these doesn't need a fresh GitHub check.
DISPLAY_ONLY_KEYS = {"theme"}

DEFAULT_SETTINGS = {
    "poll_interval_seconds": 60,
    "include_team_requests": True,
    "include_drafts": False,
    "repo_include": [],
    "repo_exclude": [],
    "github_graphql_url": "https://api.github.com/graphql",
    "theme": "system",
    "desktop_notifications": True,
    "sound": True,
    "quiet_hours": {"enabled": False, "start": "19:00", "end": "08:00"},
    "notify": {t: t not in ("review_request_cleared", "checks_passed") for t in EVENT_TYPES},
}

MIN_POLL_SECONDS = 20


def merge_settings(base: dict, override: dict) -> dict:
    """Deep-merge override into base, ignoring unknown keys."""
    result = copy.deepcopy(base)
    for key, value in (override or {}).items():
        if key not in result:
            continue
        if isinstance(result[key], dict) and isinstance(value, dict):
            result[key] = merge_settings(result[key], value)
        else:
            result[key] = value
    return result


def validate_settings(settings: dict) -> dict:
    settings["poll_interval_seconds"] = max(MIN_POLL_SECONDS, int(settings["poll_interval_seconds"]))
    for key in ("repo_include", "repo_exclude"):
        settings[key] = [p.strip() for p in settings[key] if isinstance(p, str) and p.strip()]
    if settings["theme"] not in THEMES:
        settings["theme"] = "system"
    for key in ("include_team_requests", "include_drafts", "desktop_notifications", "sound"):
        settings[key] = bool(settings[key])
    return settings


def load_settings() -> dict:
    stored = {}
    if SETTINGS_PATH.exists():
        try:
            stored = json.loads(SETTINGS_PATH.read_text())
        except json.JSONDecodeError:
            stored = {}
    return validate_settings(merge_settings(DEFAULT_SETTINGS, stored))


def save_settings(update: dict) -> dict:
    settings = validate_settings(merge_settings(load_settings(), update))
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(settings, indent=2))
    return settings
