// Works out what the sidebar shows for each project:
//   state + since   from Claude Code hook events      (<id>.events.jsonl)
//   model/effort/ctx/cost  from the status line data  (<id>.status.json)
//   Remote Control  from Claude Code's own list of running sessions
//   background work from hook events, and the session's transcript file in between
//   branch + dirty  from git
// The first two are written by hooks/report.js.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { projectId } = require('./ids');
const { claudeDir } = require('./paths');
const config = require('./config');

// States, as shown in the sidebar.
//   stopped     Not running        idle      Idle (waiting for you)
//   working     Working            done      Done (reply finished)
//   question    Has a question     permission  Needs permission
//   starting    Starting...        prompt    Waiting at a startup prompt
//   error       Stopped by an error            interrupted  You stopped the reply
//   compacting  Compacting the conversation
//   background  N shells / agents running (reply finished, background work still going)
// ("prompt" and "background" are not stored: they are worked out in publish.)
const fresh = () => ({
  state: 'stopped', since: Date.now(),
  model: null, effort: null, ctx: null, cost: null,
  rc: false,
  name: null,        // the session's name, if it has one
  error: null,       // in state 'error': which kind, e.g. 'rate_limit'
  wakeups: 0,        // times Claude has scheduled itself to wake up again
  beforeCompact: null, // { state, since } to go back to when compacting is done
  tasks: {},         // background work Claude started that is still running: { taskId: 'shell' | 'agent' | 'other' }; see applyTaskLine
  limits: null,      // your plan's usage limits, as this project's Claude last reported them; see accountUsage
  branch: null, dirty: false, ahead: 0, behind: 0, // the project folder's own git repo, if it is one
  repos: [],         // otherwise: git repos one level down, [{ name, branch, dirty, ahead, behind }]
  apiMs: 0,          // total time Claude has spent calling the model so far
  apiMsAtWait: null, // that value at the moment Claude started waiting on you
  transcript: null,  // path of the current session's transcript file
  session: null,     // id of the current session (used to resume it next launch)
  sessionSeq: 0,     // counts session starts, so the tracker notices a new one
  transcriptFrom: 0, // transcript size when the session started: read only past this
});

// Change state; `since` restarts only on a real change, so repeated events
// (e.g. a second idle notification) don't reset the elapsed time.
function setState(s, state) {
  if (s.state === state) return;
  s.state = state;
  s.since = Date.now();
  // Remember how much model time had been used when we started waiting; see applyStatus.
  s.apiMsAtWait = (state === 'permission' || state === 'question') ? s.apiMs : null;
}

// Compacting ended, or was cancelled: carry on as before, elapsed time included.
function endCompact(s) {
  if (s.state !== 'compacting') return;
  setState(s, s.beforeCompact.state);
  s.since = s.beforeCompact.since;
}

// Claude Code's task type -> what the sidebar counts it as.
const TASK_KINDS = { shell: 'shell', subagent: 'agent', teammate: 'agent' }; // the rest (monitor, workflow, ...) are 'other'

