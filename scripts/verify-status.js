// Proves the status reporting against a REAL Claude Code run (no mocks):
// starts `claude` once with the app's settings in a test folder, lets it answer
// a one-word prompt, then checks that the hooks really fired, that the reporter
// really wrote them down, and that the tracker turns them into the right states.
//
// Run:  node scripts/verify-status.js <test-folder>
//       (uses a tiny amount of your Claude plan; safe while the app is running)
// Covers: SessionStart, UserPromptSubmit, Stop, SessionEnd.
// Not covered here (need a person at the keyboard): Has a question, Needs
// permission, Idle, and the status line data.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { writeClaudeSettings } = require('../app/claude-settings');
const { cleanEnv } = require('../app/server');
const { applyEvent, fresh } = require('../app/status');
const { projectId } = require('../app/ids');
const config = require('../app/config');

const folder = process.argv[2];
if (!folder || !fs.existsSync(folder)) { console.error('usage: node scripts/verify-status.js <test-folder>'); process.exit(2); }

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
const eventsDir = path.join(runtimeDir, 'events');
fs.mkdirSync(eventsDir, { recursive: true });
const id = projectId(folder);
const eventsFile = path.join(eventsDir, `${id}.events.jsonl`);
fs.rmSync(eventsFile, { force: true }); // our own file from an earlier test run

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

const settings = writeClaudeSettings(runtimeDir);
// -p = answer one prompt and exit: the same hooks fire as in a normal session.
const run = spawnSync(`${config.claudeCommand} -p "Reply with only the word: ok" --settings "${settings}"`, {
  cwd: folder, shell: true, encoding: 'utf8', timeout: 180000,
  env: cleanEnv({ PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: eventsDir }),
});
check('claude ran and answered', run.status === 0, (run.stdout || '').trim().split('\n').pop());

const events = fs.existsSync(eventsFile)
  ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
console.log('events received: ' + events.map(e => e.e).join(' -> '));

// Replay the real events through the tracker and note the state after each.
const s = fresh();
const stateAfter = {};
for (const ev of events) { applyEvent(s, ev); stateAfter[ev.e] = s.state; }

check('SessionStart fired -> Idle', stateAfter.SessionStart === 'idle');
// (No model check: in -p mode SessionStart carries no model. The sidebar's
// model comes from the status line data, which only exists interactively.)
check('UserPromptSubmit fired -> Working', stateAfter.UserPromptSubmit === 'working');
check('Stop fired -> Done', stateAfter.Stop === 'done');
check('SessionEnd fired -> Not running', stateAfter.SessionEnd === 'stopped');
check('events name the transcript file (needed for Remote Control)', Boolean(s.transcript));

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll status checks passed');
process.exit(failed ? 1 : 0);
