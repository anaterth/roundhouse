// Proves that several project views can load at the same moment, against a
// REAL server and REAL browser views (no mocks).
//
// Bug this guards against (seen 2026-12-09, after VS Code updated to 1.150):
// the app opens every project's view at once, and each asks the server for the
// same main script. Chromium's file cache let the first request save the file
// and made the others wait for that saved copy; saving failed
// (ERR_CACHE_WRITE_FAILURE), so the waiting views got no script. One project
// loaded; every other one showed "The editor failed to load".
// The app now starts with the cache off (see `disable-http-cache` in app/main.js).
//
// The test starts its own server, then opens 5 views at once, twice:
//   1. cache ON  - the old behaviour. Shows whether the bug still happens with
//      your VS Code version (reported, not judged: a later VS Code may fix it).
//   2. cache OFF - what the app does. Every view must load.
//
// Run:  node scripts/verify-parallel-views.js     (safe while the app is running)
const path = require('path');

const VIEWS = 5;            // the number of projects that failed together when the bug was found
const LOAD_WAIT_MS = 30000; // VS Code's own "failed to load" notice appears after 10 s; 30 s leaves room for a slow PC

// ---- Part B: runs inside Electron (started by part A below) -----------------
if (process.versions.electron) {
  const { app, BrowserWindow, session } = require('electron');
  // Must be set before Electron is ready, exactly as app/main.js does it.
  if (process.env.VIEWS_CACHE === 'off') app.commandLine.appendSwitch('disable-http-cache');
  app.whenReady().then(async () => {
    // One shared, in-memory browser session: shared like the app's views are
    // (that sharing is what makes them collide), in-memory so nothing is kept.
    const ses = session.fromPartition('verify-parallel-views');
    const views = Array.from({ length: VIEWS }, () => {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, session: ses } });
      // No folder in the address: an empty VS Code view, so no Claude is started.
      win.webContents.loadURL(`${process.env.VIEWS_ORIGIN}/?tkn=${process.env.VIEWS_TOKEN}`);
      return win.webContents;
    });
    await new Promise(r => setTimeout(r, LOAD_WAIT_MS));
    let loaded = 0;
    // `.monaco-workbench` is the element VS Code creates once its main script has run.
    for (const wc of views) if (await wc.executeJavaScript('Boolean(document.querySelector(".monaco-workbench"))')) loaded++;
    console.log(`LOADED ${loaded}`);
    app.exit(0);
  });
  return;
}

// ---- Part A: plain Node. Starts the server and runs part B twice ------------
const { spawnSync } = require('child_process');
const { startServer } = require('../app/server');
// Own data folder, so a running app and its Claude sessions are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
const electron = require(path.join(__dirname, '..', 'app', 'node_modules', 'electron')); // path of electron.exe

(async () => {
  const server = await startServer(runtimeDir);
  const loadedWith = cache => {
    const run = spawnSync(electron, [__filename], {
      encoding: 'utf8', timeout: LOAD_WAIT_MS * 3,
      // The secret goes in the environment, never on a command line (other
      // programs on this PC can read command lines).
      env: { ...process.env, VIEWS_CACHE: cache, VIEWS_ORIGIN: server.origin, VIEWS_TOKEN: server.token },
    });
    const m = /LOADED (\d+)/.exec(run.stdout || '');
    return m ? Number(m[1]) : -1; // -1: the views never reported
  };

  let failed = 0;
  try {
    const withCache = loadedWith('on');
    console.log(`NOTE  cache on (old behaviour): ${withCache} of ${VIEWS} views loaded` +
      (withCache < VIEWS ? '  <- the bug, reproduced' : '  (this VS Code version does not show the bug)'));
    const withoutCache = loadedWith('off');
    const ok = withoutCache === VIEWS;
    console.log(`${ok ? 'PASS' : 'FAIL'}  cache off (what the app does): ${withoutCache} of ${VIEWS} views loaded`);
    if (!ok) failed++;
  } finally {
    server.stop(); // never leave the test's server running
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll views load when opened together');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
