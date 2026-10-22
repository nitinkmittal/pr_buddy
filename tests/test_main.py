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
    with TestClient(main.app, base_url="http://localhost:8787") as c:
        yield c


def test_local_host_is_served(client):
    assert client.get("/healthz").status_code == 200


@pytest.mark.parametrize("host", ["attacker.example", "attacker.example:8787", "localhost.attacker.example"])
def test_foreign_host_is_rejected(client, host):
    assert client.get("/api/state", headers={"Host": host}).status_code == 403


def test_cross_site_change_is_rejected(client):
    assert client.post("/api/refresh", headers={"Origin": "https://attacker.example"}).status_code == 403


def test_same_origin_change_is_allowed(client):
    assert client.post("/api/refresh", headers={"Origin": "http://localhost:8787"}).status_code == 200
