// Proves that a project that is not "always active" opens when you click it,
// is stopped after its time without use, and picks up where it left off, using
// the REAL app, a REAL VS Code server and REAL processes (no mocks).
//
// What must never go wrong: stopping a project that is still in use. So the
// test leaves a program running in one of the project's terminals and checks
// that the project is left alone until that program ends.
//
// A small stand-in program runs in place of Claude. It reports its session
// through the app's real reporter, exactly as Claude Code does, and uses none
// of your Claude plan. It is not what is being tested here.
//
// Run:  node scripts/verify-always-active.js     (safe while the app is open)
//       Needs Node 22 or later (for its built-in WebSocket).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const appDir = path.join(__dirname, '..', 'app');
const { serverPids } = require('../app/server');
const { projectId } = require('../app/ids');
const { projectProcesses } = require('../app/project-processes');
const config = require('../app/config');
const { freePort, appPages } = require('./app-pages');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; return ok; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Polls `fn` until it returns something truthy, or gives up after `ms`. An
// error counts as "not yet": pages come and go while projects open and close.
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(500); } return null; };

// Same folder as verify-server-restart.js, to reuse the VS Code server it downloaded.
// realpath: the temp folder can come back in Windows' short form (PLAYER~1).
// The stand-in reports the full form, and would match no project.
const testRoot = path.join(fs.realpathSync.native(os.tmpdir()), 'roundhouse-verify-server-restart');
const localAppData = path.join(testRoot, 'local');
const runtimeDir = path.join(localAppData, path.basename(require('../app/paths').runtimeDir));
const STOP_AFTER_MS = 6000; // short, so the test is quick; in the project list as a fraction of a minute

