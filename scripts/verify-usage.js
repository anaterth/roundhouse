// Proves the "Claude usage" figures with the real reporter and the real
// tracker, against real files.
//
// The limits are per account, but every Claude reports them only as of its own
// last reply, so the app sees several reports of different ages. This creates
// exactly that: three projects whose Claudes report different numbers, each by
// running the real status line command (app/hooks/report.js) the way Claude
// Code does, and checks which figure the sidebar would be given.
//
// Run:  node scripts/verify-usage.js   (a few seconds; no Claude plan use)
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
const projects = ['a', 'b', 'c'].map(n => ({ name: 'usage-' + n, path: fs.mkdtempSync(path.join(os.tmpdir(), 'usage-' + n + '-')) }));

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

// One status line refresh from a project's Claude, carrying these limits.
function report(project, rate_limits) {
  spawnSync(process.execPath, [path.join(__dirname, '..', 'app', 'hooks', 'report.js'), 'statusline'], {
    input: JSON.stringify({ session_id: 'test', model: { display_name: 'Test' }, rate_limits }),
    env: { ...process.env, PROJECT_SHELL_ID: projectId(project.path), PROJECT_SHELL_EVENTS: eventsDir },
  });
}

(async () => {
  let usage = null;
  const tracker = startTracker({ runtimeDir, projects, onChange: (_snapshot, u) => { usage = u; } });
  const find = key => (usage || []).find(u => u.key === key);
  const nowS = Math.floor(Date.now() / 1000); // Claude Code gives reset times in seconds
  const fiveHourReset = nowS + 3600, weekReset = nowS + 4 * 86400;

  await sleep(1000);
  check('nothing reported yet: no usage shown', usage && usage.length === 0, JSON.stringify(usage));

  // a: replied a while ago (30% used). b: replied just now (48% used).
  // c: idle since BEFORE the current 5-hour window began, so its 5-hour figure
  //    belongs to a window that has already reset (90% used, reset 10 min ago).
  report(projects[0], { five_hour: { used_percentage: 30, resets_at: fiveHourReset }, seven_day: { used_percentage: 15, resets_at: weekReset } });
  report(projects[1], { five_hour: { used_percentage: 48, resets_at: fiveHourReset }, seven_day: { used_percentage: 16, resets_at: weekReset } });
  report(projects[2], { five_hour: { used_percentage: 90, resets_at: nowS - 600 },    seven_day: { used_percentage: 8,  resets_at: weekReset } });
  await sleep(1500);
  check('5-hour: most-used figure of the current window wins (52% left)', find('five_hour') && find('five_hour').left === 52, JSON.stringify(find('five_hour')));
  check('5-hour: the figure from the window that already reset is ignored', find('five_hour') && find('five_hour').resetsAt === fiveHourReset * 1000);
  check('week: most-used figure wins (84% left)', find('seven_day') && find('seven_day').left === 84, JSON.stringify(find('seven_day')));
  check('soonest reset is listed first', usage[0].key === 'five_hour', usage.map(u => u.key).join(','));

  // The stale Claude (a) refreshes its status line AFTER b, still carrying its
  // old number. Being the newest file must not make it win.
  report(projects[0], { five_hour: { used_percentage: 30, resets_at: fiveHourReset }, seven_day: { used_percentage: 15, resets_at: weekReset } });
  await sleep(1500);
  check('a later refresh with older numbers does not win', find('five_hour').left === 52, JSON.stringify(find('five_hour')));

  // The 5-hour window resets: every report of it is now out of date, and a new
  // window is reported by the first Claude to reply in it.
  for (const p of projects) report(p, { five_hour: { used_percentage: 48, resets_at: nowS - 1 }, seven_day: { used_percentage: 16, resets_at: weekReset } });
  await sleep(1500);
  check('window reset, nothing newer known: 5-hour line disappears', !find('five_hour') && !!find('seven_day'), JSON.stringify(usage));
  report(projects[1], { five_hour: { used_percentage: 3, resets_at: nowS + 5 * 3600 }, seven_day: { used_percentage: 17, resets_at: weekReset } });
  await sleep(1500);
  check('first reply in the new window: 97% left', find('five_hour') && find('five_hour').left === 97, JSON.stringify(find('five_hour')));

  // Signed in with an API key: Claude Code sends no rate_limits at all.
  for (const p of projects) report(p, undefined);
  await sleep(1500);
  check('no limits reported (API key): no usage shown', usage.length === 0, JSON.stringify(usage));

  tracker.stop();
  // Remove only what this test created: its temp folders and their records.
  for (const p of projects) {
    fs.rmSync(p.path, { recursive: true, force: true });
    for (const ext of ['status.json', 'events.jsonl']) fs.rmSync(path.join(eventsDir, `${projectId(p.path)}.${ext}`), { force: true });
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nUsage figures work');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
