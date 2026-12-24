// Called by Claude Code itself, in two roles, for Claudes the app started:
//
//   node report.js <HookEvent>   as a hook: Claude Code runs it at set moments
//                                (prompt sent, reply finished, ...) and passes
//                                details as JSON on stdin.
//   node report.js statusline    as the status line command: Claude Code runs
//                                it on every refresh with model/context/cost.
//
// Either way it writes what it was told into the app's runtime folder, where
// the app picks it up (app/status.js). Files, not a network port: nothing new
// to secure, and the folder is already private to your Windows account.
//
// This runs on every hook, so it must stay fast and must NEVER break Claude:
// any failure is swallowed, and hooks print nothing (Claude Code adds hook
// output to the conversation for some events).
const fs = require('fs');
const path = require('path');
const { claudeDir, runtimeDir } = require('../paths');
const { projectId } = require('../ids');
const { spawnSync } = require('child_process');

const kind = process.argv[2];

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {} // fd 0 = stdin
let data = {};
try { data = JSON.parse(raw); } catch {}

// Where reports go. (The environment variable is only set by the test scripts,
// to keep their records apart from the app's.)
const dir = process.env.PROJECT_SHELL_EVENTS || path.join(runtimeDir, 'events');

// Which project is this Claude working in? Worked out from the folder Claude
// is running in, so it is right however Claude was started (by the app, or by
// you typing `claude` in a project terminal). Starts at that folder and walks
// up, so a Claude started in a subfolder still counts for its project.
// Returns undefined for a folder that is not part of any project in the app.
function findProject(start) {
  let known = {};
  try { known = JSON.parse(fs.readFileSync(path.join(path.dirname(dir), 'project-map.json'), 'utf8')).projects || {}; } catch {}
  for (let folder = start; folder; ) {
    const candidate = projectId(folder);
    if (known[candidate]) return candidate;
    const parent = path.dirname(folder);
    if (parent === folder) break; // reached the drive root
    folder = parent;
  }
}
// "The folder Claude is running in" must be the folder it was STARTED in.
// `data.cwd` is not that: it follows Claude around when it runs `cd` (seen
// 2026-12-04: a Claude moved into its scratch folder under Temp, every report
// after that matched no project and was dropped, and the sidebar stayed on
// "Working" for 18 hours). Claude Code gives the start folder separately:
// hooks get it in the CLAUDE_PROJECT_DIR environment variable, the status
// line in workspace.project_dir. `cwd` is kept as a last resort.
const startFolder = (data.workspace && data.workspace.project_dir) || process.env.CLAUDE_PROJECT_DIR;
const id = process.env.PROJECT_SHELL_ID || (startFolder && findProject(startFolder)) || findProject(data.cwd || process.cwd());

// Size of the transcript file in bytes; 0 if it doesn't exist yet (new session).
function transcriptSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

try {
  if (dir && id) {
    if (kind === 'statusline') {
      // Only the latest values matter, so overwrite one small file instead of
      // appending (the status line can refresh several times a second).
      fs.writeFileSync(path.join(dir, `${id}.status.json`), JSON.stringify({
        at: Date.now(),
        session_id: data.session_id,
        session_name: data.session_name,     // your own name for it, else the title Claude gave it; absent until there is one
        transcript_path: data.transcript_path,
        model: data.model,                   // { id, display_name }
        effort: data.effort,                 // { level: 'low'...'max' }; absent if the model has no effort setting
        cost: data.cost,                     // { total_cost_usd, total_api_duration_ms, ... }
        context_window: data.context_window, // { remaining_percentage, ... }
        rate_limits: data.rate_limits,
      }));
    } else {
      // Hook events are appended in order, one JSON object per line. Only the
      // few fields the app needs are kept: prompts and tool inputs are not stored.
      fs.appendFileSync(path.join(dir, `${id}.events.jsonl`), JSON.stringify({
        e: kind,
        at: Date.now(),
        session_id: data.session_id,
        transcript_path: data.transcript_path,
        source: data.source,                       // SessionStart: 'startup', 'resume', 'clear', 'compact', ...
        tool_name: data.tool_name,                 // PreToolUse / PostToolUse / PermissionRequest
        error: data.error,                         // StopFailure: the kind of error, e.g. 'rate_limit'
        // Stop: what is still running, and how many wake-ups Claude has set for
        // itself. Their commands and prompts are left out: not needed, and private.
        background_tasks: data.background_tasks && data.background_tasks.map(({ id, type }) => ({ id, type })),
        wakeups: data.session_crons && data.session_crons.length,
        notification_type: data.notification_type, // Notification
        message: data.message,                     // Notification
        model: data.model,                         // SessionStart
        // How long the transcript already is when a session starts. A resumed
        // conversation's file holds old history (including old Remote Control
        // entries); the app must only read what is written after this point.
        transcript_size: kind === 'SessionStart' ? transcriptSize(data.transcript_path) : undefined,
      }) + '\n');
    }
  }
} catch { /* never let reporting break Claude */ }

if (kind === 'statusline') {
  // Our status line replaces yours for app-started Claudes, so run yours and
  // show exactly what it prints. Your global settings are read, never changed.
  let shown = '';
  try {
    const user = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    const cmd = user.statusLine && user.statusLine.command;
    if (cmd) shown = spawnSync(cmd, { shell: true, input: raw, encoding: 'utf8', windowsHide: true }).stdout || '';
  } catch {}
  // No status line of your own (or it failed): show the model name at least.
  process.stdout.write(shown || (data.model && data.model.display_name) || '');
}
