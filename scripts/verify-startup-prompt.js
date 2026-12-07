// Proves the "Starting..." and "Waiting at a startup prompt" states with the
// real tracker and the real reporter, against real files.
//
// Situation it recreates (seen 2026-12-04): the app starts a project's Claude,
// and Claude stops at "New MCP server found in this project" before its session
// begins. Nothing is reported, and the sidebar showed "Not running".
//
//   1. The extension notes that it launched Claude        -> Starting...
//   2. No session begins within config.startupPromptMs    -> Waiting at a startup prompt
//   3. The prompt is answered and the session begins      -> Idle
//
// Run:  node scripts/verify-startup-prompt.js   (takes a little over startupPromptMs; no Claude plan use)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startTracker } = require('../app/status');
const { projectId } = require('../app/ids');
const config = require('../app/config');

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
fs.mkdirSync(runtimeDir, { recursive: true });
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-prompt-'));
const id = projectId(project);
const eventsDir = path.join(runtimeDir, 'events');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

(async () => {
  let state = null;
  const tracker = startTracker({ runtimeDir, projects: [{ name: 'prompt-test', path: project }], onChange: s => { state = s[0].state; } });
  await sleep(1000);
  check('before anything is started: Not running', state === 'stopped', state);

  // What extension.js writes the moment it types `claude` into the terminal.
  fs.appendFileSync(path.join(eventsDir, `${id}.events.jsonl`), JSON.stringify({ e: 'Launch', at: Date.now() }) + '\n');
  await sleep(1500);
  check('Claude launched, no session yet: Starting', state === 'starting', state);

  console.log(`(waiting ${config.startupPromptMs / 1000}s with no session, as when Claude sits at a prompt)`);
  await sleep(config.startupPromptMs + 1500);
  check('still no session: Waiting at a startup prompt', state === 'prompt', state);

  // The prompt is answered; Claude Code fires SessionStart, which runs the real reporter.
  spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), 'SessionStart'], {
    input: JSON.stringify({ session_id: 'test', transcript_path: path.join(project, 'none.jsonl') }),
    env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: eventsDir },
  });
  await sleep(1500);
  check('session begins: Idle', state === 'idle', state);

  tracker.stop();
  fs.rmSync(project, { recursive: true, force: true }); // the temp folder this test created
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nStartup prompt states work');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
