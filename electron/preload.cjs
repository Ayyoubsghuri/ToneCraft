// Minimal, typed bridge between the sandboxed renderer and the main process.
// Only update notifications are exposed; the studio itself needs no Node access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tonecraftDesktop', {
  version: ipcRenderer.sendSync('tonecraft:version'),
  platform: process.platform,
  onUpdate(cb) {
    const handler = (_e, ev) => cb(ev);
    ipcRenderer.on('tonecraft:update', handler);
    // replay the latest state in case it arrived before the UI subscribed
    ipcRenderer.invoke('tonecraft:update-state').then((ev) => ev && cb(ev));
    return () => ipcRenderer.removeListener('tonecraft:update', handler);
  },
  installUpdate: () => ipcRenderer.send('tonecraft:install-update'),
  checkForUpdates: () => ipcRenderer.send('tonecraft:check-updates'),
  openReleases: () => ipcRenderer.send('tonecraft:open-releases'),
});
