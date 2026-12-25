# Roundhouse

One window for many projects. (A roundhouse is the railway shed where each
engine has its own bay around one turntable: here, each project has its own
full workspace, and the list on the left turns you to whichever one you want.)

![The app with invented projects](docs/app-demo.png)

*Demo picture with invented projects, numbers and code. The project list is the
app's real sidebar; the editor side is a drawn stand-in for the VS Code view.
Regenerate it with `node app/node_modules/electron/cli.js docs/demo/render.js`.*

<a href="https://buymeacoffee.com/anaterth"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy me a coffee" height="50"></a>

A project list on the left; on the right, a full
VS Code view for the selected project. Every project has its own Explorer, tabs,
terminals and **its own Claude Code session**, started in that project's base
folder so it uses only that project's `CLAUDE.md`, settings and memory.

Projects you are not looking at keep running. Click a project to switch, or
press **Alt+`** for the next project and **Alt+Shift+`** for the previous one.

Each sidebar entry shows what its Claude is doing:

```
my-app          RC   main* ↑2      name, Remote Control on, git branch
Fix the login page                 the session's name, if it has one
🟠 Has a question       2m         state, and for how long
Opus 5.6 max · ctx 84% · $1.20     model and effort level, context left, session cost
```

- `*` after the branch means uncommitted changes; `↑2` / `↓3` are commits ahead of / behind the remote.
- If the project folder is not a git repo but contains repos, each one gets its own line.
- States: Starting, Waiting at a startup prompt, Working, Compacting, Has a question, Needs permission, Background work running, Done, Idle, Interrupted, Stopped by an error, Not running.
  "Waiting at a startup prompt" means Claude was started but is waiting on you before its session
  begins, for example to trust the folder or approve a new MCP server.
- "Background work running" means the reply is finished but shells or agents Claude started are still going,
  e.g. `🟣 1 shell, 2 agents running`.
- An error says what kind, e.g. `❌ Stopped: usage limit`.
- `Done · 1 wake-up set` means Claude has scheduled itself to continue later.
- Under the list, **Claude usage** shows how much of your plan's 5-hour and weekly limits is left and when each resets.
- The project list takes its colours from the colour theme chosen in the app's VS Code
  (Ctrl+K Ctrl+T in any project view) and follows it when you change theme.

**Platform:** Windows only for now (it uses `taskkill`, PowerShell and `%LOCALAPPDATA%`).

## Requirements

On your PATH: VS Code (`code`), Claude Code (`claude`), Node.js (`node`) and, for
the branch display, `git`.

## Run it

```powershell
git clone https://github.com/anaterth/roundhouse.git
cd roundhouse\app
npm install      # first time only
npm start
```

For a desktop shortcut that starts it without a terminal window:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
```

The first launch downloads the VS Code server (about a minute). The first time
you open each project, VS Code asks "Do you trust the authors of the files in
this folder?"; click **Trust Folder & Continue** once and Claude starts.

## Projects

- **Add:** click **+ Add project** and pick the project's base folder. It opens
  as a new project view and Claude starts in it.
- **Reorder:** drag a project up or down. The order is only for your convenience
  (it is also the order Alt+` steps through) and is remembered.
- **Remove:** hover a project and click **×**. This stops its Claude and closes
  its view. The project's folder and files are never touched.
- **Always active, or only when needed:** hover a project and click **⚙**. With
  **Always active** ticked (the default) it opens with the app and keeps running.
  Without it, it opens when you click it and is stopped after the time you choose
  (minutes, hours or days) without use, which gives its memory back: about 1 GB
  per project. It counts as in use while it is on screen, while Claude is working,
  asking you something or due to wake itself up, and while a program such as a dev
  server runs in one of its terminals. Remote Control only works while it is running.
- **Stop one now:** hover a project and click **■**. You are asked first if
  something is still running in it. Click the project to start it again.
- **Resume:** each project's previous conversation is resumed on launch: the one the app
  last saw, or else the most recent conversation in that folder (so a project you
  just added picks up where you left off). Use `/clear` in Claude for a fresh start.
- **Starting Claude yourself:** any `claude` you type in a project's terminal
  (for example `claude --resume <id>`) also shows in the sidebar.
- **Close:** closing the window stops the server and every Claude. If a Claude
  is still working you are asked first.

Don't add both a folder and one of its subfolders: each would get its own
Claude working on the same files. The app warns you if you try.

## Your data and settings

Everything personal lives in the app's data folder,
`%LOCALAPPDATA%\vscode-project-shell`, never in this repo:

