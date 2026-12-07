// Draws the app icon and saves it in the forms the app needs:
//   app/icon.svg  the drawing itself (source of the other two)
//   app/icon.png  256 px, used for the window and taskbar
//   app/icon.ico  16-256 px in one file, used by the desktop shortcut
//
// The picture is a railway roundhouse seen from above: a fan of engine stalls
// around a turntable. The turntable's bridge points at one lit stall, the way
// the app points one window at one of several projects.
//
// Run from the repo root:
//   node app/node_modules/electron/cli.js scripts/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'app');

// --- The drawing, on a 256 x 256 canvas. ---
const CX = 128, CY = 134;          // centre of the turntable
const STALLS = 9, LIT = 6;         // number of stalls; which one (0 = first, lower left) is lit
const FROM = 140, SPAN = 260;      // the building wraps most of the way round, open at the bottom (the yard entrance)
const GAP = 5;                     // degrees of wall between neighbouring stalls
const R_IN = 72, R_OUT = 106;      // inner and outer edge of the building
const R_TABLE = 34;                // turntable radius
const BG = '#1c1f26', STALL = '#8b93a1', TRACK = '#565d6b', ACCENT = '#f0a43a';

// A point at `deg` degrees and distance r from the centre (0 = right, 90 = down, as SVG measures).
const pt = (r, deg) => {
  const a = deg * Math.PI / 180;
  return `${(CX + r * Math.cos(a)).toFixed(2)} ${(CY + r * Math.sin(a)).toFixed(2)}`;
};

let stalls = '', tracks = '';
const step = SPAN / STALLS;
for (let i = 0; i < STALLS; i++) {
  const a0 = FROM + i * step + GAP / 2, a1 = FROM + (i + 1) * step - GAP / 2, mid = (a0 + a1) / 2;
  const colour = i === LIT ? ACCENT : STALL;
  // One stall: outer arc one way, inner arc back (a slice of a ring).
  stalls += `<path fill="${colour}" d="M ${pt(R_OUT, a0)} A ${R_OUT} ${R_OUT} 0 0 1 ${pt(R_OUT, a1)} L ${pt(R_IN, a1)} A ${R_IN} ${R_IN} 0 0 0 ${pt(R_IN, a0)} Z"/>`;
  // Its track, from the turntable's rim to the stall door.
  tracks += `<path stroke="${i === LIT ? ACCENT : TRACK}" stroke-width="5" stroke-linecap="round" d="M ${pt(R_TABLE + 8, mid)} L ${pt(R_IN - 6, mid)}"/>`;
}
const litAngle = FROM + (LIT + 0.5) * step;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <rect width="256" height="256" rx="56" fill="${BG}"/>
  ${tracks}
  ${stalls}
  <!-- the turntable pit, then its bridge: a length of track right across it (the dark middle line leaves two rails) -->
  <circle cx="${CX}" cy="${CY}" r="${R_TABLE}" fill="none" stroke="${STALL}" stroke-width="6"/>
  <path stroke="${ACCENT}" stroke-width="16" d="M ${pt(R_TABLE - 2, litAngle + 180)} L ${pt(R_TABLE - 2, litAngle)}"/>
  <path stroke="${BG}" stroke-width="5" d="M ${pt(R_TABLE - 2, litAngle + 180)} L ${pt(R_TABLE - 2, litAngle)}"/>
</svg>
`;

// An .ico file is a small index followed by the pictures themselves; since
// Windows Vista each picture may simply be a PNG file. Index layout:
//   6-byte header:  0, type 1 (icon), number of pictures
//   16 bytes each:  width, height (0 means 256), 0, 0, 1 plane, 32 bits,
//                   size of the PNG in bytes, where it starts in the file
function ico(pngs) { // pngs: [{ size, data }]
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach((p, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(p.size % 256, at);      // 256 does not fit in a byte, so it is written as 0
    header.writeUInt8(p.size % 256, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(p.data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += p.data.length;
  });
  return Buffer.concat([header, ...pngs.map(p => p.data)]);
}

app.whenReady().then(async () => {
  fs.writeFileSync(path.join(OUT, 'icon.svg'), svg);
  const win = new BrowserWindow({
    width: 256, height: 256, show: false, useContentSize: true,
    transparent: true, // keeps the corners outside the rounded square see-through
    webPreferences: { offscreen: true }, // draws without a visible window
  });
  await win.loadURL('data:text/html,<body style="margin:0;overflow:hidden">' + encodeURIComponent(svg));
  await new Promise(r => setTimeout(r, 500)); // let the page draw
  const big = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT, 'icon.png'), big.resize({ width: 256, height: 256, quality: 'best' }).toPNG());
  // The sizes Windows asks for: small lists, taskbar, desktop, large views.
  const sizes = [16, 24, 32, 48, 64, 256];
  fs.writeFileSync(path.join(OUT, 'icon.ico'), ico(sizes.map(size => ({ size, data: big.resize({ width: size, height: size, quality: 'best' }).toPNG() }))));
  console.log('saved icon.svg, icon.png, icon.ico in ' + OUT);
  app.quit();
});