(async () => {
  const [always, onClick] = ['active-test-always', 'active-test-on-click'];
  const dirOf = name => path.join(testRoot, name);
  for (const name of [always, onClick]) {
    fs.rmSync(dirOf(name), { recursive: true, force: true }); // our own test folder from an earlier run
    fs.mkdirSync(dirOf(name), { recursive: true });
  }
  fs.mkdirSync(runtimeDir, { recursive: true });
  const projectList = path.join(testRoot, 'active-project-list.json');
  const listed = name => JSON.parse(fs.readFileSync(projectList, 'utf8')).find(p => p.name === name);
  fs.writeFileSync(projectList, JSON.stringify([
    // The on-click one comes first, to show that it is not opened just for being first.
    { name: onClick, path: dirOf(onClick).replace(/\\/g, '/'), alwaysActive: false, stopAfter: { amount: STOP_AFTER_MS / 60000, unit: 'minutes' } },
    { name: always, path: dirOf(always).replace(/\\/g, '/') }, // a list from before this setting existed
  ]));

  // The stand-in: notes its start and arguments, and reports a session start.
  const standInJs = path.join(testRoot, 'active-stand-in.js');
  fs.writeFileSync(standInJs, `const fs = require('fs'), path = require('path');
    const args = process.argv.slice(2), at = args.indexOf('--resume');
    const id = at < 0 ? require('crypto').randomUUID() : args[at + 1];
    const transcript = path.resolve(id + '.jsonl');
    fs.appendFileSync(transcript, '');
    fs.appendFileSync('starts.log', JSON.stringify({ pid: process.pid, id, resumed: at >= 0 }) + '\\n');
    require('child_process').spawnSync(process.execPath, [${JSON.stringify(path.join(appDir, 'hooks', 'report.js'))}, 'SessionStart'],
      { input: JSON.stringify({ session_id: id, transcript_path: transcript, cwd: process.cwd() }) });
    process.stdin.resume();`);
  const standIn = path.join(testRoot, 'active-stand-in.cmd');
  fs.writeFileSync(standIn, `@"${process.execPath}" "${standInJs}" %*\r\n`);
  const settings = path.join(runtimeDir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ claudeCommand: standIn, checkIdleMs: 1000 }));
  const starts = name => { try { return fs.readFileSync(path.join(dirOf(name), 'starts.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
  const idOf = name => projectId(dirOf(name));
  const appLog = path.join(runtimeDir, 'app.log');
  const logText = () => { try { return fs.readFileSync(appLog, 'utf8'); } catch { return ''; } };
  const stops = () => logText().split('stopping it').length - 1;

  // For looking inside the test app's pages and using them as you would.
  const debugPort = await freePort();
  const { pages, withPage, evaluate, acceptTrust } = appPages(debugPort);
  const pageOf = async name => (await pages()).find(p => decodeURIComponent(p.url).includes(`/${name}`));
  const inSidebar = async js => evaluate((await pages()).find(p => p.url.includes('sidebar.html')), js);
  const entry = name => `[...document.querySelectorAll('.project')].find(b => b.querySelector('.name').textContent === '${name}')`;
  const click = name => inSidebar(`${entry(name)}.click()`);
  const entryText = name => inSidebar(`${entry(name)}.innerText`);
  const key = (send, k, code, extra = {}) => send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: code, ...extra });
  // Runs a VS Code command by its name in the command palette (F1).
  const command = async (name, text) => withPage(await pageOf(name), async send => {
    await key(send, 'F1', 112);
    await sleep(1000);
    await send('Input.insertText', { text });
    await sleep(1500);
    await key(send, 'Enter', 13, { text: '\r' });
  });
  const type = async (name, text) => withPage(await pageOf(name), send => send('Input.insertText', { text }));

  const downloaded = fs.existsSync(path.join(runtimeDir, 'cli-data', 'serve-web'));
  // --user-data-dir: its own browser profile and "only one copy" lock, so your
  // open app is never touched (see verify-server-restart.js).
  const profile = path.join(testRoot, 'active-profile');
  fs.rmSync(profile, { recursive: true, force: true }); // fresh, so an earlier run can't influence this one
  const electron = require(path.join(appDir, 'node_modules', 'electron')); // path of electron.exe
  const app = spawn(electron, [`--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, appDir], {
    env: { ...process.env, LOCALAPPDATA: localAppData, PROJECT_SHELL_CONFIG: projectList,
      PROJECT_SHELL_SHOTS: path.join(testRoot, 'shots') }, // draws even behind your other windows (see verify-crash-reload.js)
    stdio: 'ignore',
  });
  const startsReach = (name, n, ms) => waitFor(async () => { await acceptTrust(); return starts(name).length >= n; }, ms);
  try {
    // 1. Start of the app.
    // The long wait is only for a first run, which downloads the VS Code server.
    if (!check('the always-active project started with the app', await startsReach(always, 1, downloaded ? 60000 : config.serverStartTimeoutMs + 60000))) return;
    check('the other one was not opened', !await pageOf(onClick) && starts(onClick).length === 0);
    check('the sidebar says how to open it', /click to open/.test(await entryText(onClick)), (await entryText(onClick)).replace(/\s+/g, ' '));

    // 2. Click it.
    await click(onClick);
    if (!check('clicking it opened it and started Claude', await startsReach(onClick, 1, 60000))) return;
    const first = starts(onClick)[0];
    if (!check('the sidebar shows it as Idle', await waitFor(async () => /Idle/.test(await entryText(onClick)), 15000))) return;
    await sleep(STOP_AFTER_MS + 4000);
    // On a first visit VS Code asks about trust before it opens a terminal.
    const terminals = async name => (await projectProcesses(runtimeDir, idOf(name))).shells.length;
    check('no blank terminal next to Claude\'s, first visit', await terminals(onClick) === 1 && await terminals(always) === 1, `${await terminals(onClick)} and ${await terminals(always)} terminals`);
    check('it is not stopped while it is on screen', stops() === 0 && isAlive(first.pid));

    // 3. Leave a program running in a second terminal, and text in a file that was never saved.
    const dev = path.join(dirOf(onClick), 'dev-server.js');
    fs.writeFileSync(dev, `require('fs').writeFileSync('dev.pid', String(process.pid)); setInterval(() => {}, 1000);`);
    const devPid = () => { try { return Number(fs.readFileSync(path.join(dirOf(onClick), 'dev.pid'), 'utf8')); } catch { return 0; } };
    await command(onClick, 'Create: New Untitled Text File');
    await sleep(1000);
    await type(onClick, 'text-nobody-saved');
    await command(onClick, 'Terminal: Create New Terminal');
    await sleep(6000); // PowerShell takes a few seconds to be ready for typing
    await type(onClick, 'node dev-server.js');
    await withPage(await pageOf(onClick), send => key(send, 'Enter', 13, { text: '\r' }));
    if (!check('(set-up) a program runs in a second terminal', await waitFor(devPid, 15000))) return;

    // 4. Go to the other project: in use because of that program, then not.
    await click(always);
    await sleep(STOP_AFTER_MS + 6000);
    check('a program running in a terminal keeps the project open', stops() === 0 && isAlive(devPid()) && isAlive(first.pid));
    const before = await projectProcesses(runtimeDir, idOf(onClick));
    process.kill(devPid());
    if (!check('it is stopped once that program has ended', await waitFor(() => stops() === 1, 60000))) return;
    const all = [first.pid, ...before.shells, before.extHost];
    check('its Claude, terminals and extension process are gone', before.shells.length >= 2 && before.extHost
      && await waitFor(() => !all.some(isAlive), 30000), `${before.shells.length} terminals`);
    check('its page is gone', await waitFor(async () => !await pageOf(onClick), 10000));
    check('the sidebar shows it as not running', await waitFor(async () => /click to open/.test(await entryText(onClick)), 5000));
    await sleep(STOP_AFTER_MS);
    check('the always-active project was left alone', isAlive(starts(always)[0].pid) && starts(always).length === 1);

    // 5. Open it again.
    await click(onClick);
    if (!check('clicking it again starts Claude again', await startsReach(onClick, 2, 60000))) return;
    const second = starts(onClick)[1];
    check('in the same conversation', second.resumed && second.id === first.id);
    await sleep(5000); // time for a blank one to appear
    check('no blank terminal next to Claude\'s, later visit', await terminals(onClick) === 1, `${await terminals(onClick)} terminals`);
    check('the unsaved text is still there', await waitFor(async () => (await evaluate(await pageOf(onClick), 'document.querySelector(".monaco-workbench").innerText')).replace(/\u00a0/g, ' ').includes('text-nobody-saved'), 15000));

    // 6. The settings form.
    await inSidebar(`${entry(always)}.querySelector('.settings').click()`);
    check('the form shows the project as always active', await inSidebar(`document.getElementById('settings').open && document.getElementById('always').checked && document.getElementById('amount').disabled`));
    await inSidebar(`document.getElementById('always').click(); document.getElementById('amount').value = '3'; document.getElementById('unit').value = 'days'; document.querySelector('#settings [value=save]').click()`);
    check('saving it is remembered', await waitFor(() => { const p = listed(always); return p.alwaysActive === false && p.stopAfter.amount === 3 && p.stopAfter.unit === 'days'; }, 5000), JSON.stringify(listed(always)));
    await click(always); // so the other one is off screen and gets stopped again
    if (!check('(set-up) the other project was stopped again', await waitFor(() => stops() === 2, 60000))) return;
    await inSidebar(`${entry(onClick)}.querySelector('.settings').click(); document.getElementById('always').click(); document.querySelector('#settings [value=save]').click()`);
    if (!check('ticking "Always active" starts a stopped project', await startsReach(onClick, 3, 60000))) return;
    check('without taking you away from the one on screen', await inSidebar(`${entry(always)}.classList.contains('active')`));
    await sleep(STOP_AFTER_MS + 4000);
    check('and it is no longer stopped', stops() === 2 && isAlive((starts(onClick)[2] || {}).pid));

    // 7. The stop button, on the project that is on screen.
    const shown = starts(always).at(-1).pid;
    await inSidebar(`${entry(always)}.querySelector('.stop').click()`);
    check('the stop button stops the project', await waitFor(async () => !isAlive(shown) && !await pageOf(always) && /click to open/.test(await entryText(always)), 60000));
    check('and shows the other open project instead', await waitFor(() => inSidebar(`${entry(onClick)}.classList.contains('active')`), 5000));
    check('which keeps running', isAlive(starts(onClick)[2].pid));
    check('a stopped project has no stop button', await inSidebar(`!${entry(always)}.querySelector('.stop')`));
    await click(always);
    check('clicking it starts it again, in the same conversation', await startsReach(always, 2, 60000) && starts(always)[1].id === starts(always)[0].id);
  } finally {
    // Ask the window to close (no /F), as you would; the app then stops its server.
    try { execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' }); } catch {}
    process.exitCode = failed ? 1 : 0; // also when a check above ended the test early
    await waitFor(() => !isAlive(app.pid), 60000); // ends sooner on a PC that isn't busy
    const left = serverPids(runtimeDir);
    check('nothing left running after the app closed', !isAlive(app.pid) && left.length === 0, left.join(' '));
    // Only ever our own test app and its server.
    for (const pid of [app.pid, ...left]) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }
    fs.rmSync(settings, { force: true }); // the other app tests share this folder
    if (failed) console.log('\napp.log:\n' + logText());
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nProjects open on click and stop when not used');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