// One hook event -> new state. Pure logic (no files), so it is easy to test.
function applyEvent(s, ev) {
  if (ev.transcript_path) s.transcript = ev.transcript_path;
  if (ev.session_id) s.session = ev.session_id;
  switch (ev.e) {
    // Written by our extension the moment it types `claude` into the terminal.
    // Claude itself reports nothing until its session begins, and it can sit
    // at a prompt before that (seen: "New MCP server found in this project",
    // which left the project showing "Not running" while Claude waited).
    // Only from "not running": if this note is read after Claude has already
    // reported in, it must not push the state backwards.
    case 'Launch': if (s.state === 'stopped') setState(s, 'starting'); break;
    case 'SessionStart':
      // Compacting reports a session start too, but it is the same Claude carrying
      // on: it may be in the middle of a reply, and its background work still runs.
      if (ev.source === 'compact') break;
      setState(s, 'idle');
      s.tasks = {};                 // background work and wake-ups die with the session that started them
      s.wakeups = 0;
      s.sessionSeq += 1;
      s.transcriptFrom = ev.transcript_size || 0;
      if (!s.model && ev.model) s.model = ev.model; // model id, until the status line gives the display name
      break;
    case 'UserPromptSubmit': setState(s, 'working'); break;
    case 'PreToolUse':  if (ev.tool_name === 'AskUserQuestion') setState(s, 'question'); break;
    case 'PostToolUse': if (ev.tool_name === 'AskUserQuestion') setState(s, 'working'); break;
    // Sent the moment Claude asks. It is also sent for a question dialog, which
    // has its own, more exact label.
    case 'PermissionRequest': setState(s, ev.tool_name === 'AskUserQuestion' ? 'question' : 'permission'); break;
    case 'Notification': {
      // Claude Code labels notifications with a type; older versions only had
      // the message text, so fall back to reading that.
      const type = ev.notification_type || '';
      const msg = ev.message || '';
      if (type === 'permission_prompt' || /permission/i.test(msg)) {
        // Claude Code sends this same "needs your permission" notice a few
        // seconds after showing a QUESTION dialog too. If we already know
        // Claude is asking a question, that is the more exact label: keep it.
        if (s.state !== 'question') setState(s, 'permission');
      }
      // "Idle" means: finished a while ago and still waiting for you. Only
      // relabel a finished reply; never hide a question, permission request or error.
      else if ((type === 'idle_prompt' || /waiting for your input/i.test(msg)) && s.state === 'done') setState(s, 'idle');
      break;
    }
    case 'Stop':
      setState(s, 'done');
      // Claude Code's own list of what is still running, so it replaces ours.
      // Absent if Claude Code couldn't get at it: then keep what we have.
      if (ev.background_tasks) s.tasks = Object.fromEntries(ev.background_tasks.map(t => [t.id, TASK_KINDS[t.type] || 'other']));
      if (ev.wakeups !== undefined) s.wakeups = ev.wakeups;
      break;
    case 'StopFailure': setState(s, 'error'); s.error = ev.error; break; // instead of Stop
    case 'Interrupt': setState(s, 'interrupted'); break;                 // instead of Stop
    case 'PreCompact':
      if (s.state !== 'compacting') s.beforeCompact = { state: s.state, since: s.since };
      setState(s, 'compacting');
      break;
    case 'PostCompact': endCompact(s); break;
    case 'SessionEnd': setState(s, 'stopped'); s.tasks = {}; s.wakeups = 0; break;
  }
}

// What Claude Code itself says the session is doing ('busy', 'waiting', 'idle',
// ...; from runningSessions), used only for two changes no hook reports:
//   - you approved a permission request or answered a question. Without this a
//     long command you approved would show "Needs permission" until it ended;
//   - you cancelled compacting with Esc.
function applySessionStatus(s, status) {
  // This and the hook event come from two different places, so right after a
  // change the status may still be the old one. Give it a moment to settle.
  if (Date.now() - s.since < config.statusSettleMs) return;
  if (status === 'busy' && (s.state === 'permission' || s.state === 'question')) setState(s, 'working');
  if (status === 'idle') endCompact(s);
}

