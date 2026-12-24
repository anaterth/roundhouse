// Proves the Remote Control (RC) badge and the effort level, using the real
// reporter (app/hooks/report.js) and the real tracker (app/status.js):
//
//   1. A conversation that had RC on is resumed, with RC off. Its transcript
//      still holds the old "RC on" lines. The badge must stay off.
//      (Seen 2026-12-04: the old lines made the badge show.)
//   2. RC reconnects by itself, as it does on resume: Claude Code updates its
//      session file but writes NO "is active" line. Badge on.
//      (Seen 2026-12-23: the app waited for that line, so no badge.)
//   3. The conversation is compacted, which reports a new session start while
//      RC stays connected. The badge must stay on.
//   4. RC is turned off. Badge off.
//   5. RC is on and Claude is force-ended, which leaves its session file
//      behind, still saying "on". Badge off.
//   6. The effort level from the status line data is shown, and is cleared for
//      a model that has none.
//
// The files are in Claude Code's own format, as recorded from real sessions
// (2.1.358). Run:  node scripts/verify-remote-control.js   (no Claude plan use)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-test-')); // stands in for a project, its transcript and Claude's own folder
// Must be set before the app's files load: they work out Claude's folder once.
process.env.CLAUDE_CONFIG_DIR = path.join(work, 'claude');
const { startTracker } = require('../app/status');
const { projectId } = require('../app/ids');
const config = require('../app/config');

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
fs.mkdirSync(runtimeDir, { recursive: true });
const transcript = path.join(work, 'session.jsonl');
const id = projectId(work);

// A real process standing in for Claude, because the tracker checks that the
// session's process exists. It just waits.
const claude = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
const sessions = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
fs.mkdirSync(sessions, { recursive: true });
// Claude Code's file for this session. bridgeSessionId is an id while RC is
// on, null once it is turned off, and missing if it was never on.
const sessionFile = bridge => fs.writeFileSync(path.join(sessions, `${claude.pid}.json`),
  JSON.stringify({ pid: claude.pid, sessionId: 'test', cwd: work, status: 'idle', ...bridge }));

// Runs our reporter exactly as Claude Code does: JSON on stdin.
const report = (kind, data) => spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), kind], {
  input: JSON.stringify({ session_id: 'test', transcript_path: transcript, ...data }),
  env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: path.join(runtimeDir, 'events') },
});

const settle = () => new Promise(r => setTimeout(r, config.pollSessionsMs + 1500)); // one full check, plus slack
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };

(async () => {
  let shown = {};
  const tracker = startTracker({
    runtimeDir, projects: [{ name: 'rc-test', path: work }],
    onChange: snapshot => { shown = snapshot[0]; },
  });

  // Old history: RC was on in the earlier run of this conversation.
  fs.writeFileSync(transcript, [
    { type: 'user', message: 'old history' },
    { type: 'bridge-session', sessionId: 'test', bridgeSessionId: 'cse_OLD', lastSequenceNum: 0 },
    { type: 'system', subtype: 'bridge_status', content: '/remote-control is active · Continue here, on your phone, or at <link>' },
  ].map(o => JSON.stringify(o) + '\n').join(''));

  sessionFile({});
  report('SessionStart', { source: 'resume' });
  report('statusline', { model: { id: 'm', display_name: 'Model' }, effort: { level: 'max' } });
  await settle();
  check('resumed with Remote Control off: no badge', shown.rc === false);
  check('effort level reaches the project list', shown.model === 'Model' && shown.effort === 'max');

  sessionFile({ bridgeSessionId: 'session_NEW' });
  await settle();
  check('Remote Control reconnected by itself: badge on', shown.rc === true);

  report('SessionStart', { source: 'compact' });
  report('statusline', { model: { id: 'm2', display_name: 'Other' } }); // a model without effort levels
  await settle();
  check('conversation compacted: badge still on', shown.rc === true);
  check('model without effort levels: none shown', shown.model === 'Other' && shown.effort === null);

  sessionFile({ bridgeSessionId: null });
  await settle();
  check('Remote Control turned off: badge off', shown.rc === false);

  sessionFile({ bridgeSessionId: 'session_NEW' });
  await settle();
  const wasOn = shown.rc;
  const gone = new Promise(r => claude.once('exit', r));
  claude.kill();
  await gone;
  await settle();
  check('Claude force-ended, its file left behind: badge off', wasOn === true && shown.rc === false);

  tracker.stop();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nRemote Control and effort checks passed');
})().catch(e => { console.error(e); failed = 1; }).finally(() => {
  claude.kill();
  fs.rmSync(work, { recursive: true, force: true }); // the temp folder this test created
  process.exit(failed ? 1 : 0);
});
