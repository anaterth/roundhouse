// Finds and ends the processes that belong to ONE project.
//
// Why this is needed: closing a project's page does not end what it started.
// The VS Code server keeps a closed page's terminals (and so its Claude) and
// its extension process for up to 3 hours, in case the page comes back.
//
// All projects share one server, so nothing about a process says which project
// it is for. Our extension runs inside each project and knows, so it keeps a
// record: <runtimeDir>/claude/<id>.view.json = { extHostPid, shells: [pid, ...] }.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

// Every process on the PC: Map of pid -> { pid, parent, created, cmd }.
// Not the "Sync" version: this takes about a second (12 were seen while the PC
// was busy compiling), and the window would freeze for that long.
function listProcesses() {
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CreationDate.Ticks)`t$($_.CommandLine)" }'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) => {
      if (err) return reject(err);
      const all = new Map();
      for (const line of out.split(/\r?\n/)) {
        // pid, parent, start time, command line. Other lines are the rest of a
        // command line that itself contains line breaks: skipped.
        const m = /^(\d+)\t(\d+)\t(\d*)\t(.*)$/.exec(line);
        if (m) all.set(Number(m[1]), { pid: Number(m[1]), parent: Number(m[2]), created: Number(m[3]), cmd: m[4] });
      }
      resolve(all);
    });
  });
}

// The project's processes that are running now:
//   claudeShell  the terminal Claude was started in (null if none)
//   shells       all of its terminals, including that one
//   extHost      its extension process (null if gone)
//   busyShells   terminals with a program running in them (a dev server, say)
async function projectProcesses(runtimeDir, id) {
  const claude = readJson(path.join(runtimeDir, 'claude', `${id}.json`));
  const view = readJson(path.join(runtimeDir, 'claude', `${id}.view.json`));
  const all = await listProcesses();

  // Windows gives the numbers of ended processes to new ones, so a recorded
  // number may by now be some unrelated program. Only believe it if it was
  // started by our own server, whose command line names our data folder.
  const needle = runtimeDir.replace(/\\/g, '/').toLowerCase() + '/';
  const ours = pid => {
    const p = all.get(pid);
    const parent = p && all.get(p.parent);
    return Boolean(parent) && parent.cmd.replace(/\\/g, '/').toLowerCase().includes(needle);
  };
  const shells = [...new Set([claude.shellPid, ...(view.shells || [])])].filter(ours);
  const busyShells = shells.filter(pid => [...all.values()].some(p =>
    // Started after the shell: an older "child" belonged to an earlier process
    // that had the same number. conhost is Windows' own console helper.
    p.parent === pid && p.created >= all.get(pid).created && !/\\conhost\.exe/i.test(p.cmd)));
  return {
    claudeShell: shells.includes(claude.shellPid) ? claude.shellPid : null,
    shells, busyShells,
    extHost: ours(view.extHostPid) ? view.extHostPid : null,
  };
}

// Ends the given processes and everything they started. Returns at once; they
// are gone a moment later.
function endProcesses(pids) {
  if (!pids.length) return;
  // /T = include child processes, /F = force. An error means "already gone".
  execFile('taskkill', [...pids.flatMap(pid => ['/PID', String(pid)]), '/T', '/F'], { windowsHide: true }, () => {});
}

module.exports = { projectProcesses, endProcesses };
