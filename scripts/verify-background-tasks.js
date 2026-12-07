// Proves the "N shells / agents running" status against real files, using the
// real reporter (app/hooks/report.js) and the real tracker (app/status.js).
//
// Situation it recreates (seen 2026-12-06): a project's Claude started a long
// command in the background and finished its reply. The terminal said
// "1 shell still running", but the sidebar said "Idle".
//
// The transcript lines are in Claude Code's own format, as recorded from real
// sessions (ids and text shortened).
// Run:  node scripts/verify-background-tasks.js   (about 40 s; no Claude plan use)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startTracker } = require('../app/status');
const { projectId } = require('../app/ids');

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
const eventsDir = path.join(runtimeDir, 'events');
fs.mkdirSync(eventsDir, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-test-')); // stands in for a project + its transcript
const transcript = path.join(work, 'session.jsonl');
const id = projectId(work);

const write = o => fs.appendFileSync(transcript, JSON.stringify(o) + '\n');
// What Claude Code records when...
const shellStarted = task => write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'Command running in background' }] },
  toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: task } });           // ...a background command starts
const agentStarted = task => write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'Async agent launched' }] },
  toolUseResult: { isAsync: true, status: 'async_launched', agentId: task, description: 'test' } });   // ...a background agent starts
const taskEnded = (task, status) => write({ type: 'queue-operation', operation: 'enqueue',
  content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>` }); // ...it ends by itself
const taskStopped = task => write({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'stopped' }] },
  toolUseResult: { message: `Successfully stopped task: ${task} (sleep 600)`, task_id: task } });      // ...Claude stops it

// A hook firing, exactly as Claude Code runs our reporter.
const hook = event => spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), event], {
  input: JSON.stringify({ session_id: 'test', transcript_path: transcript }),
  env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: eventsDir },
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const settle = () => sleep(4500); // the tracker looks at transcripts every 3 s
let failed = 0;
let now = null; // latest snapshot of the project
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${now.state}, ${JSON.stringify(now.bg)})`); if (!ok) failed++; };
const is = (state, shells, agents) => now.state === state && now.bg.shells === shells && now.bg.agents === agents;

(async () => {
  fs.rmSync(path.join(eventsDir, `${id}.events.jsonl`), { force: true });
  const tracker = startTracker({ runtimeDir, projects: [{ name: 'bg-test', path: work }], onChange: snapshot => { now = snapshot[0]; } });

  // An earlier run of this conversation left a background command "running" in
  // its history. The session is then resumed: that command is long gone.
  shellStarted('b_old');
  hook('SessionStart');
  await settle();
  check('resumed session: old background work is not counted', is('idle', 0, 0));

  // You send a prompt; Claude starts a background command and finishes its reply.
  hook('UserPromptSubmit');
  shellStarted('b_one');
  await settle();
  check('while Claude is still replying: Working', is('working', 1, 0));
  hook('Stop');
  await settle();
  check('reply finished, command still running: "1 shell running"', is('background', 1, 0));

  // A minute later Claude Code sends its "waiting for your input" notice,
  // which normally turns Done into Idle. The background work must still show.
  spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), 'Notification'], {
    input: JSON.stringify({ session_id: 'test', transcript_path: transcript, notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }),
    env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: eventsDir },
  });
  await settle();
  check('after the idle notice: still "1 shell running"', is('background', 1, 0));

  // The command finishes: Claude Code queues a note and wakes Claude with it.
  taskEnded('b_one', 'completed');
  hook('UserPromptSubmit');
  agentStarted('a_two');
  shellStarted('b_three');
  hook('Stop');
  await settle();
  check('first command ended; an agent and a second command started: 1 shell, 1 agent', is('background', 1, 1));

  taskStopped('b_three');
  await settle();
  check('Claude stopped the command itself: 1 agent left', is('background', 0, 1));

  taskEnded('a_two', 'failed');
  await settle();
  check('agent ended (failed): back to Done', is('done', 0, 0));

  tracker.stop();
  // Remove only what this test created.
  fs.rmSync(work, { recursive: true, force: true });
  for (const ext of ['status.json', 'events.jsonl']) fs.rmSync(path.join(eventsDir, `${id}.${ext}`), { force: true });
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nBackground work status works');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
