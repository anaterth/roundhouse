// Proves the app survives its VS Code server going away, against a REAL server
// and the REAL app (no mocks).
//
// Bug this guards against (seen 2026-12-11 and 2026-12-21): VS Code updated
// itself while the app was open. Its updater force-ends every Code.exe, and the
// server used to be started through Code.exe (`code serve-web`), which took the
// server's front end down with it. Every project view froze. On 12-21 the port
// even stayed open (the server's helpers had inherited its listening socket),
// so requests were accepted and never answered.
//
//   Part 1: the server is started with no Code.exe in between, and keeps
//           answering while its program file is renamed and deleted (what the
//           updater does to it; done here to a copy, never to your VS Code).
//   Part 2: the real app, with its own throwaway data folders and one empty
//           test project. The test force-ends ONLY the server's front end,
//           recreating the 12-21 state. The app must notice, restart the
//           server, and start Claude again in the reloaded project view.
//
// Run:  node scripts/verify-server-restart.js
//       Safe while the app is open: every file and process it touches is its
//       own. The test project's Claude only reaches its folder-trust prompt, so
//       it uses none of your Claude plan. The first run downloads the VS Code
//       server into the test folder (a minute or two); later runs reuse it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const appDir = path.join(__dirname, '..', 'app');
const { startServer, serverPids, probeStatus } = require('../app/server');
const { projectId } = require('../app/ids');
const config = require('../app/config');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Every process on the machine: [{ ProcessId, ParentProcessId, Name, CommandLine }].
const processes = () => JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command',
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json'],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
// A process and everything below it.
const treeOf = (rootPid, all) => {
  const out = [];
  const walk = pid => { for (const p of all.filter(x => x.ParentProcessId === pid)) { out.push(p); walk(p.ProcessId); } };
  walk(rootPid);
  return out;
};
// Polls `fn` until it returns something truthy, or gives up after `ms`.
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(1000); } return null; };

// One folder for everything this test creates. Kept between runs so the
// downloaded server is reused; it holds only this test's own files.
const testRoot = path.join(os.tmpdir(), 'roundhouse-verify-server-restart');

