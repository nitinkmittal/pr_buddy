import copy
import json
import logging
import math
import os
import re
from pathlib import Path
from urllib.parse import urlparse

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
# "chirp" is PR Buddy's own sound; the rest are macOS system sounds (/System/Library/Sounds).
SOUNDS = ["chirp", "Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink"]
DEFAULT_SOUND = "Tink"
# The bot and every open dashboard need these live, not just at startup.
ALERT_KEYS = ("desktop_notifications", "sound", "sound_name", "quiet_hours")
# Changing these doesn't need a fresh GitHub check.
DISPLAY_ONLY_KEYS = {"theme", "claude_review"}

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
    "sound_name": DEFAULT_SOUND,
    "quiet_hours": {"enabled": False, "start": "19:00", "end": "08:00"},
    "notify": {t: t not in ("review_request_cleared", "checks_passed") for t in EVENT_TYPES},
    # The desk app runs `claude [options] "/<skill> <PR url>"` in <repos_dir>/<repo> when that clone exists.
    "claude_review": {
        "skill": "code-review", "repos_dir": "~/Projects", "open_in": "panel", "terminal_app": "Terminal",
        "permission_mode": "auto", "model": "", "effort": "", "extra_args": "",
        # Post a "started reviewing" comment, and treat others' comments as taken for this many minutes.
        "announce": True, "claim_minutes": 30,
    },
}

MIN_CLAIM_MINUTES = 1
MAX_CLAIM_MINUTES = 1440
MIN_POLL_SECONDS = 20
MAX_POLL_SECONDS = 3600
BOOL_KEYS = ("include_team_requests", "include_drafts", "desktop_notifications", "sound")
TIME_PATTERN = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
# These end up in a shell script on the Mac, so keep them to plain names and paths.
SKILL_PATTERN = re.compile(r"^[A-Za-z0-9][\w:.-]{0,99}$")
TERMINAL_APP_PATTERN = re.compile(r"^[\w][\w .-]{0,59}$")
REPOS_DIR_PATTERN = re.compile(r"^[~/][^\x00-\x1f\x7f]{0,499}$")
MODEL_PATTERN = re.compile(r"^[\w.:\[\]-]{0,80}$")
EXTRA_VALUE_PATTERN = re.compile(r"^[\w@%+=:,./~-]+$")
# Only flags that can't widen what Claude may run unprompted; the desk app applies the same list.
EXTRA_VALUE_FLAGS = {"--add-dir", "--fallback-model", "--agent"}
EXTRA_PLAIN_FLAGS = {"--verbose", "--debug"}
# Hidden folders (~/.claude…) and ~/Library are off limits for clones.
REPOS_DIR_FORBIDDEN = re.compile(r"(^|/)\.|^~/Library(/|$)")
# "" = Claude's own default. bypassPermissions is left out on purpose: the PR under review is untrusted input.
PERMISSION_MODES = ["", "auto", "acceptEdits", "manual", "plan", "dontAsk"]
EFFORTS = ["", "low", "medium", "high", "xhigh", "max"]
OPEN_IN = ["panel", "terminal"]

log = logging.getLogger("pr-buddy")


class SettingsError(ValueError):
    """Settings input is the wrong shape; the message is safe to show the user."""


def merge_settings(base: dict, override: dict) -> dict:
    """Deep-merge override into base, ignoring unknown keys."""
    if not isinstance(override, dict):
        raise SettingsError("Settings must be a JSON object.")
    result = copy.deepcopy(base)
    for key, value in override.items():
        if key not in result:
            continue
        if isinstance(result[key], dict):
            if not isinstance(value, dict):
                raise SettingsError(f"{key} must be an object.")
            result[key] = merge_settings(result[key], value)
        else:
            result[key] = value
    return result


def validate_graphql_url(url) -> str:
    # GH_TOKEN is sent to this URL, so only allow HTTPS to a real host.
    parsed = urlparse(url) if isinstance(url, str) else None
    if not parsed or parsed.scheme != "https" or not parsed.hostname:
        raise SettingsError("GitHub GraphQL endpoint must be an https:// URL.")
    return url.strip()


