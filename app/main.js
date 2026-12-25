// Roundhouse: one window, a project list on the left, and one full VS Code
// view per project on the right. Each project view is a separate VS Code
// workbench (own Explorer, tabs, terminals, extension process) served by one
// local VS Code server (see server.js). Views stay alive when hidden, so every
// project's Claude keeps working while you look at another project.
const { app, BaseWindow, WebContentsView, Menu, ipcMain, session, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { startServer, probeStatus } = require('./server');
const { runtimeDir, claudeDir } = require('./paths');
const { writeClaudeSettings } = require('./claude-settings');
const { writeClaudeShim } = require('./shim');
const { startTracker } = require('./status');
const { projectId } = require('./ids');
const { projectProcesses, endProcesses } = require('./project-processes');
const config = require('./config');

// Your project list: [{ "name": "...", "path": "..." }]. It is your data, so it
// lives in the app's data folder, never in this repo. PROJECT_SHELL_CONFIG
// lets tests point at a different list without touching the real one.
const CONFIG = process.env.PROJECT_SHELL_CONFIG || path.join(runtimeDir, 'project-list.json');
function loadProjects() {
  // Early versions kept the list in app/projects.json. Carry it over once.
  const legacy = path.join(__dirname, 'projects.json');
  if (!process.env.PROJECT_SHELL_CONFIG && !fs.existsSync(CONFIG) && fs.existsSync(legacy)) {
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.copyFileSync(legacy, CONFIG);
  }
  // No list yet (first run): start empty; "+ Add project" fills it.
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return []; }
}
const projects = loadProjects();
const saveProjects = () => fs.writeFileSync(CONFIG, JSON.stringify(projects, null, 2)); // remembered for next launch

// Each project is one of two kinds:
//   always active (the default)  opened with the app, and never stopped by it;
//   not always active            opened when you click it, and stopped after a
//                                while without use, to give its memory back.
// Stored in the project list as `alwaysActive: false` and
// `stopAfter: { amount: 2, unit: 'hours' }`.
const UNIT_MS = { minutes: 60e3, hours: 3600e3, days: 86400e3 };
const isAlwaysActive = p => p.alwaysActive !== false; // lists made before this existed don't have it
const stopAfter = p => p.stopAfter || { amount: config.stopAfterAmount, unit: config.stopAfterUnit };

// No application menu => no app-level shortcuts (Ctrl+W, Ctrl+Tab, ...), so
// those keys reach the VS Code view that has focus. Verified in testing.
Menu.setApplicationMenu(null);

// Diagnostics only (set PROJECT_SHELL_SHOTS=<folder>): Chromium stops drawing
// a window that is fully covered by others, which makes screenshots fail.
if (process.env.PROJECT_SHELL_SHOTS) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Turn off the browser's file cache for the project views.
//
// Why: every project view asks the server for the same main script at the
// same moment. With the cache on, Chromium lets the first request save the
// file while the others wait to read that saved copy. If saving fails (seen
// with VS Code 1.150, 2026-12-09, error ERR_CACHE_WRITE_FAILURE), the waiting
// views get no script at all: one project loaded and every other one showed
// "The editor failed to load". Without the cache each view downloads its own
// copy. The server is on this machine, so that costs almost nothing.
// Reproduce: scripts/verify-parallel-views.js.
app.commandLine.appendSwitch('disable-http-cache');

// A second copy of the app would start a second server and a second Claude
// per project. Refuse to run twice.
if (!app.requestSingleInstanceLock()) app.quit();

let server; // set once the VS Code server is up; stopped on quit

