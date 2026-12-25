// Proves a crashed project page comes back by itself, still attached to the
// same Claude, using the REAL app and REAL page crashes (no mocks).
//
// Bug this guards against (seen 2026-12-23): Windows ran out of virtual memory
// and one project's page process died. Its view stayed white for good, while
// its Claude carried on running where nobody could reach it.
//
// The test runs the app with its own throwaway data folders and two test
// projects, then crashes the page of the one that is NOT on screen (the harder
// case: a hidden page must come back too) and checks that:
//   1. the page reloads, and typing in it reaches the same program as before;
//   2. a page that keeps crashing ends in a message, not an endless loop;
//   3. the Reload link in that message works.
//
// A small stand-in program runs in place of Claude. It writes down what is
// typed to it, which proves the terminal is really connected again, and it
// uses none of your Claude plan. It is not what is being tested here.
//
// Run:  node scripts/verify-crash-reload.js     (safe while the app is open)
//       Needs Node 22 or later (for its built-in WebSocket).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const appDir = path.join(__dirname, '..', 'app');
const { serverPids } = require('../app/server');
const config = require('../app/config');
const { freePort, appPages } = require('./app-pages');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; return ok; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Polls `fn` until it returns something truthy, or gives up after `ms`. An
// error counts as "not yet": pages come and go while they crash and reload.
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(500); } return null; };

// Same folder as verify-server-restart.js, to reuse the VS Code server it downloaded.
const testRoot = path.join(os.tmpdir(), 'roundhouse-verify-server-restart');
const localAppData = path.join(testRoot, 'local');
const runtimeDir = path.join(localAppData, path.basename(require('../app/paths').runtimeDir));

