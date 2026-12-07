// Proves resume-on-restart end to end with REAL Claude Code runs (no mocks):
//   1. a Claude (started the way the app starts one) is told a word to remember;
//   2. the app's tracker sees that session and saves it to sessions.json;
//   3. a second Claude is started with `--resume <saved session>`, exactly what
//      our extension does on the next launch, and must recall the word.
// If any link is broken (session not reported, not saved, or not resumable),
// the second Claude cannot know the word.
//
// Run:  node scripts/verify-resume.js <test-folder>
//       (two tiny prompts on your Claude plan; safe while the app is running)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { writeClaudeSettings } = require('../app/claude-settings');
const { cleanEnv } = require('../app/server');
const { startTracker } = require('../app/status');
const { projectId } = require('../app/ids');
const config = require('../app/config');

const folder = process.argv[2];
if (!folder || !fs.existsSync(folder)) { console.error('usage: node scripts/verify-resume.js <test-folder>'); process.exit(2); }

// Own data folder, so the app's live records are never touched.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';
fs.mkdirSync(runtimeDir, { recursive: true });
const sessionsFile = path.join(runtimeDir, 'sessions.json');
fs.rmSync(sessionsFile, { force: true }); // our own file from an earlier test run

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const id = projectId(folder);
  const settings = writeClaudeSettings(runtimeDir);
  // The real tracker, watching the same files it watches inside the app.
  const tracker = startTracker({ runtimeDir, projects: [{ name: 'resume-test', path: folder }], onChange: () => {} });
  const env = cleanEnv({ PROJECT_SHELL_ID: id, PROJECT_SHELL_EVENTS: path.join(runtimeDir, 'events') });
  const claude = args => spawnSync(`${config.claudeCommand} -p ${args}`, { cwd: folder, shell: true, encoding: 'utf8', timeout: 180000, env });

  // A word no model would guess, different on every run.
  const word = 'ZEBRA' + Math.floor(Math.random() * 90000 + 10000);
  const first = claude(`"Remember this word for later: ${word}. Reply with only: ok" --settings "${settings}"`);
  check('first Claude ran', first.status === 0);

  // The tracker checks its files twice a second; give it a moment to save.
  let saved;
  for (let i = 0; i < 20 && !saved; i++) {
    await sleep(500);
    try { saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))[id]; } catch {}
  }
  check('tracker saved the session', Boolean(saved && saved.session), saved && saved.session);
  check("the saved conversation's file exists", Boolean(saved && fs.existsSync(saved.transcript)));

  if (saved && saved.session) {
    const second = claude(`--resume ${saved.session} "Which word did I ask you to remember? Reply with only that word." --settings "${settings}"`);
    const answer = (second.stdout || '').trim().split('\n').pop();
    check('resumed Claude recalls the word', answer.includes(word), `expected ${word}, got "${answer}"`);
  }

  tracker.stop();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nResume works end to end');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
