# 🤖 PR Buddy

A little bot that floats on top of your Mac apps and keeps you posted on:

- **PRs waiting for your review**: new requests, and new commits pushed to PRs you're reviewing.
- **PRs you opened**: approvals, change requests, comments, CI pass/fail, merge conflicts, merged or closed.

The server runs in Docker and polls GitHub with your `GH_TOKEN`. On your Mac, a small **desk bot** floats on top of every
app with no window frame, and the full dashboard is a web page. Updates also arrive as **native macOS notifications**.

## Quick start

```bash
./start.sh          # starts the Docker server and the desk bot, then opens http://localhost:8787 in Chrome
./start.sh --no-desk --no-open   # server only
./stop.sh           # stops the desk bot and the server (settings and state are kept in ./data)
```

`start.sh` picks up a token in this order:

1. `GH_TOKEN` in your shell or in `.env` (created from `.env.example` on first run)
2. Your GitHub CLI login (`gh auth token`). Nothing is written to disk.

The token needs the classic `repo` scope, or fine-grained **Pull requests: read** + **Metadata: read** on the repos you care about.
If your org uses SSO, authorize the token for the org.

> Use `./start.sh` rather than a bare `docker compose up`. If the token only comes from `gh`, plain compose won't see it
> (the bot goes dizzy and shows a "GH_TOKEN is not set" banner).

## The desk bot

The bot sits on your screen with no window around it, above every app and on every Space. Drag it wherever you like and
it remembers the spot.

| Level | What you see | Click it to… |
| --- | --- | --- |
| **Icon** | Just the bot: its face shows the mood, the red badge counts reviews waiting. On a new update it chirps, posts a macOS notification and pops a speech bubble out beside itself for a few seconds. | open the card |
| **Card** | The bigger bot: speech bubble, counts, and short lists of PRs to review and your PRs. **Shrink** goes back to the icon. | open the full dashboard (the bot shrinks back to the icon) |
| **Dashboard** | The full web page in your browser. | |

Right-click the bot for *Open dashboard*, *Check GitHub now*, *Show card* and *Quit*.

Opening the dashboard brings your existing PR Buddy tab in Chrome to the front (on the tab you came from) instead of
opening a new one. The first time, macOS asks to let **Electron** control **Google Chrome**: allow it. You can change
this later in *System Settings → Privacy & Security → Automation*. If it's not allowed, a new tab opens instead. The bubble and card always open
towards the middle of the screen, so the bot stays put.

