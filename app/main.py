import asyncio
import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import settings as settings_store
from .github import GitHubError
from .poller import Poller

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
STATIC_DIR = Path(__file__).parent / "static"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]"}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
# A custom header forces a CORS preflight (which we never approve), so other sites can't send changes.
CHANGE_HEADER = "x-pr-buddy"
# Inline style attributes are used for theme swatches and facet bars; scripts must come from our own files.
CONTENT_SECURITY_POLICY = "; ".join([
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' https: data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])
SECURITY_HEADERS = {
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
}
poller: Poller | None = None
poll_task: asyncio.Task | None = None


@asynccontextmanager
async def run_lifespan(app: FastAPI):
    global poller, poll_task
    poller = Poller()
    poll_task = asyncio.create_task(poller.run_forever())
    yield
    poll_task.cancel()


app = FastAPI(title="PR Buddy", lifespan=run_lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def get_hostname(value: str) -> str:
    """'localhost:8787' -> 'localhost'; also handles '[::1]:8787'."""
    return value.rsplit(":", 1)[0] if value.count(":") == 1 or value.startswith("[") else value


def check_request_allowed(request: Request) -> bool:
    # Rejecting other Host names blocks DNS-rebinding sites from reading or changing anything.
    if get_hostname(request.headers.get("host", "")) not in LOCAL_HOSTS:
        return False
    if request.method in SAFE_METHODS:
        return True
    # Changes must carry our header and, from a browser, come from this exact origin (port included).
    origin = request.headers.get("origin")
    if origin and origin.split("://", 1)[-1] != request.headers.get("host"):
        return False
    return request.headers.get(CHANGE_HEADER) == "1"


@app.middleware("http")
async def reject_foreign_requests(request: Request, call_next):
    if not check_request_allowed(request):
        return PlainTextResponse("Forbidden", status_code=403)
    return await call_next(request)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.update(SECURITY_HEADERS)
    # Always revalidate the UI so a rebuilt container never serves stale JS/CSS.
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/")
async def get_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/healthz")
async def get_health():
    # Unhealthy (in docker ps and Docker Desktop) when the poll loop died or hung.
    alive = poll_task is not None and not poll_task.done() and poller.check_alive()
    return JSONResponse({"ok": alive}, status_code=200 if alive else 503)


@app.get("/api/state")
async def get_state():
    return poller.build_public_state()


@app.get("/api/settings")
async def get_settings():
    return {"settings": settings_store.load_settings(), "event_types": settings_store.EVENT_TYPES, "sounds": settings_store.SOUNDS}


@app.put("/api/settings")
async def update_settings(request: Request):
    try:
        update = await request.json()
        saved = settings_store.save_settings(update)
    except ValueError as exc:
        # SettingsError and malformed JSON both land here; nothing is saved.
        message = str(exc) if isinstance(exc, settings_store.SettingsError) else "Settings must be valid JSON."
        return JSONResponse({"error": message}, status_code=422)
    if set(update) - settings_store.DISPLAY_ONLY_KEYS:
        poller.request_refresh()
    # Push display changes (e.g. theme) to every open view right away.
    poller.broadcast({"type": "state", "state": poller.build_public_state()})
    return {"settings": saved}


@app.post("/api/refresh")
async def trigger_refresh():
    poller.request_refresh()
    return {"ok": True}


@app.post("/api/prs/claim")
async def claim_review(request: Request):
    """Called before a review starts; 409 means someone else started reviewing it recently."""
    try:
        body = await request.json()
    except ValueError:
        body = None
    pr_id = body.get("id") if isinstance(body, dict) else None
    # Only PRs on the dashboard, so this can't comment anywhere else.
    if not isinstance(pr_id, str) or not poller.find_pr(pr_id):
        return JSONResponse({"error": "That PR isn't on your dashboard."}, status_code=404)
    try:
        result = await poller.claim_review(pr_id, force=body.get("force") is True)
    except (GitHubError, httpx.HTTPError, KeyError, TypeError) as exc:
        logging.getLogger("pr-buddy").warning("claim failed: %s", exc)
        return JSONResponse({"error": f"GitHub said: {exc or exc.__class__.__name__}"}, status_code=502)
    return JSONResponse(result, status_code=409 if result["status"] == "claimed" else 200)


@app.post("/api/events/clear")
async def clear_events():
    logging.getLogger("pr-buddy").info("activity cleared (%d entries)", len(poller.events))
    poller.events = []
    poller.save_state()
    poller.broadcast({"type": "state", "state": poller.build_public_state()})
    return {"ok": True}


@app.get("/api/stream")
async def stream_updates(request: Request, client: str = "browser"):
    is_desk = client == "desk"

    async def generate_messages():
        # Subscribe inside the generator so the finally block always undoes it.
        queue = poller.add_subscriber()
        if is_desk:
            # Tell browser tabs the desktop bot is handling alerts.
            poller.desk_clients += 1
            poller.broadcast({"type": "state", "state": poller.build_public_state()})
        try:
            yield f"data: {json.dumps({'type': 'state', 'state': poller.build_public_state()})}\n\n"
            while not await request.is_disconnected():
                try:
                    message = await asyncio.wait_for(queue.get(), timeout=15)
                    yield f"data: {json.dumps(message)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            poller.remove_subscriber(queue)
            if is_desk:
                poller.desk_clients -= 1
                poller.broadcast({"type": "state", "state": poller.build_public_state()})

    return StreamingResponse(generate_messages(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})
