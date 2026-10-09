const { app, BrowserWindow, dialog, globalShortcut, ipcMain, session, shell, webContents } = require('electron');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const pkg = require('../package.json');

const PYTHON_PORT = 8766;
const UPDATE_REPO = 'georgeatlumina/Eve_Corp_Buyback';
const APP_META = { version: pkg.version || '', author: pkg.author || '' };

ipcMain.handle('app:meta', () => APP_META);
ipcMain.handle('open-external', (_event, url) => shell.openExternal(url));
// Open an external URL in its own in-app window (the "new window" link mode and
// the side panel's pop-out target). Own session partition so logins persist.
ipcMain.handle('open-link-window', (_event, url) => {
  if (!/^https?:\/\//i.test(url || '')) return;
  const win = new BrowserWindow({
    width: 1100,
    height: 850,
    title: 'Link viewer',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#1e1e1e',
    webPreferences: { contextIsolation: true, nodeIntegration: false, partition: 'persist:linkview' },
  });
  win.loadURL(url);
});
// Pop a single tab out into its own window. Loads the same index.html with a
// ?popout=<tab> query; the renderer hides the app chrome and shows just that
// tab. Same preload, so it talks to the shared sidecar on 127.0.0.1:8766.
ipcMain.handle('pop-out-tab', (_event, tab, opts) => {
  if (!/^[a-z0-9-]+$/.test(tab || '')) return;
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    title: 'Naval Defence — pop-out',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  const fileUrl = require('url').pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).href;
  let query = `?popout=${encodeURIComponent(tab)}`;
  // Optional memory slot to auto-load in the popped-out planner window.
  const mem = opts && Number.isInteger(opts.mem) ? opts.mem : null;
  if (mem != null && mem >= 0 && mem <= 99) query += `&mem=${mem}`;
  win.loadURL(`${fileUrl}${query}`);
});
// Keep a popped-out tab above other windows — the same "watch it while you fly"
// job the overlay does, for a full tab. Scoped to the calling window, so each
// pop-out pins independently.
// Main-window always-on-top, driven by the Config tab toggle.
ipcMain.handle('app:always-on-top', (_event, on) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(!!on, 'screen-saver');
  return !!on;
});

ipcMain.handle('popout:pin', (event, on) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(!!on, 'screen-saver');
  return !!on;
});
ipcMain.handle('app:check-update', () => checkForUpdate({ interactive: true }));
// What the header badge reads on load — a renderer that finishes loading after
// the startup check would otherwise never hear about an update already found.
ipcMain.handle('app:pending-update', () => pendingUpdate);
ipcMain.handle('app:install-version', (_event, tag) => installVersion(tag));
let pythonProcess = null;
let mainWindow = null;
let splashWindow = null;
let calculatorWindow = null;
let overlayWindow = null;
let aaWindow = null;
let sidecarLogPath = null;

const AA_BASE_URL = 'https://auth.navaldefence.org/';
const AA_SESSION_PARTITION = 'persist:aa-auth';

function ensureLogPath() {
  if (sidecarLogPath) return sidecarLogPath;
  const dir = app.getPath('userData');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  sidecarLogPath = path.join(dir, 'sidecar.log');
  return sidecarLogPath;
}

function logSidecar(line) {
  const ts = new Date().toISOString();
  const text = `${ts} ${line}\n`;
  try {
    fs.appendFileSync(ensureLogPath(), text);
  } catch (_) {}
  process.stdout.write && process.stdout.write(text);
}

// Lets the renderer append diagnostic lines to the same sidecar.log, so
// otherwise-invisible client-side state (e.g. a stuck progress bar) can be
// inspected after the fact without driving the live window.
ipcMain.handle('log:append', (_event, line) => logSidecar(String(line)));

