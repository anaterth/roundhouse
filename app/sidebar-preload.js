// Bridge between the sidebar page and the main process. The sidebar page has
// no Node or Electron access of its own; these ten functions are everything
// it can do. Keeping this list tiny is what makes the sidebar safe.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shell', {
  getProjects: () => ipcRenderer.invoke('projects'),                    // -> { status: [per-project], usage, active, theme }
  switchTo: name => ipcRenderer.send('switch', name),                   // user clicked a project
  addProject: () => ipcRenderer.send('add-project'),                    // user clicked "+ Add project"
  reorder: names => ipcRenderer.send('reorder', names),                 // user dragged a project to a new position
  removeProject: name => ipcRenderer.send('remove-project', name),      // user clicked a project's "x" (main process asks to confirm)
  stopProject: name => ipcRenderer.send('stop-project', name),          // user clicked a project's stop button (main process asks first if something is running)
  saveSettings: (name, settings) => ipcRenderer.send('project-settings', name, settings), // { alwaysActive, amount, unit }
  onActive: cb => ipcRenderer.on('active', (_e, name) => cb(name)),     // main says which is shown
  onTheme: cb => ipcRenderer.on('theme', (_e, colours) => cb(colours)),   // VS Code's theme colours changed
  onStatus: cb => ipcRenderer.on('status', (_e, snapshot, usage) => cb(snapshot, usage)), // live status or plan usage changed
});
