// ToneCraft desktop app (Electron).
// The complete studio is bundled inside the app and served from a private app:// scheme,
// so it runs fully offline and does not depend on any website or server.
// The OS title bar is removed: ToneCraft's own top bar is the window header and the
// native minimize / maximize / close buttons are drawn over its corner (Window Controls Overlay).
// Updates: new versions are fetched from GitHub Releases (the only network request the app makes).

const { app, BrowserWindow, ipcMain, Menu, net, protocol, session, shell, systemPreferences } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SCHEME = 'app';
const HOST = 'tonecraft';
const DIST = path.join(__dirname, '..', 'dist');
const TOPBAR = '#13151b';
const RELEASES = 'https://github.com/Ayyoubsghuri/ToneCraft/releases/latest';

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

// Fully offline app: no Chromium component-updater traffic.
app.commandLine.appendSwitch('disable-component-update');

if (!app.requestSingleInstanceLock()) app.quit();

function serveDist() {
  protocol.handle(SCHEME, async (req) => {
    const url = new URL(req.url);
    if (url.host !== HOST) return new Response('Not found', { status: 404 });
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST + path.sep)) return new Response('Forbidden', { status: 403 });
    try {
      return await net.fetch(pathToFileURL(file).toString());
    } catch {
      return net.fetch(pathToFileURL(path.join(DIST, 'index.html')).toString());
    }
  });
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    title: 'ToneCraft',
    backgroundColor: '#0b0c10',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: isMac ? true : { color: TOPBAR, symbolColor: '#e8ebf2', height: 56 },
    trafficLightPosition: isMac ? { x: 14, y: 20 } : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  // Links that leave the app open in the user's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${SCHEME}://${HOST}/`)) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });
  win.loadURL(`${SCHEME}://${HOST}/`);
  return win;
}

// ---------------------------------------------------------------- microphone
// Recording asks for the microphone only; camera, screen and other permissions stay denied.
function setupPermissions() {
  const ours = (wc) => !!wc && wc.getURL().startsWith(`${SCHEME}://${HOST}/`);
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!ours(wc)) return callback(false);
    if (permission === 'media') {
      const types = details.mediaTypes || [];
      const audioOnly = types.length > 0 && types.every((t) => t === 'audio');
      if (!audioOnly) return callback(false);
      if (process.platform === 'darwin') {
        systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
        return;
      }
      return callback(true);
    }
    callback(permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (permission === 'media') return !!wc && ours(wc) && details.mediaType !== 'video';
    return false;
  });
}

// ---------------------------------------------------------------- auto-update
let updateState = null;
function sendUpdate(ev) {
  updateState = ev;
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('tonecraft:update', ev);
}

function setupUpdates() {
  ipcMain.on('tonecraft:version', (e) => (e.returnValue = app.getVersion()));
  ipcMain.handle('tonecraft:update-state', () => updateState);
  ipcMain.on('tonecraft:open-releases', () => shell.openExternal(RELEASES));
  if (!app.isPackaged || process.env.TONECRAFT_NO_UPDATES) {
    ipcMain.on('tonecraft:check-updates', () => {});
    ipcMain.on('tonecraft:install-update', () => {});
    return;
  }
  const { autoUpdater } = require('electron-updater');
  // Self-updating needs a code-signed app on macOS and an installed (not portable) app on
  // Windows; in those cases ToneCraft only tells the user and links to the download.
  const manual = process.platform === 'darwin' || !!process.env.PORTABLE_EXECUTABLE_DIR;
  autoUpdater.autoDownload = !manual;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;
  autoUpdater.on('checking-for-update', () => sendUpdate({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => sendUpdate({ state: 'none' }));
  autoUpdater.on('update-available', (info) => sendUpdate({ state: manual ? 'manual' : 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', version: updateState && updateState.version, percent: p.percent }));
  autoUpdater.on('update-downloaded', (info) => sendUpdate({ state: 'ready', version: info.version }));
  autoUpdater.on('error', (err) => sendUpdate({ state: 'error', message: String((err && err.message) || err) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  ipcMain.on('tonecraft:check-updates', check);
  ipcMain.on('tonecraft:install-update', () => autoUpdater.quitAndInstall(false, true));
  setTimeout(check, 5000);
  setInterval(check, 4 * 60 * 60 * 1000);
}

app.on('second-instance', () => {
  const [w] = BrowserWindow.getAllWindows();
  if (w) {
    if (w.isMinimized()) w.restore();
    w.focus();
  }
});

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }
  serveDist();
  setupPermissions();
  setupUpdates();
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