function killOrphanSidecars() {
  // Defensive: a previous app instance that crashed (or was force-quit via Task
  // Manager) can leave its python child running and still bound to port 8766.
  // The fresh sidecar then fails with WSAEADDRINUSE / EADDRINUSE and exits,
  // while the orphan keeps serving traffic from older code (e.g. missing
  // /api/pinned, /api/contracts/scan). Sweep any leftovers before we spawn.
  // The current run's pythonProcess (if any) is killed first to avoid
  // self-targeting on hot-reload from `app.relaunch()`.
  if (pythonProcess && !pythonProcess.killed) {
    try { pythonProcess.kill(); } catch (_) {}
    pythonProcess = null;
  }
  try {
    if (process.platform === 'win32') {
      // /F = force, /T = also kill child processes, /IM matches by image name.
      // Returns 128 / "process not found" when there's nothing to kill — fine.
      const r = spawnSync('taskkill', ['/F', '/T', '/IM', 'sidecar.exe'], {
        windowsHide: true,
      });
      if (r.status === 0) logSidecar('killed orphan sidecar.exe via taskkill');
    } else {
      // pkill returns 1 when no matches; ignore. Match against the basename
      // only so dev `python3 server.py` runs aren't caught.
      const r = spawnSync('pkill', ['-x', 'sidecar'], { windowsHide: true });
      if (r.status === 0) logSidecar('killed orphan sidecar via pkill');
    }
  } catch (err) {
    logSidecar(`orphan cleanup failed (non-fatal): ${err.message || err}`);
  }
}

function startPythonSidecar() {
  // Truncate previous log on each startup so the file always reflects this run.
  try { fs.writeFileSync(ensureLogPath(), ''); } catch (_) {}

  killOrphanSidecars();

  const userDataDir = path.join(app.getPath('userData'), 'eve_auth');
  const env = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    EVE_BUYBACK_DATA_DIR: userDataDir,
  };

  // Use piped stdio rather than 'inherit'. When Electron is launched from a
  // GUI shortcut on Windows the parent has no real stdout/stderr to inherit,
  // and the child can fail silently. Piping lets us capture the streams.
  const spawnOpts = {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  };

  let sidecarPath, sidecarArgs;
  if (app.isPackaged) {
    const sidecarName = process.platform === 'win32' ? 'sidecar.exe' : 'sidecar';
    sidecarPath = path.join(process.resourcesPath, 'python-sidecar', sidecarName);
    sidecarArgs = [];
  } else {
    sidecarPath = process.env.PYTHON_BIN || 'python3';
    sidecarArgs = [path.join(__dirname, '..', 'python', 'server.py')];
  }

  logSidecar(`spawning: ${sidecarPath} ${sidecarArgs.join(' ')}`);
  logSidecar(`exists: ${fs.existsSync(sidecarPath)}`);
  logSidecar(`userData: ${userDataDir}`);

  try {
    pythonProcess = spawn(sidecarPath, sidecarArgs, spawnOpts);
  } catch (err) {
    logSidecar(`spawn threw: ${err.stack || err}`);
    return;
  }

  pythonProcess.stdout.on('data', (d) => logSidecar(`stdout: ${String(d).trimEnd()}`));
  pythonProcess.stderr.on('data', (d) => logSidecar(`stderr: ${String(d).trimEnd()}`));
  pythonProcess.on('error', (err) => logSidecar(`spawn error event: ${err.stack || err}`));
  pythonProcess.on('exit', (code, signal) => {
    logSidecar(`exit code=${code} signal=${signal}`);
    pythonProcess = null;
  });
}

