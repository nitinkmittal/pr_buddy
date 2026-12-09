# 🤖 PR Buddy for VS Code

A VS Code extension that keeps you posted on:

- **PRs waiting for your review**: new requests, re-requests, replies to your comments, and new commits on PRs you've reviewed.
- **PRs you opened**: approvals, change requests, comments, CI pass/fail, merge conflicts, merged or closed.

Nothing to run besides VS Code: no Docker, no server, no token to paste. PR Buddy uses VS Code's own GitHub sign-in.

## Install

```bash
npm run package                       # builds dist/pr-buddy.vsix
code --install-extension dist/pr-buddy.vsix
```

No `code` command? In VS Code run **Extensions: Install from VSIX…** and pick `dist/pr-buddy.vsix`.

Then click **Sign in to PR Buddy** in the status bar, or the button in PR Buddy's side bar. VS Code asks once to let
PR Buddy use your GitHub account (scopes `repo` and `read:org`). If your org uses SAML SSO, authorise the sign-in for it
when GitHub asks.

## Where you see it

- **Status bar** (bottom left): `⎇ 3 · 1` means 3 PRs need your review and 1 of yours needs you. It turns amber while
  something needs you. Click it to open the dashboard.
- **PR Buddy in the activity bar** (the bot icon): the bot, its speech bubble, both counts and short lists of what needs
  you. The icon shows the count as a badge. The view's title bar has **Check now** and **Open dashboard**.
- **Dashboard** (an editor tab): every PR with filters. Open it from the status bar, the side bar, or
  **PR Buddy: Open Dashboard** in the Command Palette.
- **Notifications**: each update pops up in VS Code with **Open PR** and **Dashboard** buttons, plus a macOS sound.

With several VS Code windows open, one window checks GitHub for all of them, and alerts appear only in the window you
used last. Close that window and another takes over within a minute. Alerts only arrive while VS Code is running.

PR pages open in your browser. GitHub doesn't allow itself to be shown inside VS Code.

## What the bot is telling you

| Mood | Meaning |
| --- | --- |
| 🙂 calm, green antenna | Nothing needs you |
| 👀 bobbing, amber antenna, red badge | PRs are waiting for your review (badge = count) |
| 😟 worried brows, red antenna | One of your PRs has failing checks, requested changes or conflicts |
| 😄 hopping, rosy cheeks | Something good just happened (approved / merged / checks passed) |
| 😵 X eyes | Not signed in, or GitHub can't be reached |
| 😴 sleepy | Quiet hours |

The speech bubble cycles through new updates (each links to its PR), then returns to a summary.

## Reading a row

| Column | Shows |
| --- | --- |
| **Reviews** | The verdict (*Approved*, *Changes requested*, *3 unresolved*, *Awaiting review*, *Commented*, *No reviewers*), an avatar per reviewer, who reviewed what, unresolved conversations per reviewer, and who it's still waiting on. |
| **Checks** | CI result with counts: *6 passed*, *2 failing*, *3 running*, or *No checks*. |
| **State** | *Draft*, *Conflicts*, *Ready to merge* or *Open*, with its age once it's over two days old. |
| **Size** | Lines added and removed. Hover for the number of files. |

## Finding PRs

- **Others' PRs**: open PRs you're asked to review or have already reviewed. Each row's **you** line shows where you stand:
  *Review requested*, *Re-review requested*, *Author replied to you* (only replies since your latest review count),
  *Waiting on author* or *You approved*, plus what happened to the conversations you started and whether there are
  new commits since your review. Quick filters: **Needs you**, **Waiting on author**, **You approved**, **All**.
- **My PRs**: PRs you opened.
- **Activity**: a log of every update.

Search (press `/`), tick repositories and authors in the sidebar, filter by date, status, or hide bots, and sort.
Repository, author, bot and date filters also apply to the counts in the status bar and side bar, so every number agrees.
To stop alerts from a repo altogether, use *Settings → Repositories to watch*.

## Review with Claude

Each row in *Others' PRs* has a line of Claude actions:

| Row shows | What it does |
| --- | --- |
| **Review with Claude** | Starts a new Claude session that runs your review skill. Posts the "started reviewing" comment first. |
| **Re-review** | Resumes the PR's earlier session and runs the skill again. |
| **Open review** | Resumes the earlier session without running anything. |
| **New review** | Starts over in a new session and runs the skill. |
| **Show Claude** | Shown while the PR's terminal is open; brings it forward. |

