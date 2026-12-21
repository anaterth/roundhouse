// Starts and stops the local VS Code web server that every project view talks to.
//
// SECURITY MODEL (why this file exists as its own module):
// The server can open terminals, so anyone who can talk to it has a shell as
// you. Three rules keep that to "only this app":
//   1. It listens on 127.0.0.1 only, so other machines on the network can't reach it.
//   2. Every launch gets a fresh random secret (the "connection token"). Requests
//      without it are refused, so other programs or web pages on this PC can't use it.
//   3. The secret is handed to the server in a file, never on the command line,
//      because command lines are visible to other processes (Task Manager, etc.).
// scripts/verify-security.js proves these rules against a real running server.
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const config = require('./config');

const HOST = '127.0.0.1'; // loopback only; never '0.0.0.0' or 'localhost' (which may also bind IPv6)

// Try to bind `port` on loopback (0 = let the OS pick any unused one), then
// release it for the server to take. Resolves with the port, or null if taken.
function tryPort(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(null));
    probe.listen(port, HOST, () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });
}

// The port is picked at random ONCE and then reused on every launch. It has
// to stay the same because VS Code's web version stores its state (folder
// trust, layout, your settings) per address, and the port is part of the
// address: a new port each launch made it forget everything, including which
// folders you had trusted. A known port is not a weakness: the per-launch
// secret is what protects the server, not the port number.
async function stablePort(runtimeDir) {
  const file = path.join(runtimeDir, 'port');
  const saved = Number(fs.existsSync(file) && fs.readFileSync(file, 'utf8'));
  // Reuse the saved port if it is still free; otherwise (first run, or another
  // program took it) pick a new one and remember that instead.
  const port = (saved && await tryPort(saved)) || await tryPort(0);
  fs.writeFileSync(file, String(port));
  return port;
}

// Copy of our environment without Claude Code's session variables. If this app is ever
// started from inside a Claude Code session, those variables would leak into
// every project's Claude and make it run as a reduced "child session"
// (transcript saving off). Found in testing; see docs/FINDINGS.md.
function cleanEnv(extra, pathFirst) {
  const env = {};
  // Only the per-session markers are dropped. CLAUDE_CONFIG_DIR (where your
  // Claude settings live) and anything else you set yourself is kept.
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$)/i.test(k)) env[k] = v;
  if (pathFirst) {
    // Windows usually names this variable "Path"; reuse whatever spelling is
    // there, because adding a second one ("PATH") would leave two competing copies.
    const key = Object.keys(env).find(k => /^path$/i.test(k)) || 'PATH';
    env[key] = pathFirst + path.delimiter + (env[key] || '');
  }
  return { ...env, ...extra };
}

// One GET to the server; resolves with the HTTP status code (0 if unreachable).
function probeStatus(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.setTimeout(3000, () => { req.destroy(); resolve(0); });
  });
}

// Every process this server started has the runtime folder in its command line
// (server binaries and data live there). Used by stop() to find them all.
function serverPids(runtimeDir) {
  // Trailing slash so "…/vscode-project-shell/" never matches a sibling folder
  // such as "…/vscode-project-shell-selftest/" (used by the security test).
  const needle = runtimeDir.replace(/\\/g, '/').toLowerCase() + '/';
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split(/\r?\n/)
    .map(line => line.split('\t'))
    .filter(([pid, cmd]) => cmd && cmd.replace(/\\/g, '/').toLowerCase().includes(needle) && Number(pid) !== process.pid)
    .map(([pid]) => Number(pid));
}

// Starts the server and resolves once it answers.
//   runtimeDir: folder for the server's own data (kept outside your projects
//               and outside your normal VS Code settings).
//   pathFirst:  optional folder to put first on the server's PATH, and so on
//               the PATH of every terminal it opens (see shim.js).
// Returns { origin, token, port, pid, stop }.
async function startServer(runtimeDir, pathFirst) {
  fs.mkdirSync(runtimeDir, { recursive: true });

  // If the app crashed or was force-closed last time, its server may still be
  // running (still protected by its old secret, but unattended). Stop it
  // before starting a new one, so there is never more than one.
  for (const pid of serverPids(runtimeDir)) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }

  // 32 random bytes = 256 bits: not guessable. New on every launch, so a
  // secret that leaked from an earlier run is useless.
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(runtimeDir, 'connection-token');
  // The runtime folder sits under %LOCALAPPDATA%, which Windows already
  // restricts to your user account. (mode 0o600 matters on macOS/Linux.)
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });

  const port = await stablePort(runtimeDir);
  const args = [
    '--host', HOST,
    '--port', String(port),
    '--connection-token-file', tokenFile,
    '--accept-server-license-terms', // TODO(licence): terms still to be reviewed, see docs/FINDINGS.md
    '--disable-telemetry',
    '--server-data-dir', path.join(runtimeDir, 'server-data'),
    '--cli-data-dir', path.join(runtimeDir, 'cli-data'),
  ];
  const log = fs.openSync(path.join(runtimeDir, 'server.log'), 'w');
  // Started directly, with no Code.exe in between (see serverCommand in
  // config.js). It is a real .exe, so no shell is needed, and Node passes
  // each argument as-is (paths with spaces need no extra quoting).
  // Its output goes to a file, never a pipe: a pipe would tie its life to
  // whichever process holds the other end.
  const child = spawn(config.serverCommand, ['serve-web', ...args], {
    windowsHide: true, stdio: ['ignore', log, log],
    // PROJECT_SHELL_RUNTIME tells our VS Code extension where to keep its
    // "which Claude belongs to which project" records.
    env: cleanEnv({ PROJECT_SHELL_RUNTIME: runtimeDir }, pathFirst),
  });

  // Stops the server AND everything it started (terminals, Claude sessions).
  // Leaving it running after the app closes would leave a shell-capable
  // server alive with nobody watching it.
  const stop = () => {
    for (const pid of [child.pid, ...serverPids(runtimeDir)]) {
      // /T = include child processes, /F = force. Errors mean "already gone".
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    }
  };

  const origin = `http://${HOST}:${port}`;
  // Ready = the server accepts our secret. It answers 302 (a redirect that
  // stores the secret in a cookie and drops it from the address); 202 means
  // "still downloading" (first launch, ~1 minute); 403 would mean wrong secret.
  const deadline = Date.now() + config.serverStartTimeoutMs;
  while ((await probeStatus(`${origin}/?tkn=${token}`)) !== 302) {
    if (Date.now() > deadline) {
      stop(); // never leave a half-started server running unattended
      throw new Error(`VS Code server did not start; see ${path.join(runtimeDir, 'server.log')}`);
    }
    await new Promise(r => setTimeout(r, 1000));
  }

  return { origin, token, port, pid: child.pid, stop };
}

module.exports = { startServer, serverPids, cleanEnv, probeStatus, HOST };
