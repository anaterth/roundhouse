// Proves the states that come from Claude Code's less common events, using the
// real reporter (app/hooks/report.js) and the real tracker (app/status.js):
// permission requests, errors, interrupts, compacting, the list of background
// work, scheduled wake-ups and the session's name.
//
// The events and their order are as recorded from real sessions (Claude Code
// 2.1.358, 2026-12-24), with ids and text shortened.
// Run:  node scripts/verify-session-events.js   (about 25 s; no Claude plan use)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'events-test-')); // stands in for a project, its transcript and Claude's own folder
// Must be set before the app's files load: they work out Claude's folder once.
process.env.CLAUDE_CONFIG_DIR = path.join(work, 'claude');
const { startTracker } = require('../app/status');
const { writeClaudeSettings } = require('../app/claude-settings');
const { projectId } = require('../app/ids');
const config = require('../app/config');

// Own data folder, not shared with the app or with other tests.
const runtimeDir = path.join(work, 'runtime');
const eventsDir = path.join(runtimeDir, 'events');
fs.mkdirSync(eventsDir, { recursive: true });
const transcript = path.join(work, 'session.jsonl');
fs.writeFileSync(transcript, '');
const id = projectId(work);

// Claude Code's file for this session. This test's own process stands in for
// Claude: the tracker only checks that the process exists.
const sessions = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
fs.mkdirSync(sessions, { recursive: true });
const sessionStatus = status => fs.writeFileSync(path.join(sessions, `${process.pid}.json`),
  JSON.stringify({ pid: process.pid, sessionId: 'test', cwd: work, status }));

// Runs our reporter exactly as Claude Code does. Only for events the app asked
// for: an event missing from its settings would never arrive in real life.
const asked = JSON.parse(fs.readFileSync(writeClaudeSettings(runtimeDir), 'utf8')).hooks;
const report = (kind, data) => {
  if (kind !== 'statusline' && !asked[kind]) return ''; // Claude Code would not run it
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), kind], {
    input: JSON.stringify({ session_id: 'test', transcript_path: transcript, ...data }), encoding: 'utf8',
    env: { ...process.env, PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: eventsDir },
  });
  return r.stdout;
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const seen = () => sleep(config.pollReportsMs + 300);                              // time for an event to show
const settled = () => sleep(config.statusSettleMs + config.pollSessionsMs + 700); // time for the session file to count
let now = {};
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${now.state})`); if (!ok) failed++; };

(async () => {
  const tracker = startTracker({ runtimeDir, projects: [{ name: 'events-test', path: work }], onChange: s => { now = s[0]; } });

  sessionStatus('idle');
  report('SessionStart', { source: 'startup' });
  report('statusline', { session_name: 'Fix the login page' });
  await seen();
  check('session name shown', now.state === 'idle' && now.session === 'Fix the login page');

  // Permission: shown at once, and over as soon as you approve, although the
  // approved command is still running and nothing else has been reported.
  sessionStatus('busy');
  report('UserPromptSubmit', {});
  await seen();
  sessionStatus('waiting');
  const printed = report('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'secret-command' } });
  await seen();
  check('permission request shown at once', now.state === 'permission');
  check('the reporter prints nothing (it must never answer the request)', printed === '');
  await settled();
  check('still waiting for you: still shown', now.state === 'permission');
  sessionStatus('busy');
  await settled();
  check('approved, long command running: Working', now.state === 'working');

  // A question dialog sends a permission request as well.
  report('PreToolUse', { tool_name: 'AskUserQuestion' });
  sessionStatus('waiting');
  report('PermissionRequest', { tool_name: 'AskUserQuestion' });
  await seen();
  check('a question is not called a permission request', now.state === 'question');
  sessionStatus('busy');
  report('PostToolUse', { tool_name: 'AskUserQuestion' });

  // Compacting in the middle of a reply.
  report('PreCompact', { trigger: 'auto' });
  await seen();
  check('compacting shown', now.state === 'compacting');
  report('SessionStart', { source: 'compact' });
  report('PostCompact', { trigger: 'auto', compact_summary: 'secret-summary' });
  await seen();
  check('compacted in the middle of a reply: back to Working, not Idle', now.state === 'working');

  // Finished, with work still running. The transcript has an older task whose
  // end was never written down; Claude Code's own list does not have it.
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', toolUseResult: { backgroundTaskId: 'b_lost' } }) + '\n');
  report('Stop', { background_tasks: [
    { id: 'b1', type: 'shell', status: 'running', command: 'secret-command' }, { id: 'a1', type: 'subagent', status: 'running' }, { id: 'm1', type: 'monitor', status: 'running' },
  ], session_crons: [] });
  await sleep(config.pollTranscriptsMs + 700); // long enough for the transcript to be read again
  check('background work matches Claude Code\'s own list', now.state === 'background' && now.bg.shells === 1 && now.bg.agents === 1 && now.bg.others === 1);

  report('UserPromptSubmit', {});
  report('Stop', { background_tasks: [], session_crons: [{ id: 'c1', schedule: '0 9 * * *', recurring: false, prompt: 'secret-prompt' }] });
  await seen();
  check('all ended, one wake-up scheduled', now.state === 'done' && now.wakeups === 1);

  // Compacting that you cancel: no event is sent, only the session file changes.
  sessionStatus('busy');
  report('PreCompact', { trigger: 'manual' });
  await settled();
  const wasCompacting = now.state === 'compacting';
  sessionStatus('idle');
  await settled();
  check('compacting cancelled: back to Done', wasCompacting && now.state === 'done');

  report('UserPromptSubmit', {});
  report('Interrupt', { source: 'user', reason: 'stop', via: 'terminal' });
  await seen();
  check('you stopped the reply: Interrupted', now.state === 'interrupted');

  report('UserPromptSubmit', {});
  report('StopFailure', { error: 'rate_limit', last_assistant_message: 'secret-message' });
  await seen();
  check('reply ended by the usage limit: shown as an error', now.state === 'error' && now.error === 'rate_limit');
  report('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  await seen();
  check('the idle notice a minute later does not hide the error', now.state === 'error');

  const stored = fs.readFileSync(path.join(eventsDir, `${id}.events.jsonl`), 'utf8');
  check('commands, prompts and summaries are not stored', !stored.includes('secret'));

  tracker.stop();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nSession event states work');
})().catch(e => { console.error(e); failed = 1; }).finally(() => {
  fs.rmSync(work, { recursive: true, force: true }); // the temp folder this test created
  process.exit(failed ? 1 : 0);
});