// Put our "start Claude" extension where the server loads extensions from,
// replacing any older copy so edits in the repo take effect on next launch.
function installExtension() {
  const src = path.join(__dirname, '..', 'extension', 'claude-autostart');
  const { name, publisher, version } = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  const id = `${publisher}.${name}`;            // e.g. local.claude-autostart
  const folderName = `${id}-${version}`;
  const extDir = path.join(runtimeDir, 'server-data', 'extensions');
  const dest = path.join(extDir, folderName);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dest, f));

  // Copying the folder is not enough: VS Code only loads extensions listed in
  // its registry file (extensions.json) and marks unlisted folders as removed
  // (in .obsolete). So list ours, keeping any entries for extensions you
  // install yourself. NOTE: this registry format is VS Code-internal.
  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
  const registryFile = path.join(extDir, 'extensions.json');
  const registry = readJson(registryFile, []).filter(e => !(e.identifier && e.identifier.id === id));
  registry.push({
    identifier: { id },
    version,
    // VS Code's own way of writing a file location (a serialised URI).
    location: { $mid: 1, path: '/' + dest.replace(/\\/g, '/'), scheme: 'file' },
    relativeLocation: folderName,
  });
  fs.writeFileSync(registryFile, JSON.stringify(registry));

  const obsoleteFile = path.join(extDir, '.obsolete');
  const obsolete = readJson(obsoleteFile, {});
  if (obsolete[folderName]) { delete obsolete[folderName]; fs.writeFileSync(obsoleteFile, JSON.stringify(obsolete)); }
}

// Server-wide VS Code settings for every project view.
function writeMachineSettings() {
  const file = path.join(runtimeDir, 'server-data', 'data', 'Machine', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    // VS Code's built-in Copilot Chat grabs keyboard focus when a view opens
    // and swallowed keystrokes meant for Claude in testing. Turn it off.
    'chat.disableAIFeatures': true,
    // Stop VS Code and its extensions sending usage data to Microsoft. (The
    // server is also started with --disable-telemetry; extensions such as
    // Python were still trying, and filling the logs with failed attempts.)
    'telemetry.telemetryLevel': 'off',
    // A project opened with its terminal panel showing made VS Code open a blank
    // terminal of its own, next to the one Claude is started in: about 80 MB each.
    'terminal.integrated.hideOnStartup': 'whenEmpty',
  }, null, 2));
}

// Tells our extension (which runs inside each project view, and cannot load
// app/ files) how to start Claude, plus each project's choices keyed by project id.
// Names this run of the app. The autostart extension stamps it on its "Claude
// is running" records, so a record left by an earlier run is never believed
// (see alreadyRunning in extension/claude-autostart/extension.js).
const launchId = `${Date.now()}-${process.pid}`;

function writeProjectMap() {
  const map = {};
  for (const p of projects) map[projectId(p.path)] = { name: p.name, remoteControl: Boolean(p.remoteControl) };
  fs.writeFileSync(path.join(runtimeDir, 'project-map.json'), JSON.stringify({
    claudeCommand: config.claudeCommand,
    terminalName: config.terminalName,
    claudeDir, // where Claude Code keeps conversations (for finding one to resume)
    launchId,
    projects: map,
  }, null, 2));
}

