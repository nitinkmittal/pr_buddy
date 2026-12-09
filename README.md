# PR Buddy

A VS Code extension that tells you when a GitHub PR needs you: someone asked for your review, replied to your comment,
approved or blocked your PR, or broke its CI. It can also start a Claude Code review of a PR in a VS Code terminal.

It signs in with VS Code's GitHub account. No server, no token to paste.

## Install

```bash
npm run package
code --install-extension dist/pr-buddy.vsix
```

If `code` isn't found, run **Shell Command: Install 'code' command in PATH** from VS Code's Command Palette, or use
**Extensions: Install from VSIX…** instead. Then click **Sign in to PR Buddy** in the status bar.

## Use

- The status bar shows two counts: PRs waiting for your review, and your own PRs that need something from you.
  Click it to open the dashboard.
- The PR Buddy icon in the activity bar opens a short list of both.
- The dashboard lists every PR, with search and filters by repo, author, date and status.
- New activity shows up as a VS Code notification, with an optional macOS sound.

With several VS Code windows open, only one of them polls GitHub, and alerts go to the window you used last.

## Claude reviews

Click **Review with Claude** on a PR. PR Buddy opens a terminal in your clone of that repo (cloning it into
`~/Projects` if needed) and runs `claude "/<your skill> <PR url>"`. The session is remembered, so **Re-review** later
resumes the same conversation.

By default it also posts a short "started reviewing" comment on the PR, so teammates who use PR Buddy can see you're on
it. You can turn that off in the Claude settings, where you also pick the skill, model and permission mode.

PR Buddy doesn't sign in to Claude. The terminal runs your normal login shell, so `claude` uses whatever you already
use: your Claude account (run `claude`, then `/login`, once) or an `ANTHROPIC_API_KEY` set in your shell profile. If
you aren't signed in, Claude asks in the terminal. PR Buddy never sees or stores the credential.

Two GitHub accounts may be involved. PR Buddy reads PRs and posts its "started reviewing" comment with VS Code's
GitHub sign-in. The review itself runs `gh` and `git` as your command-line login, so any comments Claude posts come
from the account `gh` has active.

## Settings

Open **Settings** in the dashboard. The useful ones: how often to check (default 60 seconds), which repos to watch,
which events to be notified about, quiet hours, and a GitHub Enterprise endpoint.

## Development

```bash
npm test
npm run package
```

Press F5 in VS Code to run the extension from source. There are no npm dependencies.

Each `npm run package` build gets its own version (the patch number is the build time). After you install a new build,
every open VS Code window shows "PR Buddy was updated"; **Show me** opens VS Code's **Restart Extensions**, which
switches that window to the new build without closing editors or Claude terminals.

## License

[MIT](LICENSE) © nitinkmittal <nitinmittal243@gmail.com>