async function partOne() {
  console.log('-- Part 1: the server no longer depends on Code.exe');
  // A private copy of VS Code's server program, so renaming and deleting it
  // (as the updater does) never touches your VS Code install.
  const real = execFileSync('where', [config.serverCommand], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const binDir = path.join(testRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const copy = path.join(binDir, path.basename(real));
  const renamed = path.join(binDir, 'old_' + path.basename(real)); // the updater's own naming
  fs.rmSync(renamed, { force: true });
  fs.copyFileSync(real, copy);

  const runtimeDir = require('../app/paths').runtimeDir + '-selftest'; // shared with the other server tests
  const original = config.serverCommand;
  config.serverCommand = copy; // config is a plain object: startServer reads it at call time
  const server = await startServer(runtimeDir);
  config.serverCommand = original;
  try {
    const tree = [{ ProcessId: server.pid, Name: path.basename(copy) }, ...treeOf(server.pid, processes())];
    check('no Code.exe between the app and the server', !tree.some(p => /^code\.exe$/i.test(p.Name)),
      tree.map(p => p.Name).join(' > '));

    // What the updater does to the server's program file while it runs.
    fs.renameSync(copy, renamed);
    let deleted = true;
    try { fs.unlinkSync(renamed); } catch { deleted = false; } // Windows may refuse while it runs; either is fine
    await sleep(5000);
    check('server still answers after its program file was renamed' + (deleted ? ' and deleted' : ''),
      (await probeStatus(`${server.origin}/`)) !== 0);
  } finally {
    server.stop();
  }
}

async function partTwo() {
  console.log('-- Part 2: the app restarts a server that stopped answering');
  // Separate Windows data folders give the test app its own data folder,
  // project list, browser profile and single-instance lock: your open app is
  // never seen or touched. (paths.js builds the data folder from LOCALAPPDATA.)
  const localAppData = path.join(testRoot, 'local');
  const appData = path.join(testRoot, 'roaming');
  const project = path.join(testRoot, 'project'); // empty folder: the one test project
  for (const d of [localAppData, appData, project]) fs.mkdirSync(d, { recursive: true });
  const runtimeDir = path.join(localAppData, path.basename(require('../app/paths').runtimeDir));
  fs.mkdirSync(runtimeDir, { recursive: true });
  // VS Code opens no terminal (so starts no Claude) until you click "trust
  // this folder" (docs/FINDINGS.md #10). Nobody clicks in a test, so turn the
  // check off, in the TEST profile's user settings only. (Not the Machine
  // settings file: the app rewrites that one at every launch.)
  const userSettings = path.join(runtimeDir, 'server-data', 'data', 'User', 'settings.json');
  fs.mkdirSync(path.dirname(userSettings), { recursive: true });
  fs.writeFileSync(userSettings, JSON.stringify({ 'security.workspace.trust.enabled': false }));
  const projectList = path.join(testRoot, 'project-list.json');
  fs.writeFileSync(projectList, JSON.stringify([{ name: 'restart-test', path: project.replace(/\\/g, '/') }]));
  const record = path.join(runtimeDir, 'claude', `${projectId(project.replace(/\\/g, '/'))}.json`);
  fs.rmSync(record, { force: true }); // our own file from an earlier run
  const appLog = path.join(runtimeDir, 'app.log');
  const logHas = text => { try { return fs.readFileSync(appLog, 'utf8').includes(text); } catch { return false; } };
  const claudeShell = () => { try { const r = JSON.parse(fs.readFileSync(record, 'utf8')); return isAlive(r.shellPid) && r.shellPid; } catch { return null; } };
  // The server's front end: the one process started with our data folder that is VS Code's server program.
  const needle = runtimeDir.replace(/\\/g, '/').toLowerCase() + '/';
  const frontEnd = () => {
    const p = processes().find(x => x.CommandLine && x.Name.toLowerCase().startsWith(config.serverCommand.toLowerCase())
      && x.CommandLine.replace(/\\/g, '/').toLowerCase().includes(needle));
    return p && p.ProcessId;
  };

  const electron = require(path.join(appDir, 'node_modules', 'electron')); // path of electron.exe
  const app = spawn(electron, [appDir], {
    env: { ...process.env, LOCALAPPDATA: localAppData, APPDATA: appData, PROJECT_SHELL_CONFIG: projectList },
    stdio: 'ignore',
  });
  try {
    // Ready = the project view loaded and our extension started Claude in it.
    const firstShell = await waitFor(claudeShell, config.serverStartTimeoutMs + 60000);
    check('app started and Claude started in the project view', Boolean(firstShell));
    const oldFront = frontEnd();
    const port = Number(fs.readFileSync(path.join(runtimeDir, 'port'), 'utf8'));
    const origin = `http://127.0.0.1:${port}`;
    if (!firstShell || !oldFront) return;

    // Recreate the 12-21 failure: force-end ONLY the front end, like the
    // updater force-ending the process it hung from. Its helpers are left running.
    execFileSync('taskkill', ['/PID', String(oldFront), '/F'], { stdio: 'ignore' });
    await sleep(2000);
    check('server stopped answering (failure recreated)', (await probeStatus(`${origin}/`)) === 0);

    // The app checks every serverCheckMs and restarts after serverFailedChecks misses.
    const detectMs = config.serverCheckMs * (config.serverFailedChecks + 1);
    const restarted = await waitFor(() => logHas('VS Code server restarted'), detectMs + config.serverStartTimeoutMs);
    check('app noticed and restarted the server', Boolean(restarted), logHas('restart failed') ? 'see app.log' : '');
    check('server answers again', (await probeStatus(`${origin}/`)) !== 0);
    const newFront = frontEnd();
    check('it is a new server process', Boolean(newFront) && newFront !== oldFront);
    check("the old server's Claude was stopped", !isAlive(firstShell));
    const secondShell = await waitFor(() => { const s = claudeShell(); return s && s !== firstShell && s; }, 120000);
    check('Claude started again in the reloaded view', Boolean(secondShell));
  } finally {
    // Close the way you would: ends the app, which stops its server and Claude.
    // taskkill without /F asks the window to close; nothing is busy, so no question.
    try { execFileSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' }); } catch {}
    await waitFor(() => !isAlive(app.pid), 30000);
    const left = serverPids(runtimeDir);
    check('nothing left running after the app closed', left.length === 0, left.join(' '));
    for (const pid of left) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }
  }
}

(async () => {
  await partOne();
  await partTwo();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nThe app survives its server going away');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
