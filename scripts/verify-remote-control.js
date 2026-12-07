// Proves the Remote Control (RC) badge against real files, using the real
// reporter (app/hooks/report.js) and the real tracker (app/status.js):
//
//   1. A conversation that had RC on is resumed. Its transcript holds the old
//      "RC on" entries, and on resume Claude Code re-writes the old
//      bridge-session line (remote id and all) as saved session details, with
//      RC actually off. The badge must stay off. (Seen 2026-12-04 on a resumed
//      186 MB conversation: both the old entries and the re-written line made
//      the badge show.)
//   2. RC is then turned on in the session: Claude Code writes a
//      bridge-session line AND an "is active" status entry. Badge on.
//   3. RC is turned off (an entry with an empty remote id). Badge off again.
//
// The transcript lines are in Claude Code's own format, as recorded from real
// sessions. Run:  node scripts/verify-remote-control.js   (no Claude plan use)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startTracker } = require('../app/status');
const { projectId } = require('../app/ids');

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
fs.mkdirSync(runtimeDir, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-test-')); // stands in for a project + its transcript
const transcript = path.join(work, 'session.jsonl');
const id = projectId(work);

const bridge = remoteId => JSON.stringify({ type: 'bridge-session', sessionId: 'test', bridgeSessionId: remoteId, lastSequenceNum: 0 }) + '\n';
// The status entry Claude Code writes when Remote Control really connects.
const active = () => JSON.stringify({ type: 'system', subtype: 'bridge_status', content: '/remote-control is active · Continue here, on your phone, or at <link>' }) + '\n';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };

(async () => {
  let rc = null;
  const tracker = startTracker({
    runtimeDir, projects: [{ name: 'rc-test', path: work }],
    onChange: snapshot => { rc = snapshot[0].rc; },
  });

  // Old history: RC was on in the earlier run of this conversation.
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: 'old history' }) + '\n' + bridge('cse_OLD') + active());

  // The session is resumed: Claude Code fires SessionStart, which runs our
  // reporter exactly like this (JSON on stdin, project id in the environment).
  spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), 'SessionStart'], {
    input: JSON.stringify({ session_id: 'test', transcript_path: transcript }),
    env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: path.join(runtimeDir, 'events') },
  });
  // ...and Claude Code re-writes the old bridge-session line, as it does on resume.
  fs.appendFileSync(transcript, bridge('cse_OLD'));
  await sleep(4500); // the tracker looks at transcripts every 3 s
  check('resumed session (old entries + re-written line): badge stays off', rc === false);

  fs.appendFileSync(transcript, bridge('cse_NEW') + active());
  await sleep(4500);
  check('RC turned on in the session: badge on', rc === true);

  fs.appendFileSync(transcript, bridge(''));
  await sleep(4500);
  check('RC turned off in the session: badge off', rc === false);

  tracker.stop();
  fs.rmSync(work, { recursive: true, force: true }); // the temp folder this test created
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nRemote Control badge checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
