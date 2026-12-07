# Design

The app is called **Roundhouse**. Its data folder and package are still named
`vscode-project-shell` / `project-shell`; renaming those would move the saved
VS Code state (trusted folders, theme, installed extensions) and is a separate step.

Agreed 2026-12-04. `FINDINGS.md` has the test evidence behind each choice.

## Goal

Work on many unrelated projects in **one window** instead of one VS Code window each, with one
Claude Code session per project that knows only that project.

## Why this approach

- **VS Code is one-workspace-per-window by design.** Explorer, tabs, search,
  source control, settings and extensions all hang off a single per-window
  workspace. A plain multi-root workspace gives separate Claudes (they are
  scoped by start folder) but one shared, mixed editor. Rejected: the separate
  per-project view is the point.
- **Forking VS Code** to hold several workspaces in one window means rewriting
  its core and re-merging every monthly release. Rejected unless this fails.
- **Chosen: a small Electron app + VS Code's own web server** (`code serve-web`).
  Each project is a real, separate VS Code workbench shown inside one window.
  VS Code and Claude Code both run unmodified.

A "project" is a base folder. It can be a single project or a
folder of related subprojects opened as one. Claude starts in
that folder, which is what scopes it.

## Decisions

| Topic | Decision |
|---|---|
| Claude start | Automatic when a project opens, in the project's base folder |
| One Claude per project | Enforced by a per-project record of the terminal's process id |
| Remote Control | Off by default; per-project setting to start with it on |
| Project files | Never modified by the app (no `.vscode/tasks.json`) |
| Your global Claude settings | Never modified; app-only hooks/status line go through `claude --settings` |
| App close | Stops the server and all Claudes (security first) |
| Server port | Random once, then reused (VS Code stores trust/layout per address) |
| Server secret | New every launch |

## Sidebar entry (agreed layout)

Three lines, all starting at the same left edge, no leading dot:

```
┌──────────────────────────────┐
│ my-app          RC   main*   │
│ 🟠 Has a question       2m   │
│ Opus 5.5 · ctx 84% · $1.20   │
└──────────────────────────────┘
```

Line 1: project name, `RC` if Remote Control is on, git branch (`*` = uncommitted changes).
Line 2: Claude's state and how long it has been in it.
Line 3: model, context left, session cost.

## Where each sidebar value comes from

| Value | Source | Verified |
|---|---|---|
| Model | Status line data `model.display_name` | Yes, in the app |
| Context left, cost | Status line data `context_window`, `cost` | Cost: yes. Context appears after the first reply |
| 5-hour / weekly usage | Status line data `rate_limits` | Yes |
| Git branch, uncommitted changes | `git status` every 15 s (without taking git's lock) | Yes, in the app |
| Remote Control on/off | Session transcript, entries written since the session started: a `bridge_status` "is active" entry = on; a `bridge-session` entry with an empty `bridgeSessionId` = off. (A `bridge-session` entry with an id is not proof: Claude Code re-writes the old one on resume.) | On/off: yes. Whether Claude Code ever reconnects RC silently on resume: unknown (internal format, may change) |
| Working | Hook `UserPromptSubmit` | Yes, live and by `scripts/verify-status.js` |
| Has a question | Hooks `PreToolUse` / `PostToolUse` for the `AskUserQuestion` tool | Yes, live (after a fix; `scripts/verify-replay.js`) |
| Needs permission | Hook `Notification` (permission type); cleared when Claude's model time next increases | Shown correctly, live. Clearing after approval not yet confirmed |
| Done | Hook `Stop` | Yes, live and by `scripts/verify-status.js` |
| Idle | After `SessionStart`; or hook `Notification` (idle type) after Done | Start: yes. After Done: not yet seen live |
| Not running | Hook `SessionEnd` | Yes (`scripts/verify-status.js`); a crashed Claude is not detected yet |

Known limit: a question Claude asks in plain text (not through its
ask-the-user tool) looks the same as "Done".

How the data reaches the app: the app starts each Claude with
`claude --settings <app file>` (adds to your settings, replaces nothing) and
sets `PROJECT_SHELL_ID` in that terminal so every hook call names its project.
The app's status line command passes the data to the app, then runs your own
`~/.claude/statusline.ps1` so your status line looks the same.

## Build order

1. Done: secure server, clickable switching, one Claude per project.
2. Done: three-line sidebar entry (state, elapsed, model, context, cost, RC, git branch).
3. Done: "+ Add project" (folder picker), remove ("×"), resume each project's last conversation
   on launch, warning before closing while a Claude is working.
4. Done: git ahead/behind counts, and one line per repo for a folder of repos.
5. See "Idle after Done", "Not running" after exit, and "back to Working" after a permission
   is approved happen live; fix what differs.
6. Attention features: jump to next project that needs you, notifications, unread marker.
7. More project management: rename (drag-to-reorder is done), per-project settings in the app (model, permission mode, RC), groups.

## Feature ideas (not committed)

- Hotkey to jump to the next project needing input; sort by state.
- Windows notification / taskbar count when a hidden project asks or finishes.
- Hover preview of Claude's last message.
- Restart / interrupt / new session per project; resume after reboot (`claude --continue`).
- One usage meter for the shared 5-hour and weekly limits; per-project cost.
- Groups of projects, pinning, filter box.
- Scan the `code` folder to suggest projects.
- Load a project only when first clicked; sleep idle ones (memory).
- Approve a permission request from the sidebar; send one prompt to several projects.
- RC link / QR button per project.
