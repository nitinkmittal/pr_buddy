# 🤖 PR Buddy

A little bot that floats on top of your Mac apps and keeps you posted on:

- **PRs waiting for your review**: new requests, and new commits pushed to PRs you're reviewing.
- **PRs you opened**: approvals, change requests, comments, CI pass/fail, merge conflicts, merged or closed.

It runs entirely in Docker and polls GitHub with your `GH_TOKEN`. The UI is a web page that can pop the bot out into an
**always-on-top floating window**. Updates also arrive as **native macOS notifications**.

## Quick start

```bash
./start.sh          # builds and starts the container, then opens http://localhost:8787 in Chrome
./stop.sh           # stops it (settings and state are kept in ./data)
```

`start.sh` picks up a token in this order:

1. `GH_TOKEN` in your shell or in `.env` (created from `.env.example` on first run)
2. Your GitHub CLI login (`gh auth token`). Nothing is written to disk.

The token needs the classic `repo` scope, or fine-grained **Pull requests: read** + **Metadata: read** on the repos you care about.
If your org uses SSO, authorize the token for the org.

> Use `./start.sh` rather than a bare `docker compose up`. If the token only comes from `gh`, plain compose won't see it
> (the bot goes dizzy and shows a "GH_TOKEN is not set" banner).

Then in the page:

1. Click **🔔 Enable alerts** and allow notifications. If none show up, check *System Settings → Notifications → Google Chrome*.
2. Click **⧉ Float bot**. The bot moves into a small window that stays above every app. Drag it to a corner.
   Close the floating window to put the bot back in the page.

The floating window uses Chrome/Edge's Document Picture-in-Picture API. It's tied to the dashboard tab, so keep that tab
open (pinning it helps). In Safari or Firefox, **Float bot** opens a compact popup instead, which doesn't stay on top.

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
dark *Night shift*, *Deep sea*, *Ember*; light *Daylight*, *Meadow*, *Lilac*. The bot and the floating window follow the theme.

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
 ┌─────────── Docker (pr-buddy) ───────────┐          ┌──────── Chrome on your Mac ────────┐
 │ poller ── GraphQL search ──► GitHub     │          │ dashboard tab                      │
 │   │  review-requested:@me / author:@me  │   SSE    │   ├─ macOS notifications           │
 │   ├─ diff vs last snapshot → events     │ ───────► │   └─ ⧉ floating always-on-top bot  │
 │   └─ data/state.json, settings.json     │  :8787   │       (Document Picture-in-Picture)│
 └─────────────────────────────────────────┘          └────────────────────────────────────┘
```

The first poll only records a baseline, so you won't get a flood of alerts. Changing filters also resets the baseline.

- `app/github.py`: GraphQL queries, parsing and repo filters
- `app/tracker.py`: snapshot diffing into events, plus PR status
- `app/poller.py`: poll loop, persistence and fan-out to browser clients
- `app/main.py`: FastAPI routes (`/api/state`, `/api/settings`, `/api/refresh`, `/api/stream`)
- `app/static/`: the UI (no build step)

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
