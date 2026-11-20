import pytest
from fastapi.testclient import TestClient

from app import main
from app import poller as poller_module


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(main.settings_store, "DATA_DIR", tmp_path)
    monkeypatch.setattr(main.settings_store, "SETTINGS_PATH", tmp_path / "settings.json")
    monkeypatch.setattr(poller_module, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    with TestClient(main.app, base_url="http://localhost:8787", headers={"X-PR-Buddy": "1"}) as c:
        yield c


def test_local_host_is_served(client):
    assert client.get("/healthz").status_code == 200


@pytest.mark.parametrize("host", ["attacker.example", "attacker.example:8787", "localhost.attacker.example"])
def test_foreign_host_is_rejected(client, host):
    assert client.get("/api/state", headers={"Host": host}).status_code == 403


@pytest.mark.parametrize("headers", [
    {"Origin": "https://attacker.example"},
    {"Origin": "http://localhost:3000"},
    {"Origin": "http://localhost:8787", "X-PR-Buddy": ""},
    {"X-PR-Buddy": ""},
])
def test_foreign_or_unmarked_change_is_rejected(client, headers):
    assert client.post("/api/refresh", headers=headers).status_code == 403


def test_same_origin_change_is_allowed(client):
    assert client.post("/api/refresh", headers={"Origin": "http://localhost:8787"}).status_code == 200


@pytest.mark.parametrize("payload", [
    {"github_graphql_url": "http://attacker.example/graphql"},
    {"github_graphql_url": "file:///etc/passwd"},
    {"notify": "yes"},
    {"repo_include": "my-org/*"},
    {"poll_interval_seconds": "soon"},
    {"sound": "true"},
    {"quiet_hours": {"start": "25:99"}},
    {"claude_review": {"skill": "x; rm -rf ~"}},
    {"claude_review": {"repos_dir": "relative/path"}},
    {"claude_review": {"repos_dir": "~/Projects\nrm -rf ~"}},
    {"claude_review": {"terminal_app": "Terminal'; open -a Calculator"}},
    {"claude_review": {"permission_mode": "bypassPermissions"}},
    {"claude_review": {"effort": "huge"}},
    {"claude_review": {"open_in": "tmux"}},
    {"claude_review": {"model": "opus; id"}},
    {"claude_review": {"extra_args": "--dangerously-skip-permissions"}},
    {"claude_review": {"extra_args": "--add-dir $(id)"}},
    {"claude_review": {"extra_args": "--allowedTools=Bash"}},
    {"claude_review": {"extra_args": "--mcp-config /tmp/x.json"}},
    {"claude_review": {"extra_args": "--add-dir --settings"}},
    {"claude_review": {"repos_dir": "~/.claude/skills"}},
    {"claude_review": {"announce": "yes"}},
    {"claude_review": {"claim_minutes": 0}},
    {"claude_review": {"claim_minutes": 30.5}},
    {"claude_review": {"repos_dir": "~/Library/Mobile Documents"}},
    ["not", "an", "object"],
])
def test_invalid_settings_are_rejected_and_not_saved(client, payload):
    before = client.get("/api/settings").json()["settings"]
    resp = client.put("/api/settings", json=payload)
    assert resp.status_code == 422 and resp.json()["error"]
    assert client.get("/api/settings").json()["settings"] == before


def test_valid_settings_are_saved(client):
    resp = client.put("/api/settings", json={"github_graphql_url": "https://ghe.example.com/api/graphql", "poll_interval_seconds": 90})
    assert resp.status_code == 200
    saved = client.get("/api/settings").json()["settings"]
    assert saved["github_graphql_url"] == "https://ghe.example.com/api/graphql" and saved["poll_interval_seconds"] == 90


def test_claude_review_settings_are_trimmed_and_saved(client):
    assert client.get("/api/settings").json()["settings"]["claude_review"]["permission_mode"] == "auto"
    update = {"skill": " /my-review ", "repos_dir": "~/code", "open_in": "terminal", "terminal_app": "iTerm",
              "permission_mode": "plan", "model": "opus", "effort": "high", "extra_args": " --add-dir  ~/notes "}
    assert client.put("/api/settings", json={"claude_review": update}).status_code == 200
    assert client.get("/api/settings").json()["settings"]["claude_review"] == {
        "skill": "my-review", "repos_dir": "~/code", "open_in": "terminal", "terminal_app": "iTerm",
        "permission_mode": "plan", "model": "opus", "effort": "high", "extra_args": "--add-dir ~/notes",
        "announce": True, "claim_minutes": 30}


def test_malformed_json_is_rejected(client):
    assert client.put("/api/settings", content="{not json", headers={"content-type": "application/json"}).status_code == 422
    assert client.put("/api/settings", content='{"poll_interval_seconds": Infinity}', headers={"content-type": "application/json"}).status_code == 422


def test_pages_send_security_headers(client):
    headers = client.get("/").headers
    assert "script-src 'self'" in headers["content-security-policy"]
    assert headers["x-content-type-options"] == "nosniff" and headers["x-frame-options"] == "DENY"


def test_index_has_no_inline_scripts(client):
    html = client.get("/").text
    assert "<script>" not in html


def test_sound_choice_is_validated_and_shared_live(client):
    assert client.put("/api/settings", json={"sound_name": "Glass"}).status_code == 200
    assert client.get("/api/state").json()["alert_settings"]["sound_name"] == "Glass"
    client.put("/api/settings", json={"sound_name": "../../etc/passwd"})
    assert client.get("/api/settings").json()["settings"]["sound_name"] == "Tink"
    assert "chirp" in client.get("/api/settings").json()["sounds"]


def test_claim_only_works_for_prs_on_the_dashboard(client):
    assert client.post("/api/prs/claim", json={"id": "unknown"}).status_code == 404
    assert client.post("/api/prs/claim", content="nope").status_code == 404