async function waitForSidecar(onTick) {
  const maxAttempts = 60;
  for (let i = 0; i < maxAttempts; i++) {
    if (onTick) onTick(i, maxAttempts);
    try {
      // 127.0.0.1, not localhost: the sidecar binds 127.0.0.1, and on hosts
      // where localhost resolves to ::1 first, Node 18's fetch (autoSelectFamily
      // off) never falls back to IPv4 — every poll ECONNREFUSEs and this times
      // out after 30s while the sidecar was listening the whole time.
      const res = await fetch(`http://127.0.0.1:${PYTHON_PORT}/api/health`);
      if (res.ok) {
        logSidecar(`health OK on 127.0.0.1:${PYTHON_PORT} after ~${i * 0.5}s`);
        return;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Python sidecar did not respond on /api/health within 30s');
}

let splashReady = false;
const splashPending = [];

function emitSplash(pct, step) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  if (!splashReady) {
    splashPending.push({ pct, step });
    return;
  }
  try {
    splashWindow.webContents.send('splash:progress', { pct, step });
  } catch (_) {}
}

function flushSplashPending() {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  // Coalesce to the latest pct and latest non-null step so we don't replay stale text.
  let pct = null;
  let step = null;
  for (const ev of splashPending) {
    if (typeof ev.pct === 'number') pct = ev.pct;
    if (typeof ev.step === 'string') step = ev.step;
  }
  splashPending.length = 0;
  if (pct != null || step != null) {
    try { splashWindow.webContents.send('splash:progress', { pct, step }); } catch (_) {}
  }
}

function createSplashWindow() {
  splashReady = false;
  splashPending.length = 0;
  splashWindow = new BrowserWindow({
    width: 560,
    height: 230,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: false,
    title: 'Naval Defence Alliance Management Tool',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'splash-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  splashWindow.setMenuBarVisibility(false);
  splashWindow.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'));
  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.show();
  });
  splashWindow.webContents.once('did-finish-load', () => {
    splashReady = true;
    try { splashWindow.webContents.send('splash:meta', APP_META); } catch (_) {}
    flushSplashPending();
  });
  splashWindow.on('closed', () => { splashWindow = null; splashReady = false; });
}

function closeSplashWindow() {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  try { splashWindow.close(); } catch (_) {}
  splashWindow = null;
}

function createWindow() {
  // Default to a comfortable size for at least a 13" laptop (~1280×800 logical),
  // but clamp to the available screen so it still fits smaller displays.
  const work = require('electron').screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(1280, work.width),
    height: Math.min(860, work.height),
    center: true,
    title: 'Naval Defence Alliance Management Tool',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    show: false,
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The SMT intel alarm plays without a click first, which Chromium blocks
      // by default.
      autoplayPolicy: 'no-user-gesture-required',
      webviewTag: true, // in-app side-panel link viewer (<webview> in renderer)
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // The overlay is a satellite of the main window - don't leave it floating
  // (and holding the app open) once the app window itself is gone.
  mainWindow.on('closed', () => { mainWindow = null; closeOverlayWindow(); });
  mainWindow.once('ready-to-show', () => {
    emitSplash(100, 'Ready');
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    // Small delay so users see the bar hit 100% before the splash vanishes.
    setTimeout(closeSplashWindow, 180);
  });
}

// ================= SMT intel overlay =================
// A frameless, transparent, always-on-top window meant to sit over the EVE
// client: it draws the systems within N jumps of your character and lights them
// up as intel and kills land. Its geometry and prefs live in
// userData/overlay.json so it comes back exactly where you left it.

const OVERLAY_DEFAULTS = {
  width: 460, height: 500, x: null, y: null,
  jumps: 6, opacity: 0.9, clickThrough: false, alwaysOnTop: true,
  labels: true, feed: true, follow: true, system: '', muted: false, mode: 'radial',
  zoom: 1, labelScale: 1, watchPin: false, activity: false, jumpRange: false,
};

function overlayStatePath() {
  return path.join(app.getPath('userData'), 'overlay.json');
}

function readOverlayState() {
  try {
    const raw = JSON.parse(fs.readFileSync(overlayStatePath(), 'utf-8'));
    return { ...OVERLAY_DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  } catch (_) {
    return { ...OVERLAY_DEFAULTS };
  }
}

function writeOverlayState(patch) {
  const next = { ...readOverlayState(), ...(patch || {}) };
  try {
    fs.writeFileSync(overlayStatePath(), JSON.stringify(next, null, 2));
  } catch (e) {
    logSidecar(`overlay: failed to save state: ${e.message}`);
  }
  return next;
}

// Remember where the user parked it (and at what size) on move/resize rather
// than on close, so a crash or a kill still leaves the last position behind.
function saveOverlayBounds() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const b = overlayWindow.getBounds();
  writeOverlayState({ x: b.x, y: b.y, width: b.width, height: b.height });
}

function setOverlayClickThrough(on) {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  // forward:true keeps mousemove flowing to the renderer, so the overlay can
  // momentarily re-enable hit-testing while the pointer is over its toolbar.
  overlayWindow.setIgnoreMouseEvents(!!on, { forward: true });
  writeOverlayState({ clickThrough: !!on });
}

// Click-through makes the whole window transparent to the mouse, which would
// also swallow the button that turns it back off - so bind a global hotkey as
// the way out, plus Ctrl+Alt+M to hide/show the overlay entirely.
function registerOverlayShortcuts() {
  try {
    globalShortcut.register('Control+Alt+O', () => {
      if (!overlayWindow || overlayWindow.isDestroyed()) return;
      const on = !readOverlayState().clickThrough;
      setOverlayClickThrough(on);
      overlayWindow.webContents.send('overlay:click-through', on);
    });
    globalShortcut.register('Control+Alt+M', () => {
      if (!overlayWindow || overlayWindow.isDestroyed()) { openOverlayWindow(); return; }
      if (overlayWindow.isVisible()) { overlayWindow.hide(); broadcastOverlayState(false); }
      else { overlayWindow.showInactive(); broadcastOverlayState(true); }
    });
  } catch (e) {
    logSidecar(`overlay: hotkey registration failed: ${e.message}`);
  }
}

// Only one window should sound the intel alarm. The overlay takes it while
// it's open (it's the one you're looking at); the main window takes it back
// when the overlay closes.
function broadcastOverlayState(open) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('overlay:state', !!open); } catch (_) {}
  }
}

