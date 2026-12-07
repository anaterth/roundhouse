// Proves that a stale "Claude is running" record cannot stop a project's
// Claude from starting, using real processes.
//
// Bug this guards against (seen 2026-12-06): the app was restarted. One
// project's record, written two days earlier, held a process id that Windows
// had since given to an unrelated process. The extension saw a live process,
// decided Claude was already running, and never started it.
//
// The test creates that state for real: a record from an earlier run whose
// process id belongs to a live, unrelated process (this test itself).
//
// Run:  node scripts/verify-autostart-record.js   (no Claude plan use)
const Module = require('module');
const { spawnSync } = require('child_process');

// The extension loads VS Code's API, which only exists inside VS Code. The
// function under test never touches it, so an empty stand-in is enough.
const realLoad = Module._load;
Module._load = (name, ...rest) => name === 'vscode' ? {} : realLoad(name, ...rest);
const { alreadyRunning } = require('../extension/claude-autostart/extension');

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };

const live = process.pid; // a process that is certainly running, and is not a Claude terminal
// A process id that was real but has ended: run a tiny process to completion.
const ended = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
const dead = Number(ended.stdout);

check('record from an EARLIER run whose id now belongs to another live process: not running',
  alreadyRunning({ shellPid: live, launchId: 'run-1' }, 'run-2') === false);
check('record written before records carried a run name (no launchId): not running',
  alreadyRunning({ shellPid: live }, 'run-2') === false);
check('record from THIS run, terminal alive (a view was reloaded): running',
  alreadyRunning({ shellPid: live, launchId: 'run-2' }, 'run-2') === true);
check('record from this run, terminal has ended: not running',
  alreadyRunning({ shellPid: dead, launchId: 'run-2' }, 'run-2') === false);
check('no record at all (first start): not running', alreadyRunning(null, 'run-2') === false);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nStale records are not believed');
process.exit(failed ? 1 : 0);
