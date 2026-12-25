# Findings from testing (2026-12-04)

Everything here was observed on this machine: Windows 11, VS Code 1.145.2,
Claude Code 2.1.336, Electron 45.6.1. The throwaway scripts and screenshots from that testing are not part of the shared project.

## What works

| Check | Result |
|---|---|
| Several projects, each a full VS Code view, in one window | Works |
| Click a project in the sidebar to switch | Works |
| Claude auto-starts in the project's base folder, no file added to the project | Works (after VS Code's one-time trust prompt) |
| Each Claude loads only its own project's `CLAUDE.md` | Works |
| Each project has its own VS Code extension process | Works |
| Hidden projects keep running | Works |
| Ctrl+W, Ctrl+` reach VS Code instead of the app window | Works |
| `claude --settings` adds app hooks and status line without touching global settings | Works |
| Model available to the app | Yes, in status line data and session-start hook |
| Remote Control on/off detectable, including mid-session | Yes, via Claude Code's list of running sessions (see 21) |
| Server refuses requests without the launch secret; unreachable from the network | Proven by `scripts/verify-security.js` (11 checks) |
| Closing the app leaves no server or Claude running | Works |

## Memory (5 projects)

Measured with `scripts/measure-memory.ps1`. "Editor side" is everything except
Claude itself.

| | Editor side | Claude sessions | Total |
|---|---|---|---|
| Your 5 VS Code windows | 6.0 GB (about 1.2 GB each) | 4 sessions, 2.6 GB | 8.6 GB |
| The app, 5 projects | 3.7 GB (about 0.7 GB each) | 5 sessions, 2.0 GB | 5.6 GB |
| The app, 1 project | 1.0 GB | not started | |

Of the app's 3.7 GB, the window (Electron) is 1.7 GB and the VS Code server 1.5 GB.

**Not a like-for-like comparison.** The app's test projects are nearly empty
folders with no extensions, and its Claude sessions were fresh. Your windows
hold real projects, your extensions and long-running sessions. Expect the
app's per-project cost to rise toward your current per-window cost once real
projects and extensions are loaded. The fair reading: the app is in the same
range as separate windows, not clearly cheaper.

**Re-measured with 10 real projects (2026-12-24): 12.3 GB**, of which Claude 2.1 GB.

| Part | Memory |
|---|---|
| Project pages | 2.4 GB, about 240 MB each |
| Claude | 2.1 GB, about 190 MB each plus their tools |
| Pylance (Python extension, if installed) | 1.7 GB, about 430 MB in each of 4 projects |
| PowerShell | 1.6 GB: 24 terminals, only 10 with a Claude (see problem 23) |
| VS Code extension processes | 1.4 GB, one per project |
| Graphics | 1.2 GB, shared |
| File watchers, terminal host, other | 1.9 GB |

So the way to use less is to have fewer projects open: see "Always active" in the
README. Turning off the terminal's graphics acceleration made no clear difference.
VS Code ends the terminals of a closed page after 3 hours, so a project's page can't
be closed for long while its Claude keeps running.

## Problems found, and their status

| # | Problem | Status |
|---|---|---|
| 1 | Fixed server secret in the prototype | **Fixed**: random secret per launch, passed in a file, loopback only, verified |
| 2 | A second Claude started when a view reloaded (terminal list is empty until VS Code restores it; a fixed wait failed 1 time in 2) | **Fixed**: per-project record of the terminal's process id |
| 3 | VS Code's built-in Copilot Chat took keyboard focus and swallowed typing meant for Claude | **Fixed**: `chat.disableAIFeatures` in the server's settings |
| 4 | `CLAUDE_CODE_*` variables inherited from a parent Claude session made project Claudes run as "child sessions" (transcript saving off) | **Fixed**: the server is started with those variables removed |
| 5 | Extension folder ignored: VS Code loads only extensions listed in its `extensions.json` registry | **Fixed**: the app registers its extension (internal format, may change) |
| 6 | Folder trust, layout and settings forgotten on every launch: VS Code web stores them per address, and the port changed each launch | **Fixed**: port chosen once, then reused |
| 7 | A failed server start left the server running | **Fixed**: cleanup on failure, and at next start |
| 11 | Projects never clicked did not start Claude: Chromium throttles hidden pages, so VS Code never finished starting in them | **Fixed** in two steps. Background throttling off was not enough (1 of 5 still never started: VS Code creates a terminal only after its page has been drawn). Now each view stays drawn underneath the active one until its Claude first reports in; all 5 start about 20 s after launch. Idle cost with 5 projects: about 12% of one core |
| 12 | A question dialog showed as "Needs permission": about 6 s after showing a question, Claude Code also sends a `permission_prompt` notification for it | **Fixed**: a permission notice no longer replaces "Has a question". Regression test replays the real recording |
| 13 | Extensions kept trying to send telemetry to Microsoft (blocked on this network), filling the logs with errors | Setting `telemetry.telemetryLevel: off` added to the app's VS Code settings; effect not yet confirmed |
| 14 | A resumed conversation showed the RC badge: the tracker read Remote Control entries written before the resume | **Fixed**: the reporter records the transcript's size at session start; only later entries count. `scripts/verify-remote-control.js` |
| 15 | The app removed every `CLAUDE*` environment variable, which would also drop `CLAUDE_CONFIG_DIR` for anyone who uses it | **Fixed**: only Claude Code's per-session markers are removed |
| 16 | A Claude started by hand in a project terminal (e.g. `claude --resume <id>`) was invisible to the app, which showed "Not running" with stale model and cost | **Fixed**: a `claude` launcher is first on the PATH of every project terminal and adds the app's hooks; the reporter works out the project from the folder Claude runs in. `scripts/verify-manual-claude.js` |
| 17 | A Claude waiting at a prompt that comes before its session (seen: "New MCP server found in this project") showed as "Not running" | **Fixed**: the extension notes each launch; the sidebar shows "Starting", then "Waiting at a startup prompt" if no session begins within 30 s. `scripts/verify-startup-prompt.js` |
| 18 | Every project view froze when VS Code updated itself while the app was open (2026-12-11, 2026-12-21). The updater force-ends every Code.exe after 30 s; `code serve-web` runs the server program (`code-tunnel.exe`) under a Code.exe that pipes its output, so the server's front end died too. Its helpers and the Claudes kept running, unreachable. On 12-21 the helpers had inherited the listening socket, so the port accepted connections and never answered | **Fixed**: the server program is started directly (no Code.exe), and the app checks every 10 s that the server answers; after 2 misses it restarts it (asking first if a Claude is working). `scripts/verify-server-restart.js` |
| 19 | One project showed a white screen while the others worked (2026-12-23): Windows ran out of virtual memory and that page's process died. Its Claude kept running, but Electron leaves a crashed page blank | **Fixed**: a crashed page is reloaded after 3 s and reconnects to the same Claude. After more than 3 crashes in 10 minutes it shows a message with a Reload link instead. Repeated crashes can leave a spare empty terminal tab, which is safe to close. `scripts/verify-crash-reload.js` |
| 20 | `verify-server-restart.js` was not isolated: Electron ignores the `APPDATA` variable, so the test app used the real app's browser profile, and quit if the real app was open | **Fixed**: test apps get their own profile with `--user-data-dir` |
| 21 | The RC badge was missing on resumed sessions: Remote Control reconnects by itself on resume without writing the "is active" line the app waited for, and every session start (also after compacting) cleared the badge | **Fixed**: read from Claude Code's running-session files, which follow every on/off, checked against the documented `CLAUDE_CODE_BRIDGE_SESSION_ID`. `scripts/verify-remote-control.js` |
| 22 | Compacting a conversation in the middle of a reply showed the project as Idle, because Claude Code reports a session start afterwards | **Fixed**: that session start is ignored and the project shows Compacting. Cancelling with Esc sends no event, so the running-session file's `status` is used for that. `scripts/verify-session-events.js` |
| 23 | VS Code opened a blank PowerShell next to Claude's in most projects, about 80 MB each (2026-12-24: 24 terminals for 10 projects). It does so whenever the terminal panel is shown while there are no terminals yet: when a project is opened again with its panel showing, and on a first visit while it asks about trust | **Fixed**: the panel starts hidden if there are no terminals (`terminal.integrated.hideOnStartup`), and our extension shows it only once Claude's terminal exists. `scripts/verify-always-active.js` |
| 8 | Server keeps closed sessions' terminals alive for 3 hours | Covered for now by stopping the server on app close; needs handling when "remove project" is built |
| 9 | Two memory folders for one place (`...-Code` and `...-code`) from starting Claude with different capitalisation | Open: the project list must store one spelling. (Drive-letter case is not a problem; Claude Code normalises it.) |
| 10 | VS Code asks "Do you trust this folder?" before it will open a terminal, so Claude waits for one click per project (remembered afterwards) | Open decision: keep the prompt (safer) or pre-trust folders you add |

## Shortcut for switching projects

Windows+Tab (Task View) and Cmd+Tab on a Mac belong to the operating system; no app receives them.
The app uses Alt+` (next) and Alt+Shift+` (previous), which VS Code leaves free.

## Not a problem (test artefact)

Claude Code does not load a project `CLAUDE.md` from a folder inside the Temp
scratchpad used for the first tests. Normal folders load fine.

## Overlapping projects

Only happens if you list both a folder and one of its subfolders as separate
projects, for example `suite` and `suite\app`. Then two Claudes
work on the same files without knowing about each other, and the subfolder's
Claude also loads the parent's `CLAUDE.md` (Claude Code reads `CLAUDE.md`
files from the start folder upward). Listing the parent folder once
avoids it. The app should warn when an added folder sits inside another project.

## Still to evaluate

Ordered by how much each could change the design.

1. **Your real VS Code setup in the embedded version**: theme, settings and keybindings are untested.
   Extensions (installed once, shared by all project views, with
   `code-server.cmd --server-data-dir <runtime>\server-data --install-extension <id>`):
   - Python, Pylance, Python Environments: load cleanly. Python Debugger: installed. None tried on real Python code yet.
   - Claude Code (the VS Code extension): **removed on purpose.** It starts its own second Claude
     for its side panel, outside the app's tracking, which breaks one-Claude-per-project.
   - Remote - SSH, WSL, Remote Explorer: need the desktop app; cannot work here.
   - A view picks up newly installed extensions after "Developer: Reload Window"; its Claude survives the reload.
2. **Licence**: the VS Code Server licence terms versus embedding it in a personal app.
   Reviewed 2026-12-07 (https://code.visualstudio.com/license/server). The terms allow any
   number of copies "with Microsoft Visual Studio Code", and Microsoft's docs say an instance is
   for a single user and may not be hosted as a service. The app fits that: each person's own
   VS Code downloads and runs the server, for that person, on 127.0.0.1 only. The terms do not
   mention a non-Microsoft window showing the server's page, and clause 5.5 forbids combining
   the server "with any of your applications for others to use"; the app never bundles or
   redistributes the server, but that clause is the one to re-read if this ever ships as an installer.
   Fallback: an open-source build (code-server / openvscode-server), different extension marketplace.
3. **Status hooks**: SessionStart, UserPromptSubmit, Stop and SessionEnd are verified against a real
   Claude run (`scripts/verify-status.js`). Has a question, Needs permission and Idle-after-Done
   are built but have not been seen live. In one-shot (`-p`) mode SessionStart carries no model.
4. **Everyday interactions** (important, used a lot): pasting an image into Claude,
   dragging a file into the terminal, links opening in the normal browser,
   Claude's sign-in flow. Link handling is implemented but none of these are tested.
5. **Memory with real projects** and more than five of them.
6. **Long runs**: hours-long hidden work, PC sleep/wake, server crash.
7. **Hook overhead**: each hook starts a small program; hook only what the sidebar needs.
8. **Auto mode across many unattended Claudes**: consider a per-project permission mode.

## Before sharing this project

- **Publish a fresh copy, not this repository's history.** Early commits contain
  personal material (machine paths, screenshots, recorded session data). The
  current files are clean; the history is not. Share by copying the working
  files into a new repository.
- **Windows only.** Process handling uses `taskkill` and PowerShell, and the data
  folder is under `%LOCALAPPDATA%`. macOS/Linux support needs those three
  things replaced (`app/server.js`, `app/paths.js`, the remove action in
  `app/main.js`, `scripts/measure-memory.ps1`).
- **Licence** of the VS Code Server: reviewed, see above. Never bundle the server with the app.
- Nothing personal belongs in tracked files: the project list, sessions and
  settings overrides live in the app's data folder, and `_local/` is ignored by git.

## Dependencies outside our control

- VS Code web server behaviour and its extension registry format.
- Claude Code hook events and status line data.
- Claude Code's running-session files (`sessions/<pid>.json`, `bridgeSessionId`) for
  the Remote Control badge. Not a documented format: if it changes, the badge stops showing.
- Claude Code's transcript format, for background shells and agents.
