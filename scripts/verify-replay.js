// Replays event streams that a REAL Claude Code session produced (recorded by
// app/hooks/report.js while the app ran) through the tracker, and checks the
// state the sidebar would show at the end.
//
// These are regression tests for states that only a person at the keyboard can
// trigger (question dialogs, permission prompts), so they can't be created by
// a script. Each fixture is the untouched recording from the session where the
// bug was seen.
//
// Run:  node scripts/verify-replay.js
const fs = require('fs');
const path = require('path');
const { applyEvent, fresh } = require('../app/status');

const CASES = [
  // 2026-12-04: Claude asked a multiple-choice question. Claude Code reported
  // the question, then 6 s later sent a "needs your permission" notification
  // for the same dialog, and the sidebar wrongly switched to "Needs permission".
  { file: 'question-then-permission-notice.jsonl', expect: 'question' },
];

let failed = 0;
for (const c of CASES) {
  const s = fresh();
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', c.file), 'utf8').split('\n').filter(Boolean);
  for (const line of lines) applyEvent(s, JSON.parse(line));
  const ok = s.state === c.expect;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.file}: expected "${c.expect}", got "${s.state}"`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);