// A plain-text record of things going wrong, in <runtimeDir>/app.log. Started
// from a shortcut the app has no terminal to print to, so without this a
// failure leaves no trace (seen 2026-12-06: the window went blank while every
// process kept running, and there was nothing to look at afterwards).
// Each run starts the file afresh, so it cannot grow without limit.
const logFile = path.join(runtimeDir, 'app.log');
const log = text => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${text}\n`); } catch {} };

app.whenReady().then(async () => {
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(logFile, '');
  log(`started, run ${launchId}`);
  // Errors in this process that nothing else caught. Logged, not fatal: the
  // views and their Claudes are worth keeping alive.
  process.on('uncaughtException', e => log(`error: ${e && e.stack || e}`));
  process.on('unhandledRejection', e => log(`unhandled rejection: ${e && e.stack || e}`));
  // A helper process of the app (graphics, network, ...) ended unexpectedly.
  app.on('child-process-gone', (_e, d) => log(`helper process gone: ${d.type} ${d.reason} exit ${d.exitCode}`));
  installExtension();
  writeMachineSettings();
  const settingsFile = writeClaudeSettings(runtimeDir); // hooks + status line for Claudes in project terminals
  const shimDir = writeClaudeShim(runtimeDir, settingsFile); // makes any `claude` typed there use them
  writeProjectMap();
  server = await startServer(runtimeDir, shimDir);

  // All project views share one browser profile, separate from everything
  // else, so the server's login cookie exists only inside this app.
  const ses = session.fromPartition('persist:project-shell');
  // Web content may only use the clipboard (copy/paste in editor and
  // terminal), and only when it comes from our own server.
  const ALLOWED = new Set(['clipboard-read', 'clipboard-sanitized-write']);
  ses.setPermissionRequestHandler((wc, permission, callback) =>
    callback(ALLOWED.has(permission) && wc.getURL().startsWith(server.origin)));

  const win = new BaseWindow({ width: config.windowWidth, height: config.windowHeight, title: 'Roundhouse',
    icon: path.join(__dirname, 'icon.png') }); // window and taskbar icon; drawn by scripts/make-icon.js

  // Starting the app again while it is open (e.g. double-clicking its
  // shortcut) does not open a second copy (see requestSingleInstanceLock
  // above); bring the window you already have to the front instead.
  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  // --- Sidebar: a local page with no Node access; it talks to this process
  // only through the three functions exposed in sidebar-preload.js.
  const sidebar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'sidebar-preload.js'), sandbox: true, contextIsolation: true },
  });
  win.contentView.addChildView(sidebar);
  sidebar.webContents.loadFile(path.join(__dirname, 'sidebar.html'));
  sidebar.webContents.on('will-navigate', e => e.preventDefault()); // the sidebar never navigates anywhere
  // Record when a page (the sidebar or a project view) dies, hangs or fails to load.
  const watch = (wc, name) => {
    wc.on('render-process-gone', (_e, d) => log(`${name}: page process gone: ${d.reason} exit ${d.exitCode}`));
    wc.on('unresponsive', () => log(`${name}: page not responding`));
    wc.on('responsive', () => log(`${name}: page responding again`));
    wc.on('did-fail-load', (_e, code, why, _url, isMainFrame) => { if (isMainFrame) log(`${name}: failed to load: ${code} ${why}`); });
  };
  watch(sidebar.webContents, 'sidebar');
  sidebar.webContents.on('before-input-event', (e, input) => onKey(e, input)); // shortcut also works right after clicking the sidebar

  // Alt+<switch key> = next project, with Shift = previous. The default key
  // is ` (config.switchKey). Windows+Tab (and Cmd+Tab on a Mac) can't be used:
  // the operating system keeps those for itself and no app ever sees them.
  // Alt+` is free in VS Code and sits right above Tab.
  // The key is caught here, before the page gets it, so it works no matter
  // what has focus inside VS Code (editor, terminal, Claude).
  const onKey = (event, input) => {
    if (input.type !== 'keyDown' || input.code !== config.switchKey || !input.alt || input.control || input.meta) return;
    event.preventDefault(); // don't also type a backtick into the terminal
    // Only open projects: stepping through the list must not start the others.
    const names = projects.map(p => p.name).filter(n => views.has(n));
    if (!names.length) return;
    const step = input.shift ? -1 : 1;
    // "+ names.length" keeps the result positive when stepping back from the first project.
    show(names[(names.indexOf(active) + step + names.length) % names.length]);
  };

  // --- One VS Code view per project.
  // VS Code's web address takes the folder as ?folder=/C:/path (forward
  // slashes, leading slash). The secret rides along once; the server answers
  // with a redirect that moves it into a cookie. Built fresh each time because
  // a restarted server has a new secret.
  const viewUrl = p => `${server.origin}/?tkn=${server.token}&folder=${encodeURIComponent('/' + p.path.replace(/\\/g, '/'))}`;
  const views = new Map();

  // What a project view shows once reloading has stopped helping. A plain page
  // held in its own address (data:), so it needs neither the server nor a file.
  // Clicking its link is picked up in `will-navigate` below, where the app
  // itself reloads the project. (An ordinary link straight to the project page
  // does not work from here: tested, VS Code never comes up.)
  const crashNotice = p => {
    // Names and colours come from outside this file: keep them from being read as HTML.
    const safe = text => String(text).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<title>Page crashed</title>
      <body style="font:15px system-ui;padding:40px;background:${safe(theme.bg || '#1e1e1e')};color:${safe(theme.fg || '#cccccc')}">
      <h2>${safe(p.name)}: this page keeps crashing</h2>
      <p>Its Claude runs separately and is not stopped by this. The usual cause is the PC running out of memory: close some programs, then reload.</p>
      <p><a id="reload" style="color:inherit" href="${safe(server.origin)}">Reload</a></p>`);
  };

  // Bring a crashed project page back. Each page is its own process, so one
  // can die alone (seen 2026-12-23: Windows ran out of virtual memory), and
  // Electron then leaves its view white for good. The terminals and Claude live
  // in the server, not in the page, so a reloaded page reconnects to them.
  const reloadAfterCrash = (p, v) => {
    const crashes = []; // times of this view's recent crashes
    v.webContents.on('render-process-gone', (_e, d) => {
      if (d.reason === 'clean-exit') return; // closed on purpose
      const now = Date.now();
      crashes.push(now);
      while (now - crashes[0] > config.crashReloadWindowMs) crashes.shift();
      const giveUp = crashes.length > config.crashReloadLimit;
      setTimeout(() => {
        // The project may have been removed, or the app closed, during the pause.
        if (views.get(p.name) !== v || v.webContents.isDestroyed()) return;
        log(`${p.name}: ${giveUp ? 'crashed too often, showing the reload message' : 'reloading the crashed page'}`);
        // A failed load is already logged by `watch`; don't log it twice.
        v.webContents.loadURL(giveUp ? crashNotice(p) : viewUrl(p)).catch(() => {});
      }, config.crashReloadDelayMs);
    });
  };

  const addView = p => {
    const v = new WebContentsView({
      webPreferences: {
        session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
        // Chromium slows hidden pages to a crawl. A project view that has never
        // been shown would then never finish starting VS Code, so its Claude
        // would not start until you first clicked it. Keep hidden views running.
        backgroundThrottling: false,
      },
    });
    const wc = v.webContents;
    wc.on('before-input-event', onKey);
    watch(wc, p.name);
    reloadAfterCrash(p, v);
    // Lock the view to our server: if a page tries to go anywhere else, stop it.
    wc.on('will-navigate', (e, url) => {
      if (wc.getURL().startsWith('data:')) { // the crash message's Reload link
        e.preventDefault();
        wc.loadURL(viewUrl(p)).catch(() => {}); // a failure is logged by `watch`
      } else if (!url.startsWith(server.origin)) e.preventDefault();
    });
    // Links that want a new window (docs, the claude.ai sign-in or Remote
    // Control links) open in your normal browser, never inside the app.
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url) && !url.startsWith(server.origin)) shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.loadURL(viewUrl(p));
    // Not hidden yet: see `started` below.
    win.contentView.addChildView(v);
    views.set(p.name, v);
  };
  projects.filter(isAlwaysActive).forEach(addView);

  const layout = () => {
    const { width, height } = win.getContentBounds();
    const side = config.sidebarWidth;
    sidebar.setBounds({ x: 0, y: 0, width: side, height });
    for (const v of views.values()) v.setBounds({ x: side, y: 0, width: width - side, height });
  };
  layout();
  win.on('resize', layout);

  // Projects whose Claude has reported in at least once. Until then a view
  // stays drawn (underneath the one you are looking at) instead of hidden:
  // VS Code only creates a terminal after its page has been drawn, so a view
  // hidden from the start could wait minutes, or forever, to start Claude.
  // (Seen in testing: 1 of 5 projects never started.)
  const started = new Set();

  // Switching only changes which view is visible; nothing is unloaded.
  // A project that isn't open yet is opened first, which starts its Claude.
  let active = null;
  const lastShown = new Map(); // project name -> when it was last on screen; see stopIdle
  const show = name => {
    const project = projects.find(p => p.name === name);
    if (!project) return;
    if (!views.has(name)) { addView(project); layout(); sendStatus(); }
    if (active) lastShown.set(active, Date.now());
    active = name;
    for (const [n, v] of views) v.setVisible(n === name || !started.has(n));
    // Adding a view that is already there moves it to the top of the stack,
    // above any still-starting views that are being kept drawn.
    win.contentView.addChildView(views.get(name));
    views.get(name).webContents.focus(); // so typing goes straight to VS Code
    sidebar.webContents.send('active', name);
  };

  // Live status for the sidebar (state, model, Remote Control, branch, ...).
  // The newest snapshot is kept so the sidebar can ask for it when it loads.
  let status = [];
  let usage = []; // plan usage left, for the whole account (see accountUsage in status.js)
  const stopping = new Set(); // projects being stopped with their stop button; see `stop-project`
  // The tracker's snapshot plus what only this file knows about each project.
  const sidebarStatus = () => status.map(s => {
    const p = projects.find(q => q.name === s.name);
    return { ...s, open: views.has(s.name), stopping: stopping.has(s.name), alwaysActive: isAlwaysActive(p), stopAfter: stopAfter(p) };
  });
  const sendStatus = () => sidebar.webContents.send('status', sidebarStatus(), usage);
  const tracker = startTracker({
    runtimeDir, projects,
    onChange: (snapshot, newUsage) => {
      status = snapshot;
      usage = newUsage;
      sendStatus();
      // First report from a project's Claude: it no longer needs to stay drawn.
      for (const p of snapshot) {
        if (p.state === 'stopped' || started.has(p.name)) continue;
        started.add(p.name);
        if (p.name !== active && views.has(p.name)) views.get(p.name).setVisible(false);
      }
    },
  });

  // --- Make the project list match VS Code's colour theme. ---
  // VS Code publishes every colour of the current theme as CSS variables on
  // its main element. Read the few the sidebar needs from the project view on
  // screen. Left: the sidebar's variable (see sidebar.html). Right: VS Code's
  // variables to try in order, since not every theme defines every colour.
  const THEME_COLOURS = {
    bg: ['--vscode-sideBar-background', '--vscode-editor-background'],
    fg: ['--vscode-sideBar-foreground', '--vscode-foreground'],
    muted: ['--vscode-descriptionForeground'],
    border: ['--vscode-sideBar-border', '--vscode-panel-border', '--vscode-widget-border'],
    hover: ['--vscode-list-hoverBackground'],
    selected: ['--vscode-list-inactiveSelectionBackground'],
    accent: ['--vscode-focusBorder'],
    danger: ['--vscode-errorForeground'],
  };
  // The last theme is kept on disk so the sidebar opens in the right colours
  // instead of flashing the defaults while VS Code is still loading.
  const themeFile = path.join(runtimeDir, 'theme.json');
  let theme = {};
  try { theme = JSON.parse(fs.readFileSync(themeFile, 'utf8')); } catch {}
  const readTheme = async () => {
    const view = active && views.get(active);
    if (!view) return;
    let found;
    try {
      // Runs inside the VS Code page; only reads colours, changes nothing.
      found = await view.webContents.executeJavaScript(`(() => {
        const root = document.querySelector('.monaco-workbench');
        if (!root) return null; // VS Code hasn't drawn yet
        const style = getComputedStyle(root);
        const wanted = ${JSON.stringify(THEME_COLOURS)};
        const out = {};
        for (const [name, vars] of Object.entries(wanted)) {
          out[name] = vars.map(v => style.getPropertyValue(v).trim()).find(Boolean) || '';
        }
        return out;
      })()`);
    } catch { return; } // page is mid-load or was closed: try again next time
    if (!found || !found.bg) return;
    if (JSON.stringify(found) === JSON.stringify(theme)) return; // unchanged
    theme = found;
    fs.writeFileSync(themeFile, JSON.stringify(theme, null, 2));
    sidebar.webContents.send('theme', theme);
  };
  setInterval(readTheme, config.pollThemeMs);

  ipcMain.handle('projects', () => ({ status: sidebarStatus(), usage, active, theme }));
  ipcMain.on('switch', (_e, name) => show(name));

  // A project was dragged to a new place in the sidebar. The order is only
  // for the user's convenience: it is how the list is shown and saved, and
  // the order Alt+` steps through. Nothing else depends on it.
  ipcMain.on('reorder', (_e, names) => {
    // Accept only a true re-arrangement of the current projects (same names,
    // each once), so a bad message can never drop or duplicate a project.
    const current = projects.map(p => p.name);
    if (!Array.isArray(names) || names.length !== current.length || !current.every(n => names.includes(n))) return;
    projects.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
    saveProjects();
    tracker.reorder(names); // sends the sidebar its list in the new order
  });

  // Close a project's page and end everything it started: Claude, its other
  // terminals and its extension process. Files and the conversation are kept.
  // `procs` comes from projectProcesses.
  const closeProject = (p, procs) => {
    const view = views.get(p.name);
    views.delete(p.name); // first, so nothing tries to use or reload it from here on
    started.delete(p.name);
    if (view) {
      win.contentView.removeChildView(view);
      view.webContents.close();
    }
    endProcesses([...procs.shells, procs.extHost].filter(Boolean));
    // Our own record files, not project files. Without them our extension
    // starts a new Claude the next time the project is opened.
    for (const ext of ['json', 'view.json']) fs.rmSync(path.join(runtimeDir, 'claude', `${projectId(p.path)}.${ext}`), { force: true });
    tracker.stopped(p.name);
  };

  // The project on screen was closed; `i` is its place in the list. Show the
  // nearest one that is open, rather than starting another.
  const showNeighbour = i => {
    active = null;
    const next = [...projects.slice(i), ...projects.slice(0, i).reverse()].find(p => views.has(p.name));
    if (next) show(next.name);
    else sidebar.webContents.send('active', null);
  };

  // Did you leave a program (a dev server, say) running in one of the project's
  // terminals? Claude's own terminal always has a program in it, Claude, so
  // that one only counts once Claude itself has ended.
  const programRunning = (p, procs) => {
    const claudeRuns = status.find(q => q.name === p.name)?.state !== 'stopped';
    return procs.busyShells.some(pid => !(claudeRuns && pid === procs.claudeShell));
  };

  // Is nothing going on in this project, and has that been so for long enough?
  // Claude working, asking you something, running background work or due to wake
  // itself up all count as in use, and so does being on screen.
  const isIdle = p => {
    const s = status.find(q => q.name === p.name);
    if (isAlwaysActive(p) || !views.has(p.name) || p.name === active || !s) return false;
    if (!['done', 'idle', 'interrupted', 'error', 'stopped'].includes(s.state) || isBusy(s) || s.wakeups) return false;
    const { amount, unit } = stopAfter(p);
    return Date.now() - Math.max(s.since, lastShown.get(p.name) || 0) >= amount * UNIT_MS[unit];
  };
  const stopIdle = async () => {
    for (const p of projects.filter(isIdle)) {
      try {
        const procs = await projectProcesses(runtimeDir, projectId(p.path));
        if (programRunning(p, procs)) continue; // counts as in use
        // Looking took a moment: you may have opened the project meanwhile.
        if (restarting || !projects.includes(p) || !isIdle(p)) continue;
        log(`${p.name}: not used for ${stopAfter(p).amount} ${stopAfter(p).unit}, stopping it`);
        closeProject(p, procs);
      } catch (e) { log(`${p.name}: could not check or stop it: ${e && e.message || e}`); } // tried again at the next check
    }
    setTimeout(stopIdle, config.checkIdleMs); // after this check has finished, so checks never pile up
  };
  setTimeout(stopIdle, config.checkIdleMs);

  // The stop button of a project. Works for an always-active one too: it then
  // stays stopped until you click it or start the app again.
  ipcMain.on('stop-project', async (_e, name) => {
    const p = projects.find(q => q.name === name);
    if (!p || !views.has(name) || stopping.has(name)) return;
    stopping.add(name); // shown in the sidebar: looking up the processes takes a moment
    sendStatus();
    try {
      let procs = await projectProcesses(runtimeDir, projectId(p.path));
      const s = status.find(q => q.name === name);
      const lost = [];
      if (isBusy(s) || ['question', 'permission'].includes(s.state)) lost.push('Claude is in the middle of something, which will be cut off.');
      if (s.wakeups) lost.push('Claude has set itself a wake-up, which will not happen.');
      if (programRunning(p, procs)) lost.push('A program is running in one of its terminals and will be ended.');
      if (lost.length) {
        const answer = await dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Keep running', 'Stop anyway'], defaultId: 0, cancelId: 0,
          message: `Stop "${name}"?`,
          detail: `${lost.join('\n')}\n\nThe conversation is kept and resumes when you open the project again.`,
        });
        if (answer.response === 0) return;
        procs = await projectProcesses(runtimeDir, projectId(p.path)); // it may have changed while you were deciding
      }
      if (restarting || !projects.includes(p) || !views.has(name)) return; // restarted, removed or stopped meanwhile
      log(`${name}: stopped with its stop button`);
      closeProject(p, procs);
      if (active === name) showNeighbour(projects.indexOf(p));
    } catch (e) {
      log(`${name}: could not stop it: ${e && e.message || e}`);
    } finally {
      stopping.delete(name);
      sendStatus();
    }
  });

  // The settings form of one project was saved.
  ipcMain.on('project-settings', (_e, name, wanted) => {
    const p = projects.find(q => q.name === name);
    const { alwaysActive, amount, unit } = wanted || {};
    if (!p || typeof alwaysActive !== 'boolean' || !Number.isFinite(amount) || amount <= 0 || !Object.hasOwn(UNIT_MS, unit)) return;
    p.alwaysActive = alwaysActive;
    p.stopAfter = { amount, unit };
    saveProjects();
    // "Always active" starts now, not at the next launch. Opened behind the
    // project on screen: a new view lands on top, so put that one back.
    if (alwaysActive && !views.has(name)) {
      addView(p);
      layout();
      if (views.has(active)) win.contentView.addChildView(views.get(active));
    }
    sendStatus();
  });

  // "x" on a project: take it out of the app. Stops its Claude and closes its
  // view. The project's folder and files are never touched.
  ipcMain.on('remove-project', async (_e, name) => {
    const project = projects.find(p => p.name === name);
    if (!project) return;
    const answer = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Cancel', 'Remove'], defaultId: 0, cancelId: 0,
      message: `Remove "${name}" from Roundhouse?`,
      detail: 'This stops its Claude session and closes its view. Nothing in the project folder is changed or deleted, and its conversation can be resumed if you add the folder again.',
    });
    if (answer.response === 0) return;

    const procs = await projectProcesses(runtimeDir, projectId(project.path));
    const i = projects.indexOf(project); // only now: the list may have changed during the waits above
    if (i < 0) return;
    closeProject(project, procs);
    tracker.remove(name); // before the list changes: the sidebar looks up every tracked project in it
    projects.splice(i, 1);
    saveProjects();
    writeProjectMap();

    if (active === name) showNeighbour(i);
  });

  // "+ Add project": pick a folder, save it to the project list, open it as a
  // new project view and show it. Our extension then starts Claude in it.
  ipcMain.on('add-project', async () => {
    const pick = await dialog.showOpenDialog(win, { title: 'Add project: choose its base folder', properties: ['openDirectory'] });
    if (pick.canceled || !pick.filePaths.length) return;
    // realpath gives the folder's true on-disk capitalisation, so one folder is
    // always stored one way. (Claude Code keeps separate memory for "Code" and
    // "code"; storing a single spelling prevents that split.)
    const dir = fs.realpathSync.native(pick.filePaths[0]).replace(/\\/g, '/');

    // Already a project: just switch to it.
    const existing = projects.find(p => projectId(p.path) === projectId(dir));
    if (existing) return show(existing.name);

    // Inside another project, or containing one: two Claudes would work on the
    // same files without knowing about each other. Allowed, but ask first.
    const within = (child, parent) => (child.toLowerCase() + '/').startsWith(parent.toLowerCase().replace(/\\/g, '/') + '/');
    const overlap = projects.find(p => within(dir, p.path) || within(p.path.replace(/\\/g, '/'), dir));
    if (overlap) {
      const answer = await dialog.showMessageBox(win, {
        type: 'warning', buttons: ['Cancel', 'Add anyway'], defaultId: 0, cancelId: 0,
        message: `This folder overlaps with the project "${overlap.name}".`,
        detail: 'Each would get its own Claude, and both would work on the same files without knowing about each other.',
      });
      if (answer.response === 0) return;
    }

    // Name = the folder's own name; if that is taken, include its parent
    // folder (e.g. "python/legibl") so every entry stays distinct.
    let name = path.basename(dir);
    const taken = n => projects.some(p => p.name === n);
    if (taken(name)) name = `${path.basename(path.dirname(dir))}/${name}`;
    if (taken(name)) return dialog.showMessageBox(win, { type: 'error', message: `A project named "${name}" already exists.` });

    const project = { name, path: dir };
    projects.push(project);
    saveProjects();
    writeProjectMap(); // before the view loads: the extension reads it on start
    addView(project);
    layout();
    tracker.add(project);
    show(name);
  });
  // Show the first project that is open anyway, rather than starting another one.
  if (projects.length) show((projects.find(isAlwaysActive) || projects[0]).name);

  // Closing the app stops every project's Claude. Conversations resume on the
  // next launch, but a reply being written right now would be cut off, so ask
  // first if any Claude is in the middle of working, or has background work running.
  // Background work is counted by itself, because a project can show something
  // more important (an error, a question) while its shells are still running.
  const isBusy = p => p.state === 'working' || p.state === 'compacting' || p.bg.shells + p.bg.agents + p.bg.others > 0;
  let closeConfirmed = false;
  win.on('close', event => {
    const busy = status.filter(isBusy).map(p => p.name);
    if (closeConfirmed || !busy.length) return;
    event.preventDefault();
    dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Keep open', 'Close anyway'], defaultId: 0, cancelId: 0,
      message: `Claude is still working in: ${busy.join(', ')}`,
      detail: 'Closing stops every project\'s Claude. Conversations are resumed next time you open the app, but work in progress is interrupted.',
    }).then(answer => { if (answer.response === 1) { closeConfirmed = true; win.close(); } });
  });

  // --- Keep the VS Code server alive. ---
  // If the server dies while the app is open, every project view freezes and
  // nothing says why. Seen 2026-12-11 and 2026-12-21, both times when VS Code
  // updated itself. On 12-21 the port even stayed open: the server's helpers
  // had inherited its listening socket, so connections were accepted and never
  // answered. So "alive" means "answers a request", not "process exists".
  //
  // Restarting stops every project's Claude (a new server starts new ones,
  // which resume their conversations). The old Claudes may still be running
  // behind the dead server, and their state reaches the sidebar through files,
  // not the server, so we can still see if any is busy. If one is, ask first.
  let failedChecks = 0;
  let restarting = false;
  let asked = false; // asked about this outage already; don't ask again every check

  const restartServer = async () => {
    if (restarting) return;
    restarting = true;
    log('VS Code server not answering: restarting it');
    try {
      server.stop(); // also ends the old Claudes, so no project ever gets two
      server = await startServer(runtimeDir, shimDir);
      // New server, new secret: reload every view. Claudes start again only in
      // views that are drawn, so draw them all until each reports in (see `started`).
      started.clear();
      tracker.reset(); // the stopped Claudes never said they ended; show them as not running
      for (const p of projects) if (views.has(p.name)) views.get(p.name).webContents.loadURL(viewUrl(p));
      if (active) show(active);
      failedChecks = 0;
      asked = false;
      log('VS Code server restarted');
    } catch (e) {
      log(`VS Code server restart failed: ${e && e.message || e}`); // the next check tries again
    }
    restarting = false;
  };

  const checkServer = async () => {
    // Any HTTP answer means it is up. Without the secret it answers 403.
    const answered = (await probeStatus(`${server.origin}/`)) !== 0;
    failedChecks = answered ? 0 : failedChecks + 1;
    if (answered) asked = false;
    if (failedChecks >= config.serverFailedChecks && !restarting) {
      const busy = status.filter(isBusy).map(p => p.name);
      if (!busy.length) await restartServer();
      else if (!asked) {
        asked = true;
        // Not awaited: checks carry on meanwhile, and if the busy Claudes
        // finish first, the server is restarted without waiting for an answer.
        dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Wait for them to finish', 'Restart now'], defaultId: 0, cancelId: 0,
          message: 'The VS Code server has stopped answering, so the project views can\'t be used.',
          detail: `This usually means VS Code just updated itself. Restarting the server restarts every project's Claude (conversations are resumed), but Claude is still working in: ${busy.join(', ')}. If you wait, the server restarts as soon as they finish.`,
        }).then(answer => { if (answer.response === 1 && failedChecks >= config.serverFailedChecks) restartServer(); });
      }
    }
    setTimeout(checkServer, config.serverCheckMs); // next check only after this one finished, so checks never pile up
  };
  setTimeout(checkServer, config.serverCheckMs);

  // Closing the window ends the app, which stops the server (see before-quit).
  win.on('closed', () => app.quit());

  // Diagnostics only: keep a fresh screenshot of the sidebar and of the
  // project view on screen, without changing which project is shown.
  if (process.env.PROJECT_SHELL_SHOTS) {
    fs.mkdirSync(process.env.PROJECT_SHELL_SHOTS, { recursive: true });
    const save = async (name, wc) => {
      try { fs.writeFileSync(path.join(process.env.PROJECT_SHELL_SHOTS, name), (await wc.capturePage()).toPNG()); }
      catch (e) { console.log('screenshot failed', name, e.message); }
    };
    setInterval(() => {
      save('sidebar.png', sidebar.webContents);
      if (active) save('view.png', views.get(active).webContents);
    }, 5000);
  }
});

// The server can open terminals, so it must never outlive the app. This also
// ends every project's Claude session (they can be resumed with `claude --continue`).
app.on('before-quit', () => { if (server) server.stop(); });