// Alarm settings changed in the main window — push them to the overlay rather
// than making it wait for its next settings poll.
ipcMain.on('smt:alerts-changed', () => {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    try { overlayWindow.webContents.send('smt:alerts-changed'); } catch (_) {}
  }
});

// The watchlist can be edited from either side — starred on the map, or
// right-clicked in the overlay — so unlike the alarm settings this has to reach
// every window, pop-outs included, not just the overlay. The sender already
// knows.
ipcMain.on('smt:watchlist-changed', (event) => {
  for (const wc of webContents.getAllWebContents()) {
    if (wc === event.sender || wc.isDestroyed()) continue;
    try { wc.send('smt:watchlist-changed'); } catch (_) { /* window going away */ }
  }
});

// Let the user point the alarm at their own sound file.
ipcMain.handle('smt:pick-sound', async () => {
  const r = await dialog.showOpenDialog(mainWindow || undefined, {
    title: 'Pick an alarm sound',
    properties: ['openFile'],
    filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'ogg', 'm4a', 'flac'] }],
  });
  return r.canceled || !r.filePaths.length ? '' : r.filePaths[0];
});

function openOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (!overlayWindow.isVisible()) { overlayWindow.showInactive(); broadcastOverlayState(true); }
    overlayWindow.focus();
    return;
  }
  const st = readOverlayState();
  const work = require('electron').screen.getPrimaryDisplay().workArea;
  overlayWindow = new BrowserWindow({
    width: Math.max(280, Math.min(st.width, work.width)),
    height: Math.max(220, Math.min(st.height, work.height)),
    x: Number.isInteger(st.x) ? st.x : undefined,
    y: Number.isInteger(st.y) ? st.y : undefined,
    title: 'SMT intel overlay',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    minWidth: 280,
    minHeight: 220,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  overlayWindow.setMenuBarVisibility(false);
  // 'screen-saver' level so it stays above a windowed-fullscreen EVE client.
  overlayWindow.setAlwaysOnTop(!!st.alwaysOnTop, 'screen-saver');
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.setOpacity(Math.max(0.2, Math.min(1, st.opacity)));
  if (st.clickThrough) overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.loadFile(path.join(__dirname, '..', 'renderer', 'overlay.html'));
  // showInactive: popping the overlay must never steal focus from EVE.
  overlayWindow.once('ready-to-show', () => {
    if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.showInactive();
    broadcastOverlayState(true);
  });
  overlayWindow.on('moved', saveOverlayBounds);
  overlayWindow.on('resized', saveOverlayBounds);
  overlayWindow.on('closed', () => {
    overlayWindow = null;
    broadcastOverlayState(false);
    globalShortcut.unregister('Control+Alt+O');
    globalShortcut.unregister('Control+Alt+M');
  });
  registerOverlayShortcuts();
}

function closeOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  saveOverlayBounds();
  try { overlayWindow.close(); } catch (_) {}
  overlayWindow = null;
}