// Background work, read from one line of the session transcript.
//
// Claude can start a shell command or a helper agent "in the background" and
// finish its reply while that keeps running ("1 shell still running" in the
// terminal). The Stop hook lists what is running at the end of each reply; the
// transcript covers the rest (a task ending later, a reply you interrupted).
// Claude Code records three things there (its internal format; if it changes, the
// count simply stops showing):
//
//   started   the tool result of the command or agent carries the task's id:
//             { toolUseResult: { backgroundTaskId } } for a shell,
//             { toolUseResult: { isAsync: true, agentId } } for an agent
//   ended     Claude Code queues a note for Claude, as
//             { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>
//               <task-id>ID</task-id> ... <status>completed|failed|killed</status> ...' }
//   stopped   Claude stopped it itself: { toolUseResult: { task_id, message: 'Successfully stopped task: ...' } }
function applyTaskLine(s, line) {
  // Cheap skip: transcripts are large and nearly every line is something else.
  if (!line.includes('"backgroundTaskId"') && !line.includes('"isAsync"') && !line.includes('<task-notification>') && !line.includes('Successfully stopped task')) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  const r = o.toolUseResult;
  if (o.type === 'user' && r && typeof r === 'object') {
    if (r.backgroundTaskId) s.tasks[r.backgroundTaskId] = 'shell';
    else if (r.isAsync && r.agentId) s.tasks[r.agentId] = 'agent';
    else if (r.task_id && String(r.message).startsWith('Successfully stopped task')) delete s.tasks[r.task_id];
  } else if (o.type === 'queue-operation' && o.operation === 'enqueue') {
    // The text between an opening and closing tag, e.g. between <status> and
    // </status>; undefined if the tag is not there.
    const text = String(o.content);
    const tag = name => text.split(`<${name}>`)[1]?.split(`</${name}>`)[0];
    if (text.includes('<task-notification>') && tag('task-id') && tag('status') !== 'running') delete s.tasks[tag('task-id')];
  }
}

// Latest status line data -> model, context left, cost.
function applyStatus(s, st) {
  if (st.transcript_path) s.transcript = st.transcript_path;
  if (st.session_id) s.session = st.session_id;
  if (st.model && st.model.display_name) s.model = st.model.display_name;
  s.name = st.session_name || null;
  s.effort = (st.effort && st.effort.level) || null; // absent when the model has no effort setting
  s.ctx = st.context_window ? st.context_window.remaining_percentage : null; // % of context left; null before first reply
  s.cost = st.cost ? st.cost.total_cost_usd : null;
  s.apiMs = (st.cost && st.cost.total_api_duration_ms) || 0;
  s.limits = st.rate_limits || null; // absent when Claude Code is signed in with an API key instead of a plan
  // No hook fires when you approve a permission request. But once you do,
  // Claude calls the model again and its model time goes up. So: if we are
  // waiting on you and model time has grown since the wait began, Claude is
  // working again.
  if (s.apiMsAtWait !== null && s.apiMs > s.apiMsAtWait) setState(s, 'working');
  // Status line data only exists while a session runs.
  if (s.state === 'stopped') setState(s, 'idle');
}

// How much of your Claude plan's usage is left, for the whole account.
//
// The limits belong to your account, not to a project, but each Claude only
// reports them as of ITS last reply. So a Claude that has sat idle for hours
// still reports the numbers from back then. Taking "the newest report" would
// not fix that (an idle Claude can refresh its status line without learning
// anything new), so the freshest figure is picked from the numbers themselves:
//
//   - a window whose reset time has passed is over: that report is ignored;
//   - of the rest, the latest reset time is the window running now;
//   - within one window usage only ever grows, so the highest "used" is the
//     most recent knowledge.
//
// limitsList: each project's `rate_limits` as Claude Code reports it, e.g.
//   { five_hour: { used_percentage: 48, resets_at: 1796495400 }, seven_day: {...} }
//   (resets_at is in SECONDS since 1970; nowMs and the result use milliseconds).
// Returns one entry per window that is currently known, soonest reset first:
//   [{ key: 'five_hour', left: 52, resetsAt: 1796495400000 }, ...]
// A window nobody has reported since its reset is left out: nothing is known.
function accountUsage(limitsList, nowMs) {
  const best = {};
  for (const limits of limitsList) {
    for (const [key, w] of Object.entries(limits || {})) {
      if (!w || typeof w.used_percentage !== 'number' || !(w.resets_at * 1000 > nowMs)) continue;
      const b = best[key];
      if (!b || w.resets_at > b.resets_at || (w.resets_at === b.resets_at && w.used_percentage > b.used_percentage)) best[key] = w;
    }
  }
  return Object.entries(best)
    .map(([key, w]) => ({ key, left: 100 - w.used_percentage, resetsAt: w.resets_at * 1000 }))
    .sort((a, b) => a.resetsAt - b.resetsAt);
}