| File | What it is |
|---|---|
| `project-list.json` | Your projects: `[{ "name": "...", "path": "...", "remoteControl": false, "alwaysActive": true, "stopAfter": { "amount": 2, "unit": "hours" } }]`. Set `remoteControl` to `true` to start that project with Remote Control on. Edit only while the app is closed. |
| `settings.json` | Optional. Overrides for the defaults in `app/config.js` (sidebar width, switch key, command names, polling intervals), e.g. `{ "sidebarWidth": 320 }`. |
| `sessions.json` | Each project's last conversation, for resume. |
| everything else | The downloaded VS Code server, its settings and extensions, logs, the connection secret. |

Your own Claude Code settings and status line are read but never changed: the
app's hooks and status line are added with `claude --settings`, only for Claudes
the app starts.

**Extensions:** the app's VS Code starts without your usual extensions. Install
the ones you want once and they apply to every project view (`<version>` is the
one folder name you'll find in `serve-web`):

```powershell
& "$env:LOCALAPPDATA\vscode-project-shell\cli-data\serve-web\<version>\bin\code-server.cmd" `
  --server-data-dir "$env:LOCALAPPDATA\vscode-project-shell\server-data" --install-extension <publisher.name>
```

One exception: don't install the Claude Code extension. Roundhouse already runs
a Claude per project, and the extension would start a second one the sidebar
can't see.

## How it works

| Piece | File | Job |
|---|---|---|
| Window and project switching | `app/main.js` | Hosts the sidebar and one locked-down VS Code view per project |
| Local VS Code server | `app/server.js` | Starts VS Code's web server securely; stops it on exit (`app/main.js` restarts it if it stops answering) |
| Sidebar | `app/sidebar.*` | Project list with live status; reports clicks |
| Stopping one project | `app/project-processes.js` | Finds and ends the terminals, Claude and extension process of a single project |
| Status tracking | `app/status.js` | Turns Claude's reports, the transcript and git into each entry |
| Claude reporting | `app/hooks/report.js`, `app/claude-settings.js` | Hooks and status line that app-started Claudes use to report in |
| Claude launcher | `app/shim.js` | Puts a `claude` launcher first on the PATH of project terminals, so any Claude started there reports in |
| Claude starter | `extension/claude-autostart` | Starts exactly one Claude per project, in its base folder |
| Defaults | `app/config.js`, `app/paths.js` | Every adjustable value and location |

## Security

The local server can open terminals, so it is locked to this app:

- reachable from this machine only (`127.0.0.1`);
- a new random secret on every launch, required for every request;
- the secret is passed in a file, never on a command line;
- project views can't navigate away from the server; outside links open in your browser;
- the server is stopped when the app closes, and a leftover one is stopped at next start.

## Tests (for contributors)

You only need these if you change the code: each script checks that one part of
the app still works and prints PASS or FAIL per check. They run against real
programs and real files (a few start a real Claude, so they use a little of your
Claude plan), and are safe to run while the app is open:

```powershell
node scripts/verify-security.js                 # attacks a real server: 11 checks
node scripts/verify-status.js <test-folder>     # real Claude run: hook events -> states
node scripts/verify-resume.js <test-folder>     # real Claude runs: a resumed session recalls a word
node scripts/verify-manual-claude.js            # a hand-typed `claude` in a project still reports
node scripts/verify-session-events.js           # permission, error, interrupt, compacting, background list, session name
node scripts/verify-remote-control.js           # RC badge on/off, including a resumed conversation; effort level
node scripts/verify-startup-prompt.js           # Starting / Waiting at a startup prompt states
node scripts/verify-replay.js                   # replays recordings of sessions where bugs were seen
node scripts/verify-usage.js                    # the Claude usage block picks the right limits
node scripts/verify-cwd-change.js               # real Claude run: a Claude that changes folder keeps reporting
node scripts/verify-background-tasks.js         # background shells and agents are counted, then cleared
node scripts/verify-autostart-record.js         # a stale "Claude is running" record does not block a start
node scripts/verify-parallel-views.js           # five views opened together all load
node scripts/verify-server-restart.js           # the app survives its server dying (e.g. a VS Code update)
node scripts/verify-crash-reload.js             # a crashed project page reloads and finds its Claude again
node scripts/verify-always-active.js            # a project opens on click, stops when unused or told to, and resumes
powershell -File scripts/measure-memory.ps1     # memory: your VS Code windows vs. the app
```

`docs/DESIGN.md` has the design and what is verified; `docs/FINDINGS.md` has
what testing turned up.

## Licence

[MIT](LICENSE). The licence covers this repository only. Roundhouse does not include
VS Code or Claude Code: it runs the copies you have installed, each under its own
terms. The VS Code server that your own VS Code downloads is used under
Microsoft's [VS Code Server licence](https://code.visualstudio.com/license/server):
it is for use with VS Code, by one person, and may not be hosted or offered to
others as a service.
