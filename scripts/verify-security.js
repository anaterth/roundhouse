// Proves the server's security rules against a REAL running server (no mocks):
// it starts the server exactly as the app does, then attacks it the way another
// program on this PC, or another machine on the network, would.
//
// Run:  node scripts/verify-security.js      (safe while the app is running)
// Exit code 0 = every check passed.
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { startServer, serverPids, probeStatus } = require('../app/server');
// The test uses its own data folder next to the app's, so running it never
// touches (or stops) a running app and its Claude sessions.
const runtimeDir = require('../app/paths').runtimeDir + '-selftest';

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}

// Can a TCP connection be opened to host:port? (true = something answered)
function canConnect(host, port) {
  return new Promise(resolve => {
    const s = net.connect({ host, port, timeout: 3000 });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

(async () => {
  const a = await startServer(runtimeDir);

  // Rule 2: no secret, or a wrong one, gets nothing.
  const none = await probeStatus(`${a.origin}/`);
  // 403 = refused. (302 = accepted: the server stores the secret in a cookie and redirects.)
  check('request without the secret is refused', none === 403, `HTTP ${none}`);
  const wrong = await probeStatus(`${a.origin}/?tkn=${'0'.repeat(64)}`);
  check('request with a wrong secret is refused', wrong === 403, `HTTP ${wrong}`);
  const right = await probeStatus(`${a.origin}/?tkn=${a.token}`);
  check('request with the right secret is accepted', right === 302, `HTTP ${right}`);

  // Rule 1: not reachable through this PC's network addresses, only loopback.
  const lanIps = Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  for (const ip of lanIps) check(`not reachable via network address ${ip}`, !(await canConnect(ip, a.port)));
  if (!lanIps.length) console.log('SKIP  no network address on this machine to test against');

  // Rule 3: the secret must not appear in any process's command line.
  const allCmds = execFileSync('powershell', ['-NoProfile', '-Command',
    '(Get-CimInstance Win32_Process).CommandLine'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  check('secret is not visible in any command line', !allCmds.includes(a.token));

  // Stopping must leave nothing behind.
  a.stop();
  await new Promise(r => setTimeout(r, 2000));
  check('after stop, the port is closed', !(await canConnect('127.0.0.1', a.port)));
  check('after stop, no server processes remain', serverPids(runtimeDir).length === 0);

  // A new launch must use a new secret, and the old one must be dead.
  const b = await startServer(runtimeDir);
  check('each launch gets a different secret', b.token !== a.token && b.token.length === 64);
  const stale = await probeStatus(`${b.origin}/?tkn=${a.token}`);
  check("the previous launch's secret is refused", stale === 403, `HTTP ${stale}`);
  b.stop();

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll security checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
