// Draws the project list and reports clicks. `window.shell` is the small API
// from sidebar-preload.js; this page can do nothing else.
const list = document.getElementById('list');

// How each state from app/status.js is shown.
const STATES = {
  working:    ['🔵', 'Working'],
  question:   ['🟠', 'Has a question'],
  permission: ['🔴', 'Needs permission'],
  done:       ['🟢', 'Done'],
  idle:       ['⚪', 'Idle'],
  stopped:    ['⚫', 'Not running'],
  starting:   ['⚪', 'Starting…'],
  prompt:     ['🟠', 'Waiting at a startup prompt'], // e.g. folder trust, or a new MCP server to approve
  interrupted: ['🟡', 'Interrupted'],  // you stopped the reply
  compacting: ['🔵', 'Compacting'],
  error:      ['❌', ''], // the reply ended with an error; the text comes from ERRORS
  background: ['🟣', ''], // reply finished, background work still running; the text is built by backgroundText
};

// Claude Code's error names in plain words. Any other name: "Stopped by an error".
const ERRORS = {
  rate_limit: 'usage limit', max_output_tokens: 'reply too long', model_not_found: 'model unavailable', server_error: 'server problem',
  authentication_failed: 'sign-in problem', oauth_org_not_allowed: 'sign-in problem', cloud_credential_error: 'sign-in problem',
  billing_error: 'billing problem', account_on_hold: 'account on hold',
};

// { shells: 1, agents: 2, others: 0 } -> "1 shell, 2 agents running"
function backgroundText(bg) {
  const count = (n, word) => n ? [`${n} ${word}${n === 1 ? '' : 's'}`] : [];
  return [...count(bg.shells, 'shell'), ...count(bg.agents, 'agent'), ...count(bg.others, 'other task')].join(', ') + ' running';
}

// What Claude is doing, in words.
function stateText(p) {
  if (p.state === 'background') return backgroundText(p.bg);
  if (p.state === 'error') return ERRORS[p.error] ? `Stopped: ${ERRORS[p.error]}` : 'Stopped by an error';
  if (p.stopping) return 'Stopping…';
  if (!p.open) return 'Not running · click to open';
  const label = (STATES[p.state] || STATES.stopped)[1];
  // Finished, but Claude has set itself a time to continue.
  if (p.wakeups && (p.state === 'done' || p.state === 'idle')) return `${label} · ${p.wakeups} wake-up${p.wakeups === 1 ? '' : 's'} set`;
  return label;
}

let projects = []; // latest status snapshot from the main process
let active = null; // name of the project on screen
let usage = [];    // plan usage left for the whole account: [{ key, left, resetsAt }]