def validate_settings(settings: dict) -> dict:
    interval = settings["poll_interval_seconds"]
    if isinstance(interval, bool) or not isinstance(interval, (int, float)) or not math.isfinite(interval):
        raise SettingsError("Check interval must be a number of seconds.")
    settings["poll_interval_seconds"] = min(MAX_POLL_SECONDS, max(MIN_POLL_SECONDS, int(interval)))
    for key in ("repo_include", "repo_exclude"):
        patterns = settings[key]
        if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
            raise SettingsError(f"{key} must be a list of repository patterns.")
        settings[key] = [p.strip() for p in patterns if p.strip()]
    for key in BOOL_KEYS:
        if not isinstance(settings[key], bool):
            raise SettingsError(f"{key} must be true or false.")
    if settings["theme"] not in THEMES:
        settings["theme"] = "system"
    if settings["sound_name"] not in SOUNDS:
        settings["sound_name"] = DEFAULT_SOUND
    settings["github_graphql_url"] = validate_graphql_url(settings["github_graphql_url"])
    quiet = settings["quiet_hours"]
    if not isinstance(quiet["enabled"], bool) or not all(isinstance(quiet[k], str) and TIME_PATTERN.match(quiet[k]) for k in ("start", "end")):
        raise SettingsError("Quiet hours need an on/off flag and HH:MM start and end times.")
    if not all(isinstance(v, bool) for v in settings["notify"].values()):
        raise SettingsError("Alert choices must be true or false.")
    settings["claude_review"] = validate_claude_review(settings["claude_review"])
    return settings


def validate_claude_review(review: dict) -> dict:
    cleaned = {k: v.strip() if isinstance(v, str) else v for k, v in review.items()}
    cleaned["skill"] = cleaned["skill"].lstrip("/") if isinstance(cleaned["skill"], str) else cleaned["skill"]
    checks = (
        ("skill", SKILL_PATTERN, "Claude review skill must be a skill name like code-review."),
        ("repos_dir", REPOS_DIR_PATTERN, "Projects folder must be a path starting with ~ or /."),
        ("terminal_app", TERMINAL_APP_PATTERN, "Terminal app must be an app name like Terminal or iTerm."),
    )
    for key, pattern, message in checks:
        if not isinstance(cleaned[key], str) or not pattern.match(cleaned[key]):
            raise SettingsError(message)
    if REPOS_DIR_FORBIDDEN.search(cleaned["repos_dir"]):
        raise SettingsError("Projects folder can't be a hidden folder or inside ~/Library.")
    choices = (
        ("open_in", OPEN_IN, "Open reviews in must be panel or terminal."),
        ("permission_mode", PERMISSION_MODES, f"Permission mode must be one of: {', '.join(m or 'default' for m in PERMISSION_MODES)}."),
        ("effort", EFFORTS, f"Effort must be one of: {', '.join(e or 'default' for e in EFFORTS)}."),
    )
    for key, allowed, message in choices:
        if cleaned[key] not in allowed:
            raise SettingsError(message)
    if not isinstance(cleaned["model"], str) or not MODEL_PATTERN.match(cleaned["model"]):
        raise SettingsError("Model must be a model name or alias like opus, or empty for Claude's default.")
    cleaned["extra_args"] = validate_extra_args(cleaned["extra_args"])
    if not isinstance(cleaned["announce"], bool):
        raise SettingsError("Posting a \"started reviewing\" comment must be on or off.")
    minutes = cleaned["claim_minutes"]
    if isinstance(minutes, bool) or not isinstance(minutes, int) or not MIN_CLAIM_MINUTES <= minutes <= MAX_CLAIM_MINUTES:
        raise SettingsError(f"Skip time must be {MIN_CLAIM_MINUTES} to {MAX_CLAIM_MINUTES} minutes.")
    return cleaned


def validate_extra_args(text) -> str:
    message = "Extra Claude arguments can only be --add-dir PATH, --fallback-model NAME, --agent NAME, --verbose or --debug."
    tokens = text.split() if isinstance(text, str) else None
    if tokens is None or len(tokens) > 20:
        raise SettingsError(message)
    args, rest = [], iter(tokens)
    for token in rest:
        flag, _, inline = token.partition("=")
        if flag in EXTRA_PLAIN_FLAGS and "=" not in token:
            args.append(flag)
            continue
        value = inline if "=" in token else next(rest, "")
        if flag not in EXTRA_VALUE_FLAGS or not value or value.startswith("-") or not EXTRA_VALUE_PATTERN.match(value):
            raise SettingsError(message)
        args += [flag, value]
    return " ".join(args)


def write_json_atomic(path: Path, data) -> None:
    """Write via a temp file + rename so a crash mid-write never leaves a half-written file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, path)


def load_settings() -> dict:
    stored = {}
    if SETTINGS_PATH.exists():
        try:
            stored = json.loads(SETTINGS_PATH.read_text())
        except json.JSONDecodeError:
            stored = {}
    try:
        return validate_settings(merge_settings(DEFAULT_SETTINGS, stored))
    except SettingsError as exc:
        # A hand-edited or old settings file shouldn't take the app down.
        log.warning("ignoring invalid settings file: %s", exc)
        return validate_settings(copy.deepcopy(DEFAULT_SETTINGS))


def save_settings(update: dict) -> dict:
    settings = validate_settings(merge_settings(load_settings(), update))
    write_json_atomic(SETTINGS_PATH, settings)
    return settings
