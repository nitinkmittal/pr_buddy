import asyncio
import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import settings as settings_store
from .poller import Poller

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
STATIC_DIR = Path(__file__).parent / "static"
poller: Poller | None = None


@asynccontextmanager
async def run_lifespan(app: FastAPI):
    global poller
    poller = Poller()
    task = asyncio.create_task(poller.run_forever())
    yield
    task.cancel()


app = FastAPI(title="PR Buddy", lifespan=run_lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.middleware("http")
async def add_revalidate_header(request: Request, call_next):
    # Always revalidate the UI so a rebuilt container never serves stale JS/CSS.
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/")
async def get_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/healthz")
async def get_health():
    return {"ok": True}


@app.get("/api/state")
async def get_state():
    return poller.build_public_state()


@app.get("/api/settings")
async def get_settings():
    return {"settings": settings_store.load_settings(), "event_types": settings_store.EVENT_TYPES}


@app.put("/api/settings")
async def update_settings(request: Request):
    update = await request.json()
    saved = settings_store.save_settings(update)
    if set(update) - settings_store.DISPLAY_ONLY_KEYS:
        poller.request_refresh()
    # Push display changes (e.g. theme) to every open view right away.
    poller.broadcast({"type": "state", "state": poller.build_public_state()})
    return {"settings": saved}


@app.post("/api/select-tab")
async def select_tab(request: Request):
    """Ask open dashboards to switch tab (used when the desk bot brings the dashboard forward)."""
    tab = (await request.json()).get("tab")
    if tab in ("review", "mine", "activity"):
        poller.broadcast({"type": "select-tab", "tab": tab})
    return {"ok": True}


@app.post("/api/refresh")
async def trigger_refresh():
    poller.request_refresh()
    return {"ok": True}


@app.post("/api/events/clear")
async def clear_events():
    poller.events = []
    poller.save_state()
    poller.broadcast({"type": "state", "state": poller.build_public_state()})
    return {"ok": True}


@app.get("/api/stream")
async def stream_updates(request: Request, client: str = "browser"):
    queue = poller.add_subscriber()
    is_desk = client == "desk"
    if is_desk:
        # Tell browser tabs the desktop bot is handling alerts.
        poller.desk_clients += 1
        poller.broadcast({"type": "state", "state": poller.build_public_state()})

    async def generate_messages():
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