// 45 -> "45s", 130 -> "2m", 3700 -> "1h 1m"
function elapsed(since) {
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// "main* ↑7 ↓3": branch, * if there are uncommitted changes, then how many
// commits you are ahead of (↑) and behind (↓) the remote. Zero counts are left out.
function gitText(g) {
  return g.branch + (g.dirty ? '*' : '') + (g.ahead ? ` ↑${g.ahead}` : '') + (g.behind ? ` ↓${g.behind}` : '');
}

// Small helper: an element with a class and text. textContent (never
// innerHTML), so a project or branch name can never inject markup.
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// --- Drag a project up or down to reorder the list. ---
let dragging = null; // name of the project being dragged, or null

// Is the mouse in the lower half of this entry? (Then the dragged project
// would be dropped after it; otherwise before it.)
function inLowerHalf(event, box) {
  const r = box.getBoundingClientRect();
  return event.clientY > r.top + r.height / 2;
}

function clearDropMarks() {
  for (const b of list.children) b.classList.remove('drop-before', 'drop-after');
}

function makeDraggable(box, name) {
  box.draggable = true;
  box.addEventListener('dragstart', e => {
    dragging = name;
    e.dataTransfer.effectAllowed = 'move';
    box.classList.add('dragging');
  });
  box.addEventListener('dragover', e => {
    if (!dragging || dragging === name) return;
    e.preventDefault(); // tells the browser "dropping here is allowed"
    clearDropMarks();
    box.classList.add(inLowerHalf(e, box) ? 'drop-after' : 'drop-before'); // line showing where it will land
  });
  box.addEventListener('drop', e => {
    if (!dragging || dragging === name) return;
    e.preventDefault();
    // New order: take the dragged project out, then put it back before or
    // after the entry it was dropped on.
    const names = projects.map(p => p.name).filter(n => n !== dragging);
    names.splice(names.indexOf(name) + (inLowerHalf(e, box) ? 1 : 0), 0, dragging);
    window.shell.reorder(names); // main process saves it and sends back the list in the new order
  });
  // Fires however the drag ends (dropped, cancelled with Esc, released outside).
  box.addEventListener('dragend', () => { dragging = null; render(); });
}

function render() {
  // The list is rebuilt from scratch on every redraw (once a second). Doing
  // that mid-drag would destroy the entry being dragged and cancel the drag.
  if (dragging) return;
  list.replaceChildren(...projects.map(p => {
    const box = el('div', 'project' + (p.name === active ? ' active' : ''));
    box.addEventListener('click', () => window.shell.switchTo(p.name));
    makeDraggable(box, p.name);

    // Line 1: name, RC badge (only when Remote Control is on), git branch
    // ("*" = uncommitted changes; nothing shown if the folder isn't a git repo).
    const l1 = el('div', 'line');
    l1.append(el('span', 'name grow', p.name));
    if (p.rc) l1.append(el('span', 'rc', 'RC'));
    if (p.branch) l1.append(el('span', 'branch', gitText(p)));
    // Stop, settings and remove buttons: only visible while the mouse is over the entry (see CSS).
    if (p.open) {
      const stop = el('span', 'stop', '■');
      stop.title = `Stop ${p.name} and free its memory (the conversation resumes when you click the project again)`;
      stop.addEventListener('click', e => { e.stopPropagation(); window.shell.stopProject(p.name); });
      l1.append(stop);
    }
    const gear = el('span', 'settings', '⚙');
    gear.title = `Settings for ${p.name}`;
    gear.addEventListener('click', e => { e.stopPropagation(); openSettings(p); });
    l1.append(gear);
    const x = el('span', 'remove', '×');
    x.title = `Remove ${p.name} from the app (the folder is not touched)`;
    x.addEventListener('click', e => {
      e.stopPropagation(); // don't also switch to the project being removed
      window.shell.removeProject(p.name);
    });
    l1.append(x);

    // Line 2: what Claude is doing, and for how long.
    const [icon] = STATES[p.state] || STATES.stopped;
    const l2 = el('div', 'line');
    l2.append(el('span', 'grow', `${icon} ${stateText(p)}`));
    if (p.state !== 'stopped') l2.append(el('span', 'elapsed', elapsed(p.since)));

    // Line 3: model and its effort level, context left, session cost. Each part appears once
    // Claude Code has reported it (context is unknown before the first reply).
    const parts = [];
    if (p.model) parts.push(p.effort ? `${p.model} ${p.effort}` : p.model); // e.g. "Opus 5.6 max"
    if (p.ctx !== null && p.ctx !== undefined) parts.push(`ctx ${Math.round(p.ctx)}%`);
    if (p.cost !== null && p.cost !== undefined) parts.push(`$${p.cost.toFixed(2)}`);
    const l3 = el('div', 'line detail');
    l3.append(el('span', 'grow', parts.join(' · ') || ' ')); // non-breaking space keeps the line's height when empty

    box.append(l1);
    // The session's name, unless it only repeats the project's.
    if (p.session && p.session !== p.name && p.state !== 'stopped') {
      const line = el('div', 'line detail');
      const name = el('span', 'grow', p.session);
      name.title = p.session; // long names are cut off: hover to read it all
      line.append(name);
      box.append(line);
    }
    box.append(l2, l3);
    // A folder of repos (not a repo itself): one extra line per repo inside it.
    for (const r of p.repos || []) {
      const line = el('div', 'line detail');
      line.append(el('span', 'grow', r.name), el('span', 'branch', gitText(r)));
      box.append(line);
    }
    return box;
  }));
}

// --- One project's settings: always active, or stopped after a time without use. ---
// A dialog, not part of the entry: the list is rebuilt every second, which
// would take the cursor out of the number box while you type.
const byId = id => document.getElementById(id);
const settings = byId('settings');
let settingsFor = null; // the project the form is open for

function showSettingsHelp() {
  const always = byId('always').checked;
  byId('amount').disabled = byId('unit').disabled = always;
  byId('settings-help').textContent = always
    ? 'Opens with Roundhouse and keeps running.'
    : 'Opens when you click it. Stops after this long off screen with nothing running. Your conversation resumes next time. Remote Control works only while it is running.';
}

function openSettings(p) {
  settingsFor = p;
  byId('settings-name').textContent = p.name;
  byId('always').checked = p.alwaysActive;
  byId('amount').value = p.stopAfter.amount;
  byId('unit').value = p.stopAfter.unit;
  showSettingsHelp();
  settings.returnValue = ''; // Esc leaves this as it was, and must not count as a second Save
  settings.showModal();
}
byId('always').addEventListener('change', showSettingsHelp);
settings.addEventListener('close', () => {
  if (settings.returnValue !== 'save') return;
  window.shell.saveSettings(settingsFor.name, {
    alwaysActive: byId('always').checked,
    amount: Number(byId('amount').value) || settingsFor.stopAfter.amount, // the box may be empty while "Always active" is ticked
    unit: byId('unit').value,
  });
});

// Names for the usage windows Claude Code reports. A window not listed here
// (a new kind of limit) is shown under its own name, e.g. "seven day opus".
const WINDOWS = { five_hour: '5-hour', seven_day: 'Week' };

// When a limit resets: "3:10 PM" if that is today, otherwise "Tue 7:00 PM".
function resetText(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = d.toDateString() === new Date().toDateString();
  return today ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

// The usage block under the list: one line per limit, e.g.
//   5-hour · 52% left            resets 3:10 PM
// Shows nothing when no limits are known (no Claude has replied yet, or
// Claude Code is signed in with an API key, which has no plan limits).
function renderUsage() {
  const box = document.getElementById('usage');
  // A limit whose reset time has just passed is stale until the app sends new numbers.
  const current = usage.filter(u => u.resetsAt > Date.now());
  box.replaceChildren(...(current.length ? [el('h1', '', 'Claude usage')] : []), ...current.map(u => {
    const line = el('div', 'line detail');
    const name = WINDOWS[u.key] || u.key.replace(/_/g, ' ');
    line.append(el('span', 'grow', `${name} · ${Math.round(u.left)}% left`), el('span', '', `resets ${resetText(u.resetsAt)}`));
    return line;
  }));
}

// Colours from VS Code's current theme, as { bg: '#...', fg: '#...', ... }.
// Each one fills the CSS variable of the same name in sidebar.html. A colour
// the theme doesn't define is skipped, leaving that variable's default.
function applyTheme(colours) {
  for (const [name, value] of Object.entries(colours || {})) {
    if (value) document.documentElement.style.setProperty(`--${name}`, value);
  }
}

window.shell.getProjects().then(r => { projects = r.status; usage = r.usage || []; active = r.active; applyTheme(r.theme); render(); renderUsage(); });
window.shell.onTheme(applyTheme);
window.shell.onStatus((snapshot, newUsage) => { projects = snapshot; usage = newUsage || []; render(); renderUsage(); });
// The main process confirms each switch, so the highlight always matches
// the view that is really showing.
window.shell.onActive(name => { active = name; render(); });
// The folder picker and everything after it happen in the main process.
document.getElementById('add').addEventListener('click', () => window.shell.addProject());
// Redraw once a second so the elapsed times keep counting.
setInterval(render, 1000);
