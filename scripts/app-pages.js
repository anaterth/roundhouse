// Lets a test look inside the pages of a TEST copy of the app: read them, type
// into them, click things and crash them. Used by verify-crash-reload.js and
// verify-server-restart.js.
//
// It uses Chromium's debugging port, which hands full control of the pages to
// any program on this PC. Only ever give it to a test copy with its own
// throwaway profile, never to the app you work in.
// Needs Node 22 or later (for its built-in WebSocket).
const net = require('net');

// A port nobody is using, for `--remote-debugging-port=<port>`.
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function appPages(debugPort) {
  const pages = async () => (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();

  // Runs debugging commands against one page, then disconnects.
  const withPage = async (page, fn) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('page not reachable')); });
    let id = 0;
    const send = (method, params = {}) => new Promise((ok, no) => {
      const mine = ++id;
      const timer = setTimeout(() => no(new Error(`${method}: no answer`)), 5000); // a crashed page never answers
      ws.addEventListener('message', m => { const r = JSON.parse(m.data); if (r.id === mine) { clearTimeout(timer); ok(r.result); } });
      ws.send(JSON.stringify({ id: mine, method, params }));
    });
    try { return await fn(send); } finally { ws.close(); }
  };

  const evaluate = (page, expression) => withPage(page, async send => (await send('Runtime.evaluate', { expression })).result.value);

  // VS Code opens no terminal (so starts no Claude) until you answer "Do you
  // trust the authors?" (docs/FINDINGS.md #10). The answer is kept in the
  // browser profile, so this trusts the empty test folders in the test profile
  // only. Safe to call again and again: does nothing when nothing is asked.
  const acceptTrust = async () => {
    for (const p of await pages()) {
      if (p.url.includes('folder=')) await evaluate(p, `[...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b => b.textContent.includes('Trust Folder'))?.click()`);
    }
  };

  return { pages, withPage, evaluate, acceptTrust };
}

module.exports = { freePort, appPages };