// The sessions running right now: Map of session id -> { rc, status }, where rc
// is whether Remote Control is on and status is what the session is doing.
//
// Claude Code keeps one small file per running session, sessions/<pid>.json in
// its own folder. Its `bridgeSessionId` is set within a second of Remote
// Control connecting and becomes null when it disconnects. This is not a
// documented format: if it changes, RC simply stops showing.
//
// Why not something else for Remote Control (all tried on a real session, 2026-12-24):
//   - The transcript's "/remote-control is active" line is NOT written when a
//     resumed session reconnects by itself, so the badge was missing for those.
//   - CLAUDE_CODE_BRIDGE_SESSION_ID, the documented way, only reaches programs
//     Claude Code starts (hooks, status line). None is started when Remote
//     Control goes on or off, so an idle session would show the old state.
function runningSessions() {
  const dir = path.join(claudeDir, 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')); } catch { /* no session has run yet */ }
  const running = new Map();
  for (const name of names) {
    try {
      const f = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      // A Claude that was force-ended leaves its file behind, never updated again.
      // Signal 0 stops nothing: it only checks that the process exists, and
      // throws if it does not (which lands in the catch below).
      process.kill(f.pid, 0);
      running.set(f.sessionId, { rc: Boolean(f.bridgeSessionId), status: f.status });
    } catch { /* process gone, or the file was caught mid-write: read again next time */ }
  }
  return running;
}

// Reads whatever was appended to a file since the last call and returns the
// complete new lines. Keeps a partial last line for next time, so a line that
// is still being written is never parsed half-done.
//
// startAt: byte position to begin reading from when a file is first opened
// (0 = from the beginning). Used to skip the old history of a resumed
// conversation, whose transcript can be huge (186 MB seen).
function makeTail(startAt = 0) {
  let file = null, offset = 0, rest = '';
  return function readNew(p) {
    let size;
    try { size = fs.statSync(p).size; } catch { return []; } // not created yet
    if (p !== file) { file = p; rest = ''; offset = Math.min(startAt, size); } // different file: start over
    if (size < offset) { offset = 0; rest = ''; }            // file was replaced
    if (size === offset) return [];
    const buf = Buffer.alloc(size - offset);
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
    offset = size;
    const lines = (rest + buf.toString('utf8')).split('\n');
    rest = lines.pop(); // '' if the data ended with a newline, else the partial line
    return lines.filter(Boolean);
  };
}

// Reads one folder's git state. Resolves with { branch, dirty, ahead, behind },
// or null if the folder is not a git repo (or git is not installed).
// --no-optional-locks stops this background check from taking git's lock and
// tripping up a git command you (or Claude) run at the same moment.
function readGit(dir) {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain=v1', '--branch'],
      { timeout: 10000, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        const lines = out.split('\n').filter(Boolean);
        // First line looks like "## main...origin/main [ahead 1, behind 2]",
        // "## No commits yet on main" or "## HEAD (no branch)".
        const head = lines[0].replace(/^## /, '').replace(/^No commits yet on /, '');
        const ahead = /ahead (\d+)/.exec(lines[0]);   // commits you have that the remote doesn't
        const behind = /behind (\d+)/.exec(lines[0]); // commits the remote has that you don't
        resolve({
          branch: head.split('...')[0].split(' ')[0],
          dirty: lines.length > 1, // any line after the first is a changed or new file
          ahead: ahead ? Number(ahead[1]) : 0,
          behind: behind ? Number(behind[1]) : 0,
        });
      });
  });
}

