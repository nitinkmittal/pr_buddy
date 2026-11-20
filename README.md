# 🤖 PR Buddy

A little bot that floats on top of your Mac apps and keeps you posted on:

- **PRs waiting for your review**: new requests, and new commits pushed to PRs you're reviewing.
- **PRs you opened**: approvals, change requests, comments, CI pass/fail, merge conflicts, merged or closed.

The server runs in Docker and polls GitHub with your `GH_TOKEN`. On your Mac, a small **desk bot** floats on top of every
app with no window frame, and the full dashboard is a web page. Updates also arrive as **native macOS notifications**.

## Install (once)

You need a Mac with **[Docker Desktop](https://www.docker.com/products/docker-desktop/)** and **Node.js**
(`brew install --cask docker node`). Then:

```bash
git clone <this repo> pr-buddy && cd pr-buddy
./setup.sh
```

`setup.sh` walks you through everything and finishes with PR Buddy running:

1. Checks Docker Desktop and Node.js are installed, and says how to get them if not.
2. Sets up GitHub access. It uses your GitHub CLI login (`gh auth login`) if you have one; otherwise it asks for a
   token, checks it with GitHub, and saves it to `.env`, readable only by you. Create a token
   [here](https://github.com/settings/tokens): classic with `repo` scope, or fine-grained with *Pull requests: read* and
   *Metadata: read*. If your org uses SSO, authorize the token for it.
3. Installs the desk bot.
4. Adds **PR Buddy** to `~/Applications`.
5. Asks whether to start PR Buddy when you log in.

Behind a corporate proxy like Zscaler, the root certificate is picked up from your keychain automatically.

## Everyday use

| To… | Do this |
| --- | --- |
| **Open** | Spotlight or Launchpad → **PR Buddy**. It starts Docker Desktop if needed, then the bot and the dashboard. No terminal involved. Opening it again while it runs just brings the dashboard forward (running reviews stay open). |
| **Use** | Click the bot (or one of its badges) for the dashboard. PR links open GitHub in PR Buddy's own tabs. Minimize or close the dashboard, or click the bot in its sidebar, to get the floating bot back. Right-click the bot for options. |
| **Quit** | Right-click the bot → **Quit PR Buddy**, or **⌘Q** in the dashboard. This stops everything, including the server. |
| **Start at login** | `./setup.sh --login` (or `--no-login` to turn it off). At login only the bot appears. |
| **Update** | `git pull`, quit PR Buddy, then open it again. It rebuilds what changed. |
| **Uninstall** | `./uninstall.sh` removes the app, login item, container and image. Add `--purge` to also delete settings, history and the saved token. |

If PR Buddy can't start, a dialog says why (for example "Docker Desktop isn't installed") and links to the log.

From a terminal, `./start.sh` and `./stop.sh` do the same as opening and quitting. `./start.sh --no-desk` skips the
bot and opens the dashboard in your browser instead.

## The desk bot

The bot sits on your screen with no window around it, above every app and on every Space. Drag it wherever you like and
it remembers the spot.

It's a small bot with two badges:

- **Red (top right):** PRs waiting on your review. Click the badge to open the dashboard on *Others' PRs → Needs you*.
- **Accent (top left):** your PRs that need you (approved and ready, changes requested, failing checks or conflicts).
  Click it to open *My PRs*.

Clicking the bot itself opens the dashboard on the tab you last used. Its face shows the overall mood. When something
changes it chirps, posts a macOS notification and pops a speech bubble out beside itself for a few seconds; the bubble's
*Open PR* link goes straight to that PR.

Right-click the bot for *Open dashboard*, *Check GitHub now* and *Quit*. The bubble always opens towards the middle of
the screen, so the bot stays put.

The desk bot shows the dashboard in **its own window**, and the two take turns: while you're using the dashboard the floating
bot hides, and it comes back as soon as you minimize (⌘M) or close (⌘W) the dashboard, click into another app, or click
the bot in the dashboard's sidebar. While PR Buddy runs it's a normal Mac app: it has a Dock icon (click it, or use its
right-click menu, to bring the dashboard back), shows up in ⌘Tab, and the dashboard minimizes to the Dock, zooms and
goes full screen (⌃⌘F). The bot is a floating panel, so it stays above other apps, even full-screen ones, on every Space.
`./start.sh` wraps Electron as `desk/dist/PR Buddy.app` so the Dock, ⌘Tab and menu bar show PR Buddy and its icon.
Alerts keep coming while the bot is hidden. Opening the dashboard again brings the same window back, so you never pile up
duplicate tabs. `./start.sh` opens this window
(with `--no-desk`, it opens the dashboard in Chrome instead).

### One window, with tabs

The dashboard window works like a browser. Its title bar is a tab strip: **Dashboard** is always the first tab (with a
badge for PRs that need you), and PR links (from the dashboard, the bot's bubble, notifications and Claude's output in
the terminal panel) open GitHub **in a tab next to it**.

- **One tab per PR.** Opening a PR that already has a tab switches to it without reloading, so your place and any
  half-written comment stay put. A link to a specific part (*Files changed*, a comment) loads it in that same tab.
- **The terminal panel stays docked under every tab**, so you can read the PR on GitHub while Claude reviews it.
- **Sign in once.** The first time, sign in to GitHub in a tab (single sign-on works). PR Buddy keeps its own GitHub
  login, separate from your browser's, saved like a browser does.
- **Keys:** **⌘1** dashboard, **⌘2…⌘9** other tabs, **⌃Tab** / **⌃⇧Tab** next and previous, **⌘W** close the tab,
  **⌘[** / **⌘]** back and forward, **⌘R** reload, **⇧⌘O** open the page in your browser. Middle-click closes a tab.
  Back, forward, reload and *open in browser* are also buttons at the right of the strip, and right-click on a GitHub
  page offers copy/paste, *Open Link in New Tab* and *Open Link in Browser*.
- Links to other sites open in your browser. GitHub pages get no access to PR Buddy or your Mac, only the clipboard
  (for GitHub's copy buttons).
- Prefer your browser? Untick **View → Open GitHub Links in PR Buddy**.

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

## Reading a row

Each PR shows its status in four columns, so you rarely need to open it:

| Column | Shows |
| --- | --- |
| **Reviews** | The verdict (*Approved*, *Changes requested*, *3 unresolved*, *Awaiting review*, *Commented*, *No reviewers*) and an avatar per reviewer, ringed green / red / blue by their review, dimmed if they haven't reviewed yet. Below it, the names of who reviewed (✓ approved, ✕ changes, 💬 commented), how many of their conversations are still unresolved, and who it's still waiting on, including *you*. Reviewers often ask for changes in comments without formally requesting them; *N unresolved* catches that. |
| **Checks** | CI result with counts: *6 passed*, *2 failing*, *3 running*, or *No checks*. Hover for the full breakdown. |
| **State** | *Draft*, *Conflicts*, *Ready to merge* (approved, checks passing, no conflicts, no unresolved conversations) or *Open*, with its age once it's over two days old (amber, then red after two weeks). |
| **Size** | Lines added and removed. Hover for the number of files. |

## Finding PRs

The page has three tabs:

- **Others' PRs**: open PRs you're asked to review or have already reviewed. Each row has a **you** line showing where
  you stand:
  - **Status:** *Review requested*, *Re-review requested* (the author asked again after your review), *Author replied
    to you* (only replies since your latest review count; older ones you've already answered with that review), *Waiting on author* or *You approved*.
  - **Your comments:** how many of the conversations you started the author has resolved, has replied to, or changed
    the code under without replying (*code changed*, often a fix nobody marked resolved). It also counts how many have
    no reply yet.
  - **New commits since your review**, when the author has pushed after you reviewed.

  Quick filters: **Needs you** (review requested, or the author replied to you; the tab count), **Waiting on author**,
  **You approved**, **All**.
- **My PRs**: PRs you opened.
- **Activity**: a log of every update.

- **Search** title, repo, author or `#number`. Press `/` to jump to the search box.
- **Repositories / Authors** in the sidebar: tick one or more. Counts update as you filter, and the shading shows each one's share.
- **Date**: *Updated* or *Opened*, in the last 24 hours / 7 days / 30 days, more than 7 days ago, or between two dates.
- **Status** (My PRs): needs me, awaiting review, ready to merge, needs fixing, draft.
- **Hide bots** (Others' PRs) hides Dependabot and other bot PRs.
- **Sort**: recently updated, waiting longest, newest, smallest first, repository.

Each active filter shows as a removable chip above the list. Filters and the selected tab are remembered per tab in this browser.
These filters only change what you see. To stop alerts from a repo, use *Settings → Repositories to watch*.

## Review with Claude

Each row in *Others' PRs* has a line of Claude actions:

| Row shows | What it does |
| --- | --- |
| **Review with Claude** | Starts a new session that runs your review skill. Posts the "started reviewing" comment first. |
| **Re-review** | Resumes the PR's earlier session and runs the skill again. |
| **Open review** | Resumes the earlier session without running anything, to read or continue the conversation. |
| **New review** | Starts over in a new session and runs the skill. |
| **Show Claude** | Shown while the PR's tab is running; brings it forward. |

**Review with Claude** starts an interactive Claude session
that runs your review skill (Claude Code's built-in `/code-review` by default) on the PR right away, in a terminal panel docked at the bottom of the dashboard.
You answer the skill's prompts (approve or skip each finding) right there.

- **The panel works like VS Code's terminal panel.** A **TERMINAL** header has buttons on the right to add a terminal
  (＋), kill the selected one, maximize (˄) and hide (✕). Once more than one is open, a list on the right switches between
  Claude sessions and terminals. Drag the panel's top edge to resize it, or double-click the edge to maximize it.
- **⌃`** (Ctrl+backtick) shows or hides the panel. With nothing open yet, it opens a terminal in your projects folder,
  as does **⌃⇧`** or the header's **Terminal** button. Hidden, the panel keeps its header bar; click it to bring the panel back.
- Each review gets its own entry; clicking the button again for the same PR brings it forward.
- **Show Claude:** while a PR's session is running, its row's button reads **Show Claude** and jumps to that tab.
- **Stopping a review or terminal:** killing a running one asks first, inside the panel.
- **Keys work like VS Code's terminal:**
  - **Shift+Enter** and **⌥Enter** start a new line in Claude's prompt.
  - **Shift+Tab** cycles permission modes.
  - **⌘←**, **⌘→** and **⌘⌫** go to the line start, go to the line end, and delete the line.
  - **⌥←** and **⌥→** move by word.
- Closing the dashboard while reviews run only hides it, so nothing is lost. Quitting PR Buddy ends them.
- When Claude finishes, the tab keeps a shell open in the same folder (e.g. for `claude -c`). Typing `exit` there (or in
  any terminal) closes the tab, as in VS Code.
- **Resizing:** drag the panel's top edge for its height, and the list's left edge for its width (double-click either
  to reset). Long names in the list shorten from the left, so the PR number stays visible.
- **Re-review in the same session.** Each review starts with its own Claude session ID, which PR Buddy remembers per PR.
  Once a PR has one, **Re-review** resumes that session (`claude --resume <id>`), in
  the same folder, then runs the skill again, so Claude still has the earlier findings and discussion. **New review**
  starts over. Sessions you've deleted in Claude are forgotten automatically.

Reviews run in auto mode by default, always from inside your local clone so Claude sees the repo's code and `CLAUDE.md`.
PR Buddy looks for any folder directly under `~/Projects` whose `origin` is the PR's repository (so renamed folders
count). If there's none, the review tab first runs `gh repo clone` into `~/Projects/<repo>` (or `~/Projects/<owner>-<repo>`
if that name is taken), then starts Claude there. In a plain browser tab the button copies the command instead.

The **Claude** button in the header opens the Claude review settings. They are per person, so each teammate can use
their own skill:

- **Review command:** skill, model, permission mode, effort and extra arguments, with a preview of the exact command.
  The PR is someone else's code, so Claude must not be allowed to run more without asking. `bypassPermissions` isn't
  offered, and extra arguments are limited to `--add-dir`, `--fallback-model`, `--agent`, `--verbose` and `--debug`.
- **Where it runs:** projects folder (not a hidden folder or `~/Library`), panel or terminal app.
- **Reviewing with your team:** see below.

### Reviewing with your team

So two people don't review the same PR at once, starting a review first posts a comment on the PR:
*"👀 **you** started reviewing this PR with Claude."* It carries a hidden `pr-buddy:review-started` tag.

- **Your teammates see it.** Their PR Buddy shows *👀 you reviewing* on that PR, and its button changes to
  **Review anyway**, which asks before going ahead.
- **It expires.** A comment only counts for the skip time, 30 minutes by default, and ends early once that person
  submits their review.
- **It's checked fresh.** PR Buddy asks GitHub again right before posting, so two people clicking at the same moment
  still see each other.
- **Re-reviews don't repeat it.** No second comment is posted while your own is still recent.
- **You can turn it off.** Untick *Post a "started reviewing" comment*. Teammates' comments are still respected.
- **Token scope.** Posting needs a token that can comment on PRs: classic `repo` scope, or fine-grained
  *Pull requests: read & write*.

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
| Desktop notifications / sound | on, Tink | Pick any macOS system sound (Basso, Glass, Submarine…) or PR Buddy's chirp, and use **▶ Preview** to hear it. Alert settings apply to the desk bot immediately. |
| Quiet hours | off | Uses your Mac's local time; the bot still updates, it just stays silent |
| Notify me when… | all except "cleared" and "checks passed" | One toggle per event type |
| Claude reviews (**Claude** button) | `code-review`, `~/Projects`, panel, auto mode, announce on, 30 min | See [Review with Claude](#review-with-claude) |
| GitHub GraphQL endpoint | `https://api.github.com/graphql` | GitHub Enterprise: `https://HOST/api/graphql` |

Port: set `PR_BUDDY_PORT` in `.env` (default `8787`). The server listens on `127.0.0.1` only.

## Corporate proxies (Zscaler etc.)

If HTTPS is intercepted, the container must trust your company's root certificate. `start.sh` exports *Zscaler Root CA*
from the system keychain into `certs/` automatically. For another proxy, put its root certificate in `certs/` as a `.crt`
file. `certs/*.crt` is git-ignored.

## How it works

```
 ┌─────────── Docker (pr-buddy) ───────────┐          ┌──────────── your Mac ─────────────┐
 │ poller ── GraphQL ──► GitHub            │          │ desk bot (desk/, Electron)        │
 │   │  search IDs, then fetch details     │   SSE    │   badges, bubble, notifications   │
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
- `desk/`: the desk bot (`main.js` bot and dashboard windows, `preload.js` bridge, `install.sh`)

## Security

PR Buddy holds a GitHub token, so it's locked down:

- **Local only.** The server listens on `127.0.0.1` and rejects requests whose `Host` isn't `localhost`/`127.0.0.1`
  (blocks DNS-rebinding sites). Changes (POST/PUT) from other websites' origins are refused.
- **Token stays with GitHub.** The GraphQL endpoint must be `https://`. Settings are type-checked and bad input is
  rejected with a message instead of being saved.
- **Browser hardening.** A Content-Security-Policy allows scripts only from PR Buddy itself. Every value from GitHub is
  escaped, and only `http(s)` links are rendered.
- **Desk app.** Its windows are sandboxed and can't navigate away from PR Buddy. Only `http(s)` links are handed to the
  OS. Messages are accepted only from the bot's own page. Browser permissions other than notifications are denied.
  *Review with Claude* accepts only a plain `https://HOST/owner/repo/pull/N` link and settings limited to plain names,
  paths and flags. Claude's arguments are passed to the shell as separate arguments, never pasted into a command line.
  The review panel is a local page with its own sandbox and CSP that can only talk to its own terminals.
- **Container.** It runs as a non-root user on a read-only filesystem, with all Linux capabilities dropped and
  `no-new-privileges`.
- **Dependencies.** Versions are pinned. `pip-audit` and `npm audit` were clean at the time of writing.

Not covered: the token is passed to the container as an environment variable, so anyone who can run `docker inspect`
on this Mac can read it. Treat Docker access as access to the token.

## Development

```bash
docker build --target test -t pr-buddy-test . && docker run --rm pr-buddy-test   # server tests
(cd desk && npm test)                                                            # desk app URL-safety tests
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
