// Every adjustable value in one place, with its default. Nothing here is
// specific to one person or machine.
//
// To change a value without editing code, create `settings.json` in the app's
// data folder (see paths.js) containing just the keys you want to override:
//   { "sidebarWidth": 320, "switchKey": "F8" }
const fs = require('fs');
const path = require('path');
const { runtimeDir } = require('./paths');

const DEFAULTS = {
  // Window
  windowWidth: 1600,          // px, initial size
  windowHeight: 1000,
  sidebarWidth: 270,          // px; wide enough for the three-line project entry

  // Alt + this key = next project, Alt+Shift = previous. The value is a
  // physical key name as browsers report it ("Backquote" is the ` key above Tab).
  switchKey: 'Backquote',

  // Programs the app starts. Plain names are looked up on your PATH; use a
  // full path here if one of them is installed somewhere unusual.
  // VS Code's server program. It sits next to `code` in VS Code's bin folder,
  // which VS Code puts on your PATH. Not `code` itself: `code serve-web` runs
  // Code.exe, which starts this program and stays in between, and VS Code's
  // updater force-ends every Code.exe, taking the server down with it.
  serverCommand: 'code-tunnel',
  claudeCommand: 'claude',    // Claude Code
  nodeCommand: 'node',        // runs the small reporter script Claude Code calls

  terminalName: 'Claude',     // name of the terminal tab each project's Claude runs in

  // How often the app looks for changes, in milliseconds.
  pollReportsMs: 500,         // Claude's state and status line data (cheap: a few small files)
  pollTranscriptsMs: 3000,    // background shells and agents, from the session transcript
  pollSessionsMs: 1000,       // Remote Control on/off and approvals, from Claude Code's list of running sessions
  pollGitMs: 15000,           // git branch / changes (runs `git status` per repo)
  pollThemeMs: 3000,          // VS Code colour theme, so the project list can match it

  // A project that is not "always active" is stopped after this long without use,
  // unless a time was chosen for that project. Unit: 'minutes', 'hours' or 'days'.
  stopAfterAmount: 2,
  stopAfterUnit: 'hours',
  checkIdleMs: 30000,         // how often the app looks for projects to stop

  // How long after a change of state Claude Code's list of running sessions is
  // ignored for that project, because it may not have caught up yet.
  statusSettleMs: 1000,

  // Claude normally begins its session within a few seconds of being started.
  // If it still hasn't after this long, it is waiting on you at a prompt that
  // comes before the session (folder trust, a new MCP server to approve, ...).
  startupPromptMs: 30000,

  serverStartTimeoutMs: 180000, // first launch downloads the VS Code server, which can take a minute or more

  // How often the app checks that the VS Code server still answers, and how
  // many checks in a row must fail before it restarts the server. More than
  // one, so a single slow answer never restarts every project's Claude.
  serverCheckMs: 10000,
  serverFailedChecks: 2,

  // When a project's page crashes it is reloaded after a short pause (a crash
  // is often the PC running out of memory, which needs a moment to pass).
  // More than `limit` crashes within the window means reloading isn't helping:
  // stop, and show a message with a Reload link instead.
  crashReloadDelayMs: 3000,
  crashReloadLimit: 3,
  crashReloadWindowMs: 600000, // 10 minutes
};

let overrides = {};
try { overrides = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'settings.json'), 'utf8')); } catch { /* no overrides file: use defaults */ }

// Only known keys are taken from the overrides file, so a typo can't
// silently introduce a setting nothing reads.
const config = { ...DEFAULTS };
for (const key of Object.keys(DEFAULTS)) if (key in overrides) config[key] = overrides[key];

module.exports = config;
