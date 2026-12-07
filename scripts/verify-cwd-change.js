// Proves that a Claude which changes folder (`cd`) keeps reporting to the app,
// using a REAL Claude Code run (no mocks).
//
// Bug this guards against (seen 2026-12-04): a project's Claude ran `cd` into
// its scratch folder under Temp. The reporter worked out the project from the
// folder Claude was currently in, found none, and silently dropped every
// report from then on. The reply finished, but the sidebar said "Working" for
// 18 hours.
//
// The test makes a real Claude do the same thing: started in a project, it is
// told to `cd` to a folder outside it and then finish. The "reply finished"
// report (Stop), which is sent after the move, must still be filed under the
// project.
//
// Run:  node scripts/verify-cwd-change.js   (one tiny prompt on your Claude plan)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { writeClaudeSettings } = require('../app/claude-settings');
const { writeClaudeShim } = require('../app/shim');
const { cleanEnv } = require('../app/server');
const { projectId } = require('../app/ids');
const config = require('../app/config');

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
const eventsDir = path.join(runtimeDir, 'events');
fs.mkdirSync(eventsDir, { recursive: true });

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

// A stand-in project, registered the way the app registers projects, and a
// second folder that is NOT part of any project for Claude to move into.
// realpath: the temp folder can come back in Windows' short form (PLAYER~1).
// Claude Code works with full names, and would not recognise the short one as
// the folder it was given, so it would undo the `cd` and the test would prove nothing.
const tmp = fs.realpathSync.native(os.tmpdir());
const project = fs.mkdtempSync(path.join(tmp, 'cwd-project-'));
const elsewhere = fs.mkdtempSync(path.join(tmp, 'cwd-elsewhere-'));
const id = projectId(project);
fs.writeFileSync(path.join(runtimeDir, 'project-map.json'), JSON.stringify({ projects: { [id]: { name: 'cwd-test' } } }));
const eventsFile = path.join(eventsDir, `${id}.events.jsonl`);
fs.rmSync(eventsFile, { force: true }); // our own file from an earlier test run

const shimDir = writeClaudeShim(runtimeDir, writeClaudeSettings(runtimeDir));

// --add-dir: Claude Code puts the shell back in the project after a `cd` to a
// folder it has not been given; a folder it HAS been given (like its own
// scratch folder in the real case) it stays in. --allowedTools lets the one
// shell command run without a permission prompt nobody is there to answer.
const target = elsewhere.split(path.sep).join('/'); // forward slashes: Claude's shell is bash
const run = spawnSync(`${path.parse(config.claudeCommand).name} -p "Run exactly this one shell command: cd '${target}'   Then run a second, separate shell command: pwd   Then reply with only what the second command printed." --add-dir "${elsewhere}" --allowedTools Bash`, {
  cwd: project, shell: true, encoding: 'utf8', timeout: 180000,
  env: cleanEnv({ PROJECT_SHELL_EVENTS: eventsDir }, shimDir),
});
const said = (run.stdout || '').trim(); // the whole reply: Claude sometimes wraps the folder in a code block
// The second command printing the other folder shows the move stuck.
check('Claude ran, moved to the other folder and stayed there', run.status === 0 && said.toLowerCase().includes(path.basename(elsewhere).toLowerCase()), said);

const events = fs.existsSync(eventsFile)
  ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).e) : [];
console.log('events filed under the project: ' + (events.join(' -> ') || '(none)'));
check('"reply finished" was still filed under the project after the move', events.includes('Stop'));

// The temp folders this test created.
fs.rmSync(project, { recursive: true, force: true });
fs.rmSync(elsewhere, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : '\nA Claude that changes folder keeps reporting');
process.exit(failed ? 1 : 0);
