// Renders the demo picture: loads demo.html in a hidden window and saves it as
// docs/app-demo.png. No server, no Claude, no real project is involved.
//
// Run from the repo root:
//   node app/node_modules/electron/cli.js docs/demo/render.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'app-demo.png');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1600, height: 1000, show: false, useContentSize: true,
    webPreferences: {
      offscreen: true, // draws without a visible window, so capture works while hidden
      preload: path.join(__dirname, 'demo-preload.js'),
      // Run the preload inside the sidebar frame too: that is where the fake
      // `window.shell` (the app's bridge) has to exist.
      nodeIntegrationInSubFrames: true,
      sandbox: false, // lets the preload be a plain local file with require()
    },
  });
  await win.loadFile(path.join(__dirname, 'demo.html'));
  await new Promise(r => setTimeout(r, 2500)); // let the sidebar fetch its data and draw
  fs.writeFileSync(OUT, (await win.webContents.capturePage()).toPNG());
  console.log('saved ' + OUT);
  app.quit();
});
