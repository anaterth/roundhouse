// Fake data for the demo image. This stands in for the app's real bridge
// (app/sidebar-preload.js), so the REAL sidebar page (app/sidebar.html + .js)
// draws itself exactly as in the app, but with invented projects and numbers.
// Nothing here comes from a real project.
const { contextBridge } = require('electron');

// Only the sidebar frame needs the fake bridge; the mock editor page does not.
if (location.pathname.endsWith('/sidebar.html')) {
  const ago = minutes => Date.now() - minutes * 60 * 1000;

  // Same shape as the snapshots app/status.js sends.
  const status = [
    { name: 'weather-station', state: 'question', since: ago(0.7), model: 'Opus 5.5', ctx: 71, cost: 4.82,
      rc: true, branch: 'main', dirty: true, ahead: 2, behind: 0, repos: [] },
    { name: 'orbit-api', state: 'working', since: ago(3), model: 'Opus 5.5', ctx: 58, cost: 12.4,
      rc: false, branch: 'feature/rate-limits', dirty: true, ahead: 0, behind: 0, repos: [] },
    { name: 'storefront', state: 'done', since: ago(12), model: 'Opus 5.5', ctx: 84, cost: 2.15,
      rc: false, branch: null, dirty: false, ahead: 0, behind: 0,
      repos: [
        { name: 'web', branch: 'main', dirty: true, ahead: 1, behind: 0 },
        { name: 'api', branch: 'main', dirty: false, ahead: 0, behind: 3 },
        { name: 'docs', branch: 'main', dirty: false, ahead: 0, behind: 0 },
      ] },
    { name: 'garden-bot', state: 'permission', since: ago(1.2), model: 'Fable 5.2', ctx: 92, cost: 0.38,
      rc: false, branch: 'main', dirty: false, ahead: 0, behind: 0, repos: [] },
    { name: 'tax-tools', state: 'idle', since: ago(125), model: 'Fable 5.2', ctx: 96, cost: 0.06,
      rc: false, branch: 'main', dirty: false, ahead: 0, behind: 0, repos: [] },
    { name: 'recipe-box', state: 'prompt', since: ago(2), model: null, ctx: null, cost: null,
      rc: false, branch: 'main', dirty: false, ahead: 0, behind: 0, repos: [] },
    { name: 'blog', state: 'stopped', since: ago(0), model: null, ctx: null, cost: null,
      rc: false, branch: 'drafts', dirty: true, ahead: 0, behind: 0, repos: [] },
  ];

  // A dark theme's colours, in the shape main.js reads from VS Code.
  const theme = {
    bg: '#191a1b', fg: '#bfbfbf', muted: '#8c8c8c', border: '#2a2b2c',
    hover: 'rgba(255, 255, 255, 0.08)', selected: '#2c2d2e',
    accent: 'rgba(57, 148, 188, 0.7)', danger: '#f48771',
  };

  // Plan usage left, in the shape accountUsage (app/status.js) returns.
  const usage = [
    { key: 'five_hour', left: 52, resetsAt: Date.now() + 100 * 60 * 1000 },
    { key: 'seven_day', left: 84, resetsAt: Date.now() + 4 * 24 * 3600 * 1000 },
  ];

  contextBridge.exposeInMainWorld('shell', {
    getProjects: async () => ({ status, usage, active: 'weather-station', theme }),
    switchTo() {}, addProject() {}, reorder() {}, removeProject() {},
    onActive() {}, onTheme() {}, onStatus() {},
  });
}