Reviews run in a normal **VS Code terminal** (with the Claude icon, named `Claude: repo#123`), so everything you know
from VS Code's terminal works: split, kill, maximise, ⌃` to toggle. When Claude finishes, the terminal keeps a shell open
in the same folder; `exit` closes it. Choose *Terminal panel* or *Editor tab* under **Claude → Open reviews in**.

**Which folder:** a folder open in this VS Code window whose `origin` is the PR's repository, else any clone directly
under your projects folder (`~/Projects` by default). With no clone, the terminal first runs `gh repo clone` into
`~/Projects/<repo>`, then starts Claude there.

**Re-review in the same session.** Each review gets its own Claude session ID, remembered per PR, so **Re-review** runs
`claude --resume <id>` in the same folder and Claude still has its earlier findings. Sessions you delete in Claude are
forgotten automatically.

The **Claude** button in the dashboard header sets the skill, model, permission mode, effort and extra arguments (with a
preview of the exact command). The PR is someone else's code, so `bypassPermissions` isn't offered, and extra arguments
are limited to `--add-dir`, `--fallback-model`, `--agent`, `--verbose` and `--debug`.

### Reviewing with your team

Starting a review first posts *"👀 **you** started reviewing this PR with Claude"* on the PR, with a hidden
`pr-buddy:review-started` tag.

- Teammates' PR Buddy shows *👀 you reviewing* and its button changes to **Review anyway**, which asks first.
- The comment counts for 30 minutes (configurable), and ends early once that person submits their review.
- PR Buddy checks GitHub again right before posting, so two people clicking at once still see each other.
- You can turn posting off; teammates' comments are still respected.

## Themes

**◐ Theme** offers *Match VS Code* (the default: PR Buddy uses your editor theme's colours) or one of six palettes:
dark *Night shift*, *Deep sea*, *Ember*; light *Daylight*, *Meadow*, *Lilac*.

## Settings

**⚙ Settings** in the dashboard. Saved in VS Code's storage for this extension, shared by all your windows.

| Setting | Default | Notes |
| --- | --- | --- |
| Check every | 60 s | Minimum 20 s. Each check costs ~3 of GitHub's 5,000 points an hour. |
| Include team review requests | on | Off = only requests sent to you personally |
| Include drafts in review queue | off | |
| Only include / Exclude repos | empty | Glob patterns, one per line: `my-org/*`, `owner/repo` |
| VS Code notifications / sound | on, Tink | Any macOS system sound; **▶ Preview** to hear it |
| Quiet hours | off | Local time; the counts still update, alerts stay silent |
| Notify me when… | all except "cleared" and "checks passed" | One toggle per event type |
| GitHub GraphQL endpoint | `https://api.github.com/graphql` | Enterprise: `https://HOST/api/graphql`, and set VS Code's `github-enterprise.uri` to the same host |

## Security

- **Sign-in.** The GitHub token stays in VS Code's sign-in store (macOS Keychain). PR Buddy never writes it to disk,
  and only sends it to the `https://` GraphQL endpoint in Settings.
- **Webviews.** The dashboard and side bar run with a strict Content-Security-Policy (only PR Buddy's own scripts, no
  eval). Every value from GitHub is escaped, and only `http(s)` links are opened, in your browser.
- **Claude.** *Review with Claude* accepts only a plain `https://HOST/owner/repo/pull/N` link from your GitHub host, and
  settings limited to plain names, paths and flags. Claude's arguments are passed to the shell as separate arguments,
  never pasted into a command line.
- **Comments.** PR Buddy only ever posts the "started reviewing" comment, and only on PRs on your dashboard.
- **No dependencies.** The extension uses only VS Code's and Node's built-in APIs.

## Development

```bash
npm test          # unit tests (node --test)
npm run package   # build dist/pr-buddy.vsix
```

To try changes, open this folder in VS Code and press F5 (Extension Development Host).

| Folder | What's there |
| --- | --- |
| `src/extension.js` | Activation: sign-in, status bar, notifications, which window checks GitHub |
| `src/poller.js`, `src/github.js`, `src/tracker.js` | Checking GitHub and deciding what's an update |
| `src/claude-terminals.js`, `src/review.js` | Claude reviews in VS Code terminals |
| `src/views.js`, `media/` | The dashboard and side bar pages |
| `media/logic.js` | Which PRs need you; shared by the pages and the status bar |

## License

[MIT](LICENSE) © nitinkmittal <nitinmittal243@gmail.com>