(async () => {
  const names = ['crash-test-one', 'crash-test-two'];
  const [shown, hidden] = names; // the app shows the first project at start
  const dirOf = name => path.join(testRoot, name);
  const typedFile = name => path.join(dirOf(name), 'typed.log'); // written by the stand-in
  for (const name of names) { fs.mkdirSync(dirOf(name), { recursive: true }); fs.rmSync(typedFile(name), { force: true }); }
  fs.mkdirSync(runtimeDir, { recursive: true });
  const projectList = path.join(testRoot, 'crash-project-list.json');
  fs.writeFileSync(projectList, JSON.stringify(names.map(name => ({ name, path: dirOf(name).replace(/\\/g, '/') }))));

  // The stand-in: notes its process id, then every line typed to it.
  const standInJs = path.join(testRoot, 'stand-in.js');
  fs.writeFileSync(standInJs, `const fs = require('fs');
    const note = t => fs.appendFileSync('typed.log', process.pid + ' ' + t + '\\n');
    note('started'); process.stdin.on('data', d => note(String(d).trim()));`);
  const standIn = path.join(testRoot, 'stand-in.cmd');
  fs.writeFileSync(standIn, `@"${process.execPath}" "${standInJs}"\r\n`);
  const settings = path.join(runtimeDir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ claudeCommand: standIn }));
  const lines = name => { try { return fs.readFileSync(typedFile(name), 'utf8').trim().split('\n').map(l => l.trim()); } catch { return []; } };

  // For looking inside the test app's pages, typing into them and crashing them.
  const debugPort = await freePort();
  const { pages, withPage, evaluate, acceptTrust } = appPages(debugPort);
  const pageOf = async name => (await pages()).find(p => decodeURIComponent(p.url).includes(`/${name}`));
  const terminalReady = async name => evaluate(await pageOf(name), 'Boolean(document.querySelector(".monaco-workbench .xterm"))');
  const noticePage = async () => (await pages()).find(p => p.url.startsWith('data:'));
  // Page.crash makes the page's process really crash; it never replies.
  const crash = async page => { await withPage(page, send => send('Page.crash')).catch(() => {}); };

  const appLog = path.join(runtimeDir, 'app.log');
  const logCount = text => { try { return fs.readFileSync(appLog, 'utf8').split(text).length - 1; } catch { return 0; } };

  const downloaded = fs.existsSync(path.join(runtimeDir, 'cli-data', 'serve-web'));
  // --user-data-dir: its own browser profile and "only one copy" lock, so your
  // open app is never touched (see verify-server-restart.js).
  const electron = require(path.join(appDir, 'node_modules', 'electron')); // path of electron.exe
  const app = spawn(electron, [`--user-data-dir=${path.join(testRoot, 'profile')}`, `--remote-debugging-port=${debugPort}`, appDir], {
    env: { ...process.env, LOCALAPPDATA: localAppData, PROJECT_SHELL_CONFIG: projectList,
      // Chromium doesn't draw a window that is covered by others, and VS Code
      // opens no terminal until it is drawn. This diagnostics setting turns
      // that off, so the test works behind your other windows. It also saves
      // screenshots there, handy if a check fails.
      PROJECT_SHELL_SHOTS: path.join(testRoot, 'shots') },
    stdio: 'ignore',
  });
  try {
    const ready = async () => { await acceptTrust(); return names.every(n => lines(n).length) && await terminalReady(hidden); };
    // The long wait is only for a first run, which downloads the VS Code server.
    const startMs = downloaded ? 60000 : config.serverStartTimeoutMs + 60000;
    // Stop waiting at once if the app quits instead of starting.
    const up = await waitFor(async () => app.exitCode !== null ? 'quit' : await ready() && 'ready', startMs);
    if (!check('app started, both projects running', up === 'ready', up === 'quit' ? 'the app quit' : '')) return;
    const pid = lines(hidden)[0].split(' ')[0];

    // Types into the project's terminal and waits for the stand-in to note it.
    const typed = async word => {
      const sidebar = (await pages()).find(p => p.url.includes('sidebar.html'));
      // Click the project in the sidebar, as you would to look at it.
      await evaluate(sidebar, `[...document.querySelectorAll('*')].filter(e => !e.children.length && e.textContent.trim() === '${hidden}')[0].click()`);
      await sleep(1000);
      await withPage(await pageOf(hidden), async send => {
        // The terminal on screen: after repeated crashes VS Code may add a spare, hidden one.
        await send('Runtime.evaluate', { expression: '[...document.querySelectorAll(".xterm")].find(t => t.offsetParent).querySelector(".xterm-helper-textarea").focus()' });
        await send('Input.insertText', { text: word });
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      });
      return waitFor(() => lines(hidden).includes(`${pid} ${word}`), 5000);
    };

    // 1. One crash, while the page is hidden.
    await crash(await pageOf(hidden));
    check('page process really crashed', await waitFor(() => logCount(`${hidden}: page process gone: crashed`) === 1, 10000));
    // Judged by the page itself, not the log, so it also fails truthfully on a version without the fix.
    if (!check('page reloaded by itself, terminal back', await waitFor(() => terminalReady(hidden), 30000))) return;
    // Retried: a terminal appears a moment before it is connected.
    check('typing reaches the same program as before the crash', await waitFor(() => typed('hello-again'), 30000));
    check('no second Claude was started', lines(hidden).filter(l => l.endsWith(' started')).length === 1);
    check('the other project was not disturbed', logCount(`${shown}: page process gone`) === 0 && await terminalReady(shown));

    // 2. Keep crashing it until the app gives up.
    for (let n = 2; n <= config.crashReloadLimit + 1; n++) {
      await crash(await pageOf(hidden));
      await waitFor(() => logCount(`${hidden}: page process gone`) === n, 10000);
      if (n <= config.crashReloadLimit) await waitFor(async () => logCount('reloading the crashed page') === n && await terminalReady(hidden), 60000);
    }
    const notice = await waitFor(async () => { const p = await noticePage(); return p && (await evaluate(p, 'document.body.innerText')).includes(`${hidden}: this page keeps crashing`) && p; }, 20000);
    check('a page that keeps crashing shows the message', notice);
    check(`it was reloaded ${config.crashReloadLimit} times, no more`, logCount('reloading the crashed page') === config.crashReloadLimit);

    // 3. The link in the message.
    if (notice) {
      await evaluate(notice, 'document.getElementById("reload").click()');
      check('Reload link brings the terminal back', await waitFor(() => terminalReady(hidden), 30000));
      check('typing still reaches the same program', await waitFor(() => typed('after-reload-link'), 30000));
    }
  } finally {
    // Ask the window to close (no /F), as you would; the app then stops its server.
    try { execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' }); } catch {}
    process.exitCode = failed ? 1 : 0; // also when a check above ended the test early
    await waitFor(() => !isAlive(app.pid), 30000);
    const left = serverPids(runtimeDir);
    check('nothing left running after the app closed', !isAlive(app.pid) && left.length === 0, left.join(' '));
    // Only ever our own test app and its server.
    for (const pid of [app.pid, ...left]) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }
    fs.rmSync(settings, { force: true }); // verify-server-restart.js shares this folder and needs the real Claude
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nCrashed pages come back');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