The desk bot is a tiny [Electron](https://www.electronjs.org/) shell in `desk/` that shows the same live page from the Docker
server; it can't live inside Docker because containers can't draw on your Mac's screen. `./start.sh` installs it on first run
(needs Node.js: `brew install node`). Notifications come from the desk bot, and while it's running, browser tabs stay quiet
so you don't get everything twice. Because it's an unsigned local build, macOS may list its notifications under "Electron".

**Without the desk bot** (`--no-desk`), alerts come from the dashboard tab instead: click **🔔 Turn on alerts**.
**⧉ Float bot** puts the bot in Chrome's Picture-in-Picture window, which stays on top but keeps Chrome's title bar.

## What the bot is telling you

| Mood | Meaning |
| --- | --- |
| 🙂 calm, green antenna | Nothing needs you |
| 👀 bobbing, amber antenna, red badge | PRs are waiting for your review (badge = count) |
| 😟 worried brows, red antenna | One of your PRs has failing checks, requested changes or conflicts |
| 😄 hopping, rosy cheeks | Something good just happened (approved / merged / checks passed) |
| 😵 X eyes | GitHub can't be reached or the token is wrong |
| 😴 sleepy | Quiet hours |

The speech bubble cycles through new updates (each links to its PR), then returns to a summary.
The tab title shows the review count too, e.g. `(3) PR Buddy`.

## Finding PRs

The page has three tabs: **To review**, **My PRs** and **Activity** (a log of every update).

- **Search** title, repo, author or `#number`. Press `/` to jump to the search box.
- **Repositories / Authors** in the sidebar: tick one or more. Counts update as you filter, and the shading shows each one's share.
- **Date**: *Updated* or *Opened*, in the last 24 hours / 7 days / 30 days, more than 7 days ago, or between two dates.
- **Status** (My PRs): needs me, awaiting review, ready to merge, needs fixing, draft.
- **Hide bots** (To review) hides Dependabot and other bot PRs.
- **Sort**: recently updated, waiting longest, newest, smallest first, repository.

Each active filter shows as a removable chip above the list. Filters and the selected tab are remembered per tab in this browser.
These filters only change what you see. To stop alerts from a repo, use *Settings → Repositories to watch*.

## Themes

Click **◐ Theme** to choose *Match system* or one of six palettes:
dark *Night shift*, *Deep sea*, *Ember*; light *Daylight*, *Meadow*, *Lilac*. The theme is saved on the server, so the dashboard,
the floating window and the desk bot always match and change together.

## Settings

Click **⚙ Settings** in the UI. Changes apply immediately and are saved to `data/settings.json`.

| Setting | Default | Notes |
| --- | --- | --- |
| Check every | 60 s | Minimum 20 s. Each check costs ~3 of the 5,000 GraphQL points GitHub gives a token per hour (~180/hour at 60 s), so you'll never come close unless other tools share the token. A warning appears in the header if fewer than 500 are left; Settings shows the exact budget. |
| Include team review requests | on | Off = only requests sent to you personally (`user-review-requested:@me`) |
| Include drafts in review queue | off | |
| Only include / Exclude repos | empty | Glob patterns, one per line: `my-org/*`, `owner/repo` |
| Desktop notifications / sound | on | |
| Quiet hours | off | Uses your Mac's local time; the bot still updates, it just stays silent |
| Notify me when… | all except "cleared" and "checks passed" | One toggle per event type |
| GitHub GraphQL endpoint | `https://api.github.com/graphql` | GitHub Enterprise: `https://HOST/api/graphql` |

Port: set `PR_BUDDY_PORT` in `.env` (default `8787`). The server listens on `127.0.0.1` only.

## Corporate proxies (Zscaler etc.)

If HTTPS is intercepted, drop your root CA into `certs/` as a `.crt` file, e.g. `certs/zscaler.crt`, and re-run `./start.sh`.
The image trusts it for both `pip install` and GitHub API calls. `certs/*.crt` is git-ignored.

## Running all the time

The container uses `restart: unless-stopped`, so it comes back whenever Docker Desktop starts.
Turn on *Docker Desktop → Settings → General → Start Docker Desktop when you sign in*, and keep the dashboard as a pinned Chrome tab.
State is saved between restarts, so changes that happened while it was down still show up as alerts on the next poll.

## How it works

```
 ┌─────────── Docker (pr-buddy) ───────────┐          ┌──────────── your Mac ─────────────┐
 │ poller ── GraphQL ──► GitHub            │          │ desk bot (desk/, Electron)        │
 │   │  search IDs, then fetch details     │   SSE    │   icon ⇄ card, macOS notifications│
 │   ├─ diff vs last snapshot → events     │ ───────► │                                   │
 │   └─ data/state.json, settings.json     │  :8787   │ dashboard in Chrome               │
 └─────────────────────────────────────────┘          └───────────────────────────────────┘
```

The first poll only records a baseline, so you won't get a flood of alerts. Changing filters also resets the baseline.

GitHub's search sometimes drops results, especially when a query asks for many fields. PR Buddy works around it like this:

- It searches for PR IDs only, then fetches the details in parallel batches.
- It retries a search that comes back short of GitHub's own total.
- A PR only leaves *To review* after it's missing from two checks in a row.
- One of your PRs that drops out of search is kept if GitHub says it's still open.

So numbers don't flicker and you don't get false alerts.

- `app/github.py`: GraphQL queries, parsing and repo filters
- `app/tracker.py`: snapshot diffing into events, plus PR status
- `app/poller.py`: poll loop, persistence and fan-out to browser clients
- `app/main.py`: FastAPI routes (`/api/state`, `/api/settings`, `/api/refresh`, `/api/stream`)
- `app/static/`: the UI (no build step)
- `desk/`: the desk bot (`main.js` window and native bits, `preload.js` bridge, `install.sh`)

## Development

```bash
docker build --target test -t pr-buddy-test . && docker run --rm pr-buddy-test   # run unit tests
docker compose logs -f                                                           # follow server logs
```

## Similar free tools

If you'd rather use a native app, these are worth a look:

- [Gitify](https://gitify.io): free, open source (MIT) menu bar app for GitHub notifications, including review requests. It mirrors
  your GitHub notification inbox rather than PR state (CI, approvals, conflicts).
- [Unblockd](https://alternativeto.net/software/unblockd/about): free, MIT-licensed native menu bar app with a unified PR view across GitHub, GitLab and Bitbucket.
- [GitBar](https://apps.apple.com/us/app/gitbar/id6686394657) and [Git Glance](https://apps.apple.com/app/git-glance/id6760653851): free Mac App Store menu bar apps listing PRs that need your review.
- [PullBar Pro](https://apps.apple.com/us/app/pullbarpro/id6462591649): free with in-app purchases; shows PRs to review, PRs you created and PRs assigned to you.
- [gh-dash](https://github.com/dlvhdr/gh-dash): free terminal dashboard (a `gh` extension) for PRs and issues, with no notifications.

PR Buddy differs by running fully in Docker, tracking the state of your own PRs (CI, conflicts, reviews) rather than just
notifications, and staying visible as a floating window instead of hiding in the menu bar.
