// Proves that a Claude you start BY HAND in a project terminal reports to the
// app, using a REAL Claude Code run (no mocks).
//
// Bug this guards against (seen 2026-12-04): the app-started Claude was exited
// and `claude --resume <id>` typed by hand. That Claude had no reporting hooks,
// so the sidebar showed "Not running" with stale model and cost.
//
// The test does what a person does: with only the app's launcher folder first
// on PATH (as in a project terminal), it runs plain `claude` from a SUBFOLDER
// of a project, with no --settings and nothing naming the project. The reports
// must still arrive, filed under that project.
//
// Run:  node scripts/verify-manual-claude.js   (one tiny prompt on your Claude plan)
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

// A stand-in project with a subfolder, registered the way the app registers projects.
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-claude-'));
const sub = path.join(project, 'src', 'deep');
fs.mkdirSync(sub, { recursive: true });
const id = projectId(project);
fs.writeFileSync(path.join(runtimeDir, 'project-map.json'), JSON.stringify({ projects: { [id]: { name: 'manual-test' } } }));
const eventsFile = path.join(eventsDir, `${id}.events.jsonl`);
fs.rmSync(eventsFile, { force: true }); // our own file from an earlier test run

const settings = writeClaudeSettings(runtimeDir);
const shimDir = writeClaudeShim(runtimeDir, settings);
check('launcher written', fs.existsSync(path.join(shimDir, `${path.parse(config.claudeCommand).name}.cmd`)));

// Exactly what typing `claude ...` in a project terminal does: the shell looks
// the name up on PATH, and the launcher folder is first. Note what is NOT
// here: no --settings, no PROJECT_SHELL_ID.
const run = spawnSync(`${path.parse(config.claudeCommand).name} -p "Reply with only the word: ok"`, {
  cwd: sub, shell: true, encoding: 'utf8', timeout: 180000,
  env: cleanEnv({ PROJECT_SHELL_EVENTS: eventsDir }, shimDir),
});
check('hand-typed claude ran through the launcher', run.status === 0, (run.stdout || '').trim().split('\n').pop());

const events = fs.existsSync(eventsFile)
  ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).e) : [];
console.log('events filed under the project: ' + (events.join(' -> ') || '(none)'));
check('its hooks fired and were filed under the right project', events.includes('SessionStart') && events.includes('Stop'));

fs.rmSync(project, { recursive: true, force: true }); // the temp folder this test created
console.log(failed ? `\n${failed} check(s) FAILED` : '\nA hand-started Claude reports to the app');
process.exit(failed ? 1 : 0);
