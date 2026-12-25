// Runs inside each project's VS Code view. Its one job: make sure the project
// has exactly ONE Claude Code session, started in the project's base folder.
//
// Why the base folder matters: Claude Code decides which CLAUDE.md, settings
// and memory to use from the folder it is started in. Starting it here, every
// time, is what keeps each project's Claude separate from the others.
//
// Nothing is written into the project itself (no .vscode/tasks.json).
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Copy of projectId() in app/ids.js (this extension is installed on its own
// and cannot load files from app/). Keep the two in step.
function projectId(folderPath) {
  const normal = folderPath.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(normal).digest('hex').slice(0, 16);
}

// Is a process with this id still running? Signal 0 sends nothing; it only
// checks, and throws if the process is gone.
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Does this record show that the project's Claude terminal is still running?
//   record   what was saved when Claude was last started: { shellPid, launchId }
//   launchId names the current run of the app (from project-map.json)
//
// A live process id alone is not proof. Windows hands the ids of ended
// processes to new ones, and every Claude ends when the app closes. Seen
// 2026-12-06: after a restart, a record from two days earlier held an id that
// now belonged to an unrelated process, so the project's Claude was "already
// running" and was never started. So the record must also be from this run.
function alreadyRunning(record, launchId) {
  return Boolean(record) && record.launchId === launchId && isAlive(record.shellPid);
}

// Which conversation should this project's Claude pick up? Returns a session
// id, or null to start fresh.
//   1. The session the app last recorded for the project, if its file exists.
//   2. Otherwise the most recently used conversation in the project's Claude
//      folder. This covers a project just added to the app, and a session the
//      app recorded that never got a message (so has no file).
//   3. Otherwise nothing: start fresh.
// A session id is only returned when its file exists, because `--resume` with
// a missing session makes Claude exit with an error, leaving no Claude at all.
function sessionToResume(saved, claudeDir, folder) {
  if (saved && saved.session && fs.existsSync(saved.transcript)) return saved.session;

  // Claude Code keeps a project's conversations in <claudeDir>/projects/<name>,
  // where <name> is the folder path with every character that is not a letter
  // or digit turned into "-", and the drive letter upper-cased. (Its own
  // convention; if it ever changes, the folder isn't found and we start fresh.)
  const candidates = [];
  if (saved && saved.transcript) candidates.push(path.dirname(saved.transcript)); // known for sure
  if (claudeDir) {
    const upper = folder.replace(/^[a-z]:/, d => d.toUpperCase());
    candidates.push(path.join(claudeDir, 'projects', upper.replace(/[^a-zA-Z0-9]/g, '-')));
  }
  // Conversation files are named <session id>.jsonl; the id is a UUID.
  const isSession = name => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i.test(name);
  for (const dir of candidates) {
    let newest = null;
    try {
      for (const name of fs.readdirSync(dir).filter(isSession)) {
        const mtime = fs.statSync(path.join(dir, name)).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { name, mtime };
      }
    } catch { continue; } // folder doesn't exist
    if (newest) return newest.name.replace(/\.jsonl$/i, '');
  }
  return null;
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

// Keeps a record of the processes that belong to this project, so the app can
// end them when it stops the project (see app/project-processes.js).
function recordProcesses(file) {
  const shells = new Map(); // terminal -> its shell's process id
  const save = () => { try { fs.writeFileSync(file, JSON.stringify({ extHostPid: process.pid, shells: [...shells.values()] })); } catch { /* must never stop Claude from starting */ } };
  const add = async term => {
    const pid = await term.processId; // undefined if the shell failed to start
    if (pid) { shells.set(term, pid); save(); }
  };
  vscode.window.terminals.forEach(add);
  vscode.window.onDidOpenTerminal(add);
  vscode.window.onDidCloseTerminal(term => { shells.delete(term); save(); });
  save();
}

async function activate() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const runtime = process.env.PROJECT_SHELL_RUNTIME; // set by the app when it starts the server
  if (!folder || !runtime) return; // not a project view of our app: do nothing

  const id = projectId(folder.uri.fsPath);
  // Written by the app at launch: how to start Claude, and each project's
  // choices (e.g. Remote Control), keyed by project id.
  const map = readJson(path.join(runtime, 'project-map.json'), {});
  const project = (map.projects || {})[id] || {};
  const claudeCommand = map.claudeCommand || 'claude';

  // "Is Claude already running for this project?" is answered from a small
  // record file holding the terminal's process id, NOT by looking at VS Code's
  // terminal list. When a view reloads, VS Code restores its terminals a moment
  // after extensions start, so the list looks empty and a second Claude would
  // be started. (A fixed wait was tried in testing and failed 1 time in 2.)
  const dir = path.join(runtime, 'claude');
  fs.mkdirSync(dir, { recursive: true });
  recordProcesses(path.join(dir, `${id}.view.json`));
  const record = path.join(dir, `${id}.json`);
  const saved = readJson(record, null);
  if (alreadyRunning(saved, map.launchId)) {
    // The page was reloaded, e.g. after a crash. VS Code reconnects to Claude's
    // terminal but can leave the terminal panel hidden, so bring it back.
    const showClaude = async t => { if (await t.processId === saved.shellPid) t.show(true); }; // true: don't take the keyboard focus
    vscode.window.terminals.forEach(showClaude);
    vscode.window.onDidOpenTerminal(showClaude); // it may be reconnected a moment after this runs
    return;
  }

  const term = vscode.window.createTerminal({
    name: map.terminalName || 'Claude',
    cwd: folder.uri.fsPath,
  });
  // `claude` here resolves to the app's launcher (app/shim.js), which adds
  // `--settings` so this Claude reports to the sidebar. The same happens for
  // any `claude` you type in this terminal yourself.
  // Remote Control is off unless the project asks for it; the session is then
  // named after the project.
  const rc = project.remoteControl ? ` --remote-control "${project.name}"` : '';
  // Pick up the project's previous conversation where it left off (the app
  // saves each project's latest session in sessions.json).
  const session = sessionToResume(readJson(path.join(runtime, 'sessions.json'), {})[id], map.claudeDir, folder.uri.fsPath);
  const resume = session ? ` --resume ${session}` : '';
  term.sendText(`${claudeCommand}${rc}${resume}`);
  // Tell the app Claude has been started. Claude reports nothing itself until
  // its session begins, and it may first stop at a prompt (folder trust, a new
  // MCP server to approve); this lets the sidebar say so instead of "Not running".
  try {
    const events = path.join(runtime, 'events');
    fs.mkdirSync(events, { recursive: true });
    fs.appendFileSync(path.join(events, `${id}.events.jsonl`), JSON.stringify({ e: 'Launch', at: Date.now() }) + '\n');
  } catch { /* reporting must never stop Claude from starting */ }
  const shellPid = await term.processId;
  // Shown only now that its shell runs. VS Code opens a blank terminal of its
  // own when the terminal panel appears while there are none yet, which is the
  // case while it is still asking whether you trust the folder.
  term.show();
  fs.writeFileSync(record, JSON.stringify({ shellPid, launchId: map.launchId, folder: folder.uri.fsPath }));
}

module.exports = { activate, sessionToResume, alreadyRunning };