ipcMain.handle('overlay:open', () => {
  // Also the guaranteed way out of click-through. The overlay's own hover
  // escape needs setIgnoreMouseEvents({forward}), which is macOS/Windows only,
  // and the Ctrl+Alt+O hotkey needs a global-shortcut-capable session (X11, not
  // Wayland) — so on Linux this button can be the only reachable release.
  if (overlayWindow && !overlayWindow.isDestroyed() && readOverlayState().clickThrough) {
    setOverlayClickThrough(false);
    try { overlayWindow.webContents.send('overlay:click-through', false); } catch (_) {}
  }
  openOverlayWindow();
});
ipcMain.handle('overlay:close', () => { closeOverlayWindow(); });
ipcMain.handle('overlay:state', () => readOverlayState());
ipcMain.handle('overlay:save', (_event, patch) => writeOverlayState(patch || {}));
ipcMain.handle('overlay:opacity', (_event, value) => {
  const v = Math.max(0.2, Math.min(1, Number(value) || 1));
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.setOpacity(v);
  writeOverlayState({ opacity: v });
});
ipcMain.handle('overlay:always-on-top', (_event, on) => {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.setAlwaysOnTop(!!on, 'screen-saver');
  writeOverlayState({ alwaysOnTop: !!on });
});
ipcMain.handle('overlay:click-through', (_event, on) => { setOverlayClickThrough(on); });
// While click-through is on, the renderer flips hit-testing back on as the
// pointer crosses its toolbar, so the controls stay usable without the hotkey.
ipcMain.on('overlay:hover-ui', (_event, over) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (!readOverlayState().clickThrough) return;
  overlayWindow.setIgnoreMouseEvents(!over, { forward: true });
});

function openCalculatorWindow() {
  if (calculatorWindow && !calculatorWindow.isDestroyed()) {
    calculatorWindow.focus();
    return;
  }
  calculatorWindow = new BrowserWindow({
    width: 280,
    height: 470,
    title: 'Calculator',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    resizable: true,
    minimizable: true,
    maximizable: false,
    alwaysOnTop: true,
    parent: mainWindow || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  calculatorWindow.setMenuBarVisibility(false);
  calculatorWindow.loadFile(path.join(__dirname, '..', 'renderer', 'calculator.html'));
  calculatorWindow.on('closed', () => { calculatorWindow = null; });
}

ipcMain.handle('open-calculator', () => {
  openCalculatorWindow();
});

function openAaWindow() {
  if (aaWindow && !aaWindow.isDestroyed()) {
    aaWindow.focus();
    return;
  }
  const aaSession = session.fromPartition(AA_SESSION_PARTITION);
  aaWindow = new BrowserWindow({
    width: 1200,
    height: 850,
    title: 'Alliance Auth',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    parent: mainWindow || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      session: aaSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  aaWindow.setMenuBarVisibility(false);
  aaWindow.loadURL(AA_BASE_URL);
  aaWindow.webContents.openDevTools({ mode: 'right' });
  aaWindow.on('closed', () => { aaWindow = null; });
}

ipcMain.handle('aa:open', () => {
  openAaWindow();
});

ipcMain.handle('aa:logout', async () => {
  const aaSession = session.fromPartition(AA_SESSION_PARTITION);
  await aaSession.clearStorageData();
  if (aaWindow && !aaWindow.isDestroyed()) aaWindow.close();
});

ipcMain.handle('aa:fetch-html', async (_event, urlPath) => {
  const aaSession = session.fromPartition(AA_SESSION_PARTITION);
  const url = new URL(urlPath || '/', AA_BASE_URL).toString();
  try {
    const res = await aaSession.fetch(url, { redirect: 'follow' });
    const html = await res.text();
    return { ok: res.ok, status: res.status, finalUrl: res.url || url, html };
  } catch (err) {
    return { ok: false, status: 0, finalUrl: url, html: '', error: String(err && err.message || err) };
  }
});

// Form-encoded POST through the same authed AA session (Django needs the
// csrfmiddlewaretoken field + csrftoken cookie [sent automatically with the
// session] + a Referer header for HTTPS POSTs). Used by the SRP tab to
// approve / reject / set-value / remove requests.
ipcMain.handle('aa:post-form', async (_event, { path, fields, referer } = {}) => {
  const aaSession = session.fromPartition(AA_SESSION_PARTITION);
  const url = new URL(path || '/', AA_BASE_URL).toString();
  const refUrl = new URL(referer || path || '/', AA_BASE_URL).toString();
  const body = new URLSearchParams(fields || {}).toString();
  try {
    const res = await aaSession.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: refUrl,
      },
      body,
      redirect: 'follow',
    });
    const html = await res.text();
    return { ok: res.ok, status: res.status, finalUrl: res.url || url, html };
  } catch (err) {
    return { ok: false, status: 0, finalUrl: url, html: '', error: String(err && err.message || err) };
  }
});

app.whenReady().then(async () => {
  createSplashWindow();
  emitSplash(5, 'Initializing…');
  startPythonSidecar();
  emitSplash(12, 'Starting Python sidecar…');
  try {
    await waitForSidecar((i, max) => {
      // Map poll attempts 0..max onto 12..88% so the bar moves visibly during the wait.
      const pct = 12 + (i / max) * 76;
      const secs = (i * 0.5).toFixed(1);
      emitSplash(pct, `Waiting for backend (${secs}s)…`);
    });
    emitSplash(92, 'Backend ready · loading interface…');
  } catch (e) {
    logSidecar(`waitForSidecar: ${e.message}`);
    emitSplash(92, 'Backend slow to respond · loading interface…');
  }
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  // Update check runs in the background after the window is visible so we
  // don't block startup. Errors are swallowed (logged to sidecar.log only).
  // First check fires 2s after startup, then re-checks every hour so users
  // who leave the app open for days still notice a release. Background checks
  // never open a dialog — they light the header badge and leave the timing to
  // the user.
  const runUpdateCheck = () =>
    checkForUpdate().catch((e) => logSidecar(`update check threw: ${e}`));
  setTimeout(runUpdateCheck, 2000);
  setInterval(runUpdateCheck, 60 * 60 * 1000);
});


// ---------- Auto-update (download-and-open flow) ----------

// Guards against a second click stacking another dialog on the first.
let updateDialogOpen = false;
// The update the header badge is advertising, or null when we're current.
let pendingUpdate = null;

// Interrupting someone mid-fleet with a modal is the wrong trade for something
// that can wait; the badge pulses in the header until they choose to act on it.
function setPendingUpdate(info) {
  pendingUpdate = info;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('app:update-available', info); } catch (_) { /* window going away */ }
  }
}