// Git state for a project: its own repo if the folder is one; otherwise the
// repos directly inside it (a "folder of projects" such as one holding an app,
// its website and its docs as separate repos).
async function readProjectGit(dir) {
  const own = await readGit(dir);
  if (own) return { own, repos: [] };
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(dir, d.name, '.git')))
      .map(d => d.name);
  } catch { /* folder unreadable or gone */ }
  const repos = [];
  for (const name of names) { // one at a time: gentler on the disk than all at once
    const g = await readGit(path.join(dir, name));
    if (g) repos.push({ name, ...g });
  }
  return { own: null, repos };
}

// Starts tracking. `projects` = [{ name, path }]; `onChange(snapshot)` is
// called with the full list whenever anything shown in the sidebar changes.
function startTracker({ runtimeDir, projects, onChange }) {
  const eventsDir = path.join(runtimeDir, 'events');
  // Records from the last run describe Claudes that no longer exist (closing
  // the app stops them all). Start clean. This folder holds only our own files.
  fs.rmSync(eventsDir, { recursive: true, force: true });
  fs.mkdirSync(eventsDir, { recursive: true });

  const track = p => {
    const id = projectId(p.path);
    return {
      id, name: p.name, dir: p.path, s: fresh(),
      eventsFile: path.join(eventsDir, `${id}.events.jsonl`),
      statusFile: path.join(eventsDir, `${id}.status.json`),
      tailEvents: makeTail(), tailTranscript: makeTail(), seqSeen: 0,
      statusMtime: 0, gitBusy: false,
    };
  };
  const tracked = projects.map(track);

  // Each project's most recent conversation, kept across launches so our
  // extension can start Claude with `--resume` and pick up where you left off.
  // Loaded first, so projects that haven't reported yet keep their saved entry.
  const sessionsFile = path.join(runtimeDir, 'sessions.json');
  let sessions = {};
  try { sessions = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')); } catch {}
  const saveSessions = () => {
    let changed = false;
    for (const t of tracked) {
      if (!t.s.session || !t.s.transcript) continue;
      const old = sessions[t.id];
      if (old && old.session === t.s.session && old.transcript === t.s.transcript) continue;
      sessions[t.id] = { name: t.name, session: t.s.session, transcript: t.s.transcript };
      changed = true;
    }
    if (changed) fs.writeFileSync(sessionsFile, JSON.stringify(sessions, null, 2));
  };

  let last = '';
  const publish = () => {
    saveSessions();
    const now = Date.now();
    // How many background shells and agents a project's Claude still has running.
    const running = s => {
      const kinds = Object.values(s.tasks);
      const count = kind => kinds.filter(k => k === kind).length;
      return { shells: count('shell'), agents: count('agent'), others: count('other') };
    };
    const shown = s => {
      // Started but no session after a while = waiting on you at a startup prompt.
      if (s.state === 'starting' && now - s.since > config.startupPromptMs) return 'prompt';
      // The reply is finished, but work it started is still going: say so
      // instead of "Done" / "Idle". A question, permission request or error still wins.
      if (['done', 'idle', 'interrupted'].includes(s.state) && Object.keys(s.tasks).length) return 'background';
      return s.state;
    };
    const snapshot = tracked.map(t => ({
      name: t.name, session: t.s.name,
      state: shown(t.s), bg: running(t.s), error: t.s.error, wakeups: t.s.wakeups,
      since: t.s.since, model: t.s.model, effort: t.s.effort,
      ctx: t.s.ctx, cost: t.s.cost, rc: t.s.rc,
      branch: t.s.branch, dirty: t.s.dirty, ahead: t.s.ahead, behind: t.s.behind, repos: t.s.repos,
    }));
    const usage = accountUsage(tracked.map(t => t.s.limits), now);
    const json = JSON.stringify([snapshot, usage]);
    if (json !== last) { last = json; onChange(snapshot, usage); } // only when something visible changed
  };

  // Hook events and status line data: checked twice a second. Plain polling of
  // a few small files is cheap and, unlike file-change notifications on
  // Windows, never misses or duplicates an update.
  const pollReports = () => {
    for (const t of tracked) {
      for (const line of t.tailEvents(t.eventsFile)) {
        try {
          const ev = JSON.parse(line);
          // Stop carries the full list of running tasks. Catch up on the transcript
          // first, or its older lines would be added on top of that list later.
          if (ev.e === 'Stop') readTranscript(t);
          applyEvent(t.s, ev);
        } catch { /* skip a damaged line */ }
      }
      try {
        const m = fs.statSync(t.statusFile).mtimeMs;
        if (m !== t.statusMtime) {
          applyStatus(t.s, JSON.parse(fs.readFileSync(t.statusFile, 'utf8')));
          t.statusMtime = m; // set only after a good read: a half-written file is retried next time
        }
      } catch { /* no status yet, or caught mid-write */ }
    }
    publish();
  };

  // Background work: new lines in one session's transcript (see applyTaskLine).
  const readTranscript = t => {
    if (!t.s.transcript) return;
    // New (or resumed) session: read its transcript only from where it stood
    // when the session started. Anything earlier is old history.
    if (t.seqSeen !== t.s.sessionSeq) { t.seqSeen = t.s.sessionSeq; t.tailTranscript = makeTail(t.s.transcriptFrom); }
    for (const line of t.tailTranscript(t.s.transcript)) applyTaskLine(t.s, line);
  };
  const pollTranscripts = () => {
    tracked.forEach(readTranscript);
    publish();
  };

  const pollSessions = () => {
    const running = runningSessions();
    for (const t of tracked) {
      const r = running.get(t.s.session);
      t.s.rc = Boolean(r && r.rc);
      if (r) applySessionStatus(t.s, r.status);
    }
    publish();
  };

  // Git state for each project (see readProjectGit).
  const pollGit = () => {
    for (const t of tracked) {
      if (t.gitBusy) continue; // previous check still running (big repo): don't pile up
      t.gitBusy = true;
      readProjectGit(t.dir).then(({ own, repos }) => {
        t.gitBusy = false;
        t.s.branch = own ? own.branch : null;
        t.s.dirty = own ? own.dirty : false;
        t.s.ahead = own ? own.ahead : 0;
        t.s.behind = own ? own.behind : 0;
        t.s.repos = repos;
        publish();
      });
    }
  };

  const timers = [
    setInterval(pollReports, config.pollReportsMs),
    setInterval(pollTranscripts, config.pollTranscriptsMs),
    setInterval(pollSessions, config.pollSessionsMs),
    setInterval(pollGit, config.pollGitMs),
  ];
  pollGit();
  publish();
  // Forget a Claude the app has just stopped. A force-stopped Claude never
  // reports that it ended. Read only reports written from now on: the events
  // file is read from its current end, so the old Claude's lines are not replayed.
  // Git details and plan usage are not about that Claude, so they are kept.
  const forget = t => {
    const sizeNow = f => { try { return fs.statSync(f).size; } catch { return 0; } }; // 0 = not created yet
    const { branch, dirty, ahead, behind, repos, limits } = t.s;
    t.s = { ...fresh(), branch, dirty, ahead, behind, repos, limits };
    t.tailEvents = makeTail(sizeNow(t.eventsFile));
    t.seqSeen = 0;
  };

  return {
    // Start tracking a project added while the app is running.
    add: p => { tracked.push(track(p)); pollGit(); publish(); },
    // Put the projects in a new order (the sidebar shows them in this order).
    reorder: names => { tracked.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)); publish(); },
    // Stop tracking a removed project. Its saved conversation is kept, so
    // adding the folder again later resumes where it left off.
    remove: name => { const i = tracked.findIndex(t => t.name === name); if (i >= 0) tracked.splice(i, 1); publish(); },
    // The app has just stopped one project's Claude, or (server restart) all of them.
    stopped: name => { tracked.filter(t => t.name === name).forEach(forget); publish(); },
    reset: () => { tracked.forEach(forget); publish(); },
    stop: () => timers.forEach(clearInterval),
  };
}

module.exports = { startTracker, applyEvent, applyStatus, fresh, readProjectGit, accountUsage, applyTaskLine };