async function checkForUpdate({ interactive = false } = {}) {
  if (!app.isPackaged) {
    logSidecar('update check skipped (not packaged)');
    if (interactive) {
      await dialog.showMessageBox(mainWindow || null, {
        type: 'info',
        title: 'Update check',
        message: 'Running an unpackaged build — auto-update is disabled.',
        detail: 'Update checks only work in installed releases (DMG / NSIS).',
        buttons: ['OK'],
      });
    }
    return;
  }
  if (updateDialogOpen) return;  // a previous tick is still waiting on the user
  let latest;
  try {
    latest = await httpsGetJson(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
  } catch (e) {
    logSidecar(`update check failed: ${e.message || e}`);
    if (interactive) {
      await dialog.showMessageBox(mainWindow || null, {
        type: 'warning',
        title: 'Update check failed',
        message: 'Could not reach GitHub to check for updates.',
        detail: String(e.message || e),
        buttons: ['OK'],
      });
    }
    return;
  }
  const current = app.getVersion();
  const latestTag = String(latest.tag_name || '').replace(/^v/, '');
  if (!latestTag) return;
  if (compareSemver(latestTag, current) <= 0) {
    logSidecar(`up to date (current=${current}, latest=${latestTag})`);
    setPendingUpdate(null);                 // clear a badge left by an earlier check
    if (interactive) {
      await dialog.showMessageBox(mainWindow || null, {
        type: 'info',
        title: 'Up to date',
        message: `You're running the latest version (${current}).`,
        buttons: ['OK'],
      });
    }
    return;
  }
  logSidecar(`update available: ${latestTag} (current ${current})`);

  const asset = pickPlatformAsset(latest.assets || []);
  if (!asset) {
    logSidecar('no matching asset for this platform');
    setPendingUpdate(null);                 // nothing installable — don't advertise it
    if (interactive) {
      await dialog.showMessageBox(mainWindow || null, {
        type: 'info',
        title: 'Update available',
        message: `${latestTag} is available, but no installer for your platform was attached to the release.`,
        buttons: ['OK'],
      });
    }
    return;
  }

  setPendingUpdate({ tag: latestTag, current, name: asset.name, size: asset.size || 0 });
  // A background check stops here: the badge is the notification. The download
  // only starts when the user asks for it — the badge, or ⟳ in the header.
  if (!interactive) return;

  updateDialogOpen = true;
  let confirm;
  try {
    confirm = await dialog.showMessageBox(mainWindow || null, {
      type: 'info',
      title: 'Update available',
      message: `Naval Defence Alliance Management Tool ${latestTag} is available`,
      detail: `You are running ${current}. Download the new ${asset.name} (~${Math.round((asset.size || 0) / 1024 / 1024)} MB)?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
  } finally {
    updateDialogOpen = false;
  }
  if (confirm.response !== 0) return;

  const destPath = path.join(app.getPath('downloads'), asset.name);
  try {
    await downloadToFile(asset.browser_download_url, destPath);
  } catch (e) {
    dialog.showErrorBox('Download failed', String(e.message || e));
    return;
  }

  const after = await dialog.showMessageBox(mainWindow || null, {
    type: 'info',
    title: 'Update downloaded',
    message: `${asset.name} saved to your Downloads folder.`,
    detail:
      process.platform === 'darwin'
        ? 'Open the .dmg and drag the new app into Applications, then re-launch.'
        : process.platform === 'linux'
          ? (/\.rpm$/i.test(asset.name)
              ? `Install it with your package manager, e.g.\n  sudo rpm -U "${destPath}"\n(or: sudo zypper install / sudo dnf install), then re-launch.`
              : `Install it with your package manager, e.g.\n  sudo apt install "${destPath}"\n(or double-click it in your software centre), then re-launch.`)
          : 'Run the installer to complete the update. The app will close so the installer can replace it.',
    buttons: ['Open & quit', 'Show in folder', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  });
  if (after.response === 0) {
    // The sidecar is a separate process; if it's still alive the Windows
    // installer can't overwrite the locked sidecar.exe and the update silently
    // keeps the OLD sidecar (e.g. on the previous port). Kill the whole tree
    // first so the installer replaces every file, including the sidecar.
    killOrphanSidecars();
    await shell.openPath(destPath);
    setTimeout(() => app.quit(), 500);
  } else if (after.response === 1) {
    shell.showItemInFolder(destPath);
  }
}

// Install (or roll back to) a specific release by tag — powers the Settings
// page's version picker. Same download+run flow as checkForUpdate, but for an
// explicitly chosen version, which may be older than the one installed.
async function installVersion(tag) {
  const clean = String(tag || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(clean)) return;
  if (!app.isPackaged) {
    await dialog.showMessageBox(mainWindow || null, {
      type: 'info', title: 'Version switch',
      message: 'Running an unpackaged build — installing a specific version is disabled.',
      detail: 'This only works in installed releases (DMG / NSIS / deb / rpm).',
      buttons: ['OK'],
    });
    return;
  }
  const current = app.getVersion();
  if (clean === current) return;
  let release;
  try {
    release = await httpsGetJson(`https://api.github.com/repos/${UPDATE_REPO}/releases/tags/v${clean}`);
  } catch (e) {
    dialog.showErrorBox('Version lookup failed', `Couldn't fetch release v${clean}: ${e.message || e}`);
    return;
  }
  const asset = pickPlatformAsset(release.assets || []);
  if (!asset) {
    await dialog.showMessageBox(mainWindow || null, {
      type: 'info', title: 'No installer',
      message: `v${clean} has no installer for your platform attached.`, buttons: ['OK'],
    });
    return;
  }
  const down = compareSemver(clean, current) < 0;
  if (updateDialogOpen) return;
  updateDialogOpen = true;
  let confirm;
  try {
    confirm = await dialog.showMessageBox(mainWindow || null, {
      type: 'warning',
      title: down ? 'Roll back version' : 'Switch version',
      message: `${down ? 'Roll back to' : 'Switch to'} version ${clean}?`,
      detail: `You are running ${current}. This downloads ${asset.name} (~${Math.round((asset.size || 0) / 1024 / 1024)} MB) and runs the installer to replace your current install.`,
      buttons: [down ? 'Download & roll back' : 'Download & install', 'Cancel'],
      defaultId: 0, cancelId: 1,
    });
  } finally {
    updateDialogOpen = false;
  }
  if (confirm.response !== 0) return;
  const destPath = path.join(app.getPath('downloads'), asset.name);
  try {
    await downloadToFile(asset.browser_download_url, destPath);
  } catch (e) {
    dialog.showErrorBox('Download failed', String(e.message || e));
    return;
  }
  const after = await dialog.showMessageBox(mainWindow || null, {
    type: 'info', title: 'Downloaded',
    message: `${asset.name} saved to your Downloads folder.`,
    detail: process.platform === 'darwin'
      ? 'Open the .dmg and drag the app into Applications, then re-launch.'
      : process.platform === 'linux'
        ? 'Install it with your package manager, then re-launch.'
        : 'Run the installer to complete the switch. The app will close so the installer can replace it.',
    buttons: ['Open & quit', 'Show in folder', 'Cancel'],
    defaultId: 0, cancelId: 2,
  });
  if (after.response === 0) {
    killOrphanSidecars();
    await shell.openPath(destPath);
    setTimeout(() => app.quit(), 500);
  } else if (after.response === 1) {
    shell.showItemInFolder(destPath);
  }
}

// Which Linux package format matches this machine: 'deb' (Debian/Ubuntu) or
// 'rpm' (Fedora/RHEL/openSUSE). We ship both, so pick the one the system can
// actually install. Prefer /etc/os-release (the modern standard), then fall
// back to package-manager presence, then to legacy release files. Defaults to
// 'deb' since Debian/Ubuntu derivatives dominate the desktop.
function detectLinuxPackageKind() {
  try {
    const osRelease = fs.readFileSync('/etc/os-release', 'utf8').toLowerCase();
    const idMatch = osRelease.match(/^id(?:_like)?=(.*)$/gm) || [];
    const ids = idMatch.join(' ');
    if (/\b(fedora|rhel|centos|suse|opensuse|mandriva|amzn)\b/.test(ids)) return 'rpm';
    if (/\b(debian|ubuntu)\b/.test(ids)) return 'deb';
  } catch (_) { /* no os-release — fall through */ }
  try {
    if (spawnSync('rpm', ['--version'], { windowsHide: true }).status === 0
        && spawnSync('dpkg', ['--version'], { windowsHide: true }).status !== 0) {
      return 'rpm';
    }
  } catch (_) { /* ignore */ }
  if (fs.existsSync('/etc/redhat-release') || fs.existsSync('/etc/SuSE-release')) return 'rpm';
  return 'deb';
}

function pickPlatformAsset(assets) {
  if (process.platform === 'darwin') {
    return assets.find((a) => /\.dmg$/i.test(a.name) && !/\.blockmap$/i.test(a.name));
  }
  if (process.platform === 'win32') {
    return assets.find((a) => /\.exe$/i.test(a.name) && !/\.blockmap$/i.test(a.name));
  }
  if (process.platform === 'linux') {
    const kind = detectLinuxPackageKind();
    const ext = kind === 'rpm' ? /\.rpm$/i : /\.deb$/i;
    // Fall back to the other format if the preferred one wasn't attached.
    return assets.find((a) => ext.test(a.name))
      || assets.find((a) => /\.(deb|rpm)$/i.test(a.name))
      || null;
  }
  return null;
}

function httpsGetJson(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'EveCorpBuyback', Accept: 'application/vnd.github+json' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          httpsGetJson(res.headers.location, redirects - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let data = '';
        res.on('data', (d) => { data += d; });
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      })
      .on('error', reject);
  });
}

function downloadToFile(url, destPath, redirects = 5) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'EveCorpBuyback', Accept: 'application/octet-stream' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          downloadToFile(res.headers.location, destPath, redirects - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const out = fs.createWriteStream(destPath);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(destPath)));
        out.on('error', (err) => {
          fs.unlink(destPath, () => reject(err));
        });
      })
      .on('error', reject);
  });
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map((p) => parseInt(p, 10) || 0);
  const pb = String(b).split('.').map((p) => parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

app.on('window-all-closed', () => {
  // Full-tree kill (not just the bootloader): a lingering sidecar child would
  // keep port 8766 bound and hold sidecar.exe locked against a fresh installer.
  killOrphanSidecars();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  globalShortcut.unregisterAll();
  killOrphanSidecars();
});
