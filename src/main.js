'use strict';
const {
  app, BrowserWindow, WebContentsView, session, ipcMain, dialog,
  nativeTheme, shell, screen, Tray, Menu, nativeImage, globalShortcut,
  clipboard, Notification, net: electronNet,
} = require('electron');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { hashPassword, verifyPassword } = require('./lib/password');
const { buildZip, parseZip, collectDir } = require('./lib/zipstore');
const { newAccount, proxyRules, reorder, accountMode } = require('./lib/accounts');
const { parseVlessLink, buildXrayConfig } = require('./lib/vless');
const { sharedExitIds, parseBatchImport } = require('./lib/conflicts');
const updateLib = require('./lib/update');
const features = require('./lib/features');

// v1.3.4: hover-to-unmute video previews. The hover is a real user
// gesture, but Chromium's autoplay policy can still block unmuting a
// video that started muted; relax it so hover audio actually plays.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const HOME_URL = 'https://muse.ai';
// Login flows may open a popup on an identity provider. Those must stay
// inside this account's session, otherwise the sign-in result never comes
// back to the shell (opening them in the system browser breaks login).
const AUTH_HOST_SUFFIXES = [
  'muse.ai', 'meta.com', 'facebook.com', 'instagram.com',
  'google.com', 'apple.com', 'microsoftonline.com', 'live.com',
  'github.com',
];
function isAuthHost(host) {
  return AUTH_HOST_SUFFIXES.some((d) => host === d || host.endsWith('.' + d));
}
const SLEEP_CHOICES = [0, 5, 10, 20, 30]; // minutes; 0 = never sleep

let mainWindow = null;
let accounts = [];
let settings = {
  bounds: null, lastAccountId: null, splitAccountId: null, password: null,
  downloadDir: null, // null = system Downloads folder
  downloadAsk: true, // ask save location on every download
  closeToTray: true, // red button hides to tray instead of quitting
  globalShortcut: true, // Ctrl+Alt+M show/hide
  openAtLogin: false,
  alwaysOnTop: false,
  externalInBrowser: true, // non-muse.ai links open in system browser
  theme: 'system', // legacy 'system'|'light'|'dark', kept in sync with uiTheme
  uiTheme: null, // v1.3.1: macos|darkpro|cream|swiss|lavender|strawberry|matcha|honey|latte (null = migrate)
  bgPreset: 'default', // default|ocean|sunset|forest|night|white|black|custom
  bgDim: 0, // background dim overlay strength, 0-80 (%)
  sleepMinutes: 10, // inactive view sleep delay; 0 = never (v1.2)
  notifyReply: true, // system notification when a background account replies
  notifySound: false, // notification sound (default silent)
  notifyPopup: true, // v1.3.4: in-shell bottom-right reply popup cards
  hoverVideoAudio: true, // v1.3.4: unmute video preview on mouse hover
  updateCheck: true, // auto-check GitHub Releases on startup
  updatePopup: true, // v1.3.5: popup dialog when a new version is found
  updateRepo: updateLib.UPDATE_REPO, // "owner/repo" update source
  sidebarWidth: 232, sidebarCollapsed: false, // v1.3
  uiFontSize: 'medium', // small|medium|large
  sortMode: 'manual', // manual|recent|name
  groups: [], // [{id,name,collapsed}]
  snippets: [], // [{id,name,content}] 常用指令库
  screenshotMode: 'file', // file|clipboard
  avatarCacheVersion: 0, // v1.3.3: <2 = pre-fix avatar cache, cleared once
};
const THEME_MODES = ['system', 'light', 'dark'];
const UI_THEMES = ['macos', 'darkpro', 'cream', 'swiss',
  'lavender', 'strawberry', 'matcha', 'honey', 'latte'];
const UI_THEME_WINDOW_BG = {
  macos: '#ececf0', darkpro: '#131318', cream: '#fdf1e0', swiss: '#ffffff',
  lavender: '#f1ecfb', strawberry: '#fff3ec', matcha: '#f3f6ea',
  honey: '#fdf6e3', latte: '#f6efe6',
};
const BG_PRESETS = ['default', 'ocean', 'sunset', 'forest', 'night', 'white', 'black', 'custom'];
const BG_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];
const BG_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
let locked = false;
let quitting = false;
let tray = null;
const badgeSet = new Set(); // account ids with unread badge (for tray icon)

let activeId = null;
let splitId = null;
let layoutRects = { primary: null, secondary: null };
// id -> { view, lastActive, popped: BrowserWindow|null }
const views = new Map();

const userData = () => app.getPath('userData');
const accountsFile = () => path.join(userData(), 'accounts.json');
const settingsFile = () => path.join(userData(), 'settings.json');
const partitionOf = (id) => `persist:acct-${id}`;

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}
const saveAccounts = () => saveJson(accountsFile(), accounts);
const saveSettings = () => saveJson(settingsFile(), settings);

// ---------- appearance (theme / background) ----------

function sanitizeAppearance() {
  if (!THEME_MODES.includes(settings.theme)) settings.theme = 'system';
  // v1.3.1 migration: old forced-dark users land on B (darkpro),
  // everyone else on A (macos). After that uiTheme is authoritative
  // and legacy `theme` just mirrors it for downgrade compatibility.
  if (!UI_THEMES.includes(settings.uiTheme)) {
    settings.uiTheme = settings.theme === 'dark' ? 'darkpro' : 'macos';
  }
  settings.theme = settings.uiTheme === 'darkpro' ? 'dark' : 'light';
  if (!BG_PRESETS.includes(settings.bgPreset)) settings.bgPreset = 'default';
  const dim = Math.round(Number(settings.bgDim));
  settings.bgDim = Number.isFinite(dim) ? Math.min(80, Math.max(0, dim)) : 0;
}

function applyTheme() {
  sanitizeAppearance();
  nativeTheme.themeSource = settings.uiTheme === 'darkpro' ? 'dark' : 'light';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(UI_THEME_WINDOW_BG[settings.uiTheme]);
  }
}

// Custom background image lives in userData as background.<ext> (one file).
function bgImagePath() {
  for (const ext of BG_IMAGE_EXTS) {
    const p = path.join(userData(), 'background' + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
function removeBgImage() {
  for (const ext of BG_IMAGE_EXTS) {
    try { fs.unlinkSync(path.join(userData(), 'background' + ext)); } catch { /* none */ }
  }
}
function bgImageStamp() {
  const p = bgImagePath();
  if (!p) return 0;
  try { return Math.round(fs.statSync(p).mtimeMs); } catch { return 0; }
}

function accountById(id) {
  return accounts.find((a) => a.id === id) || null;
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// ---------- built-in xray (VLESS nodes) ----------
// One hidden xray child process serves every account in VLESS mode:
// one local SOCKS5 inbound per account, routed to that account's own
// node. No console window, no external scripts for the user to run.

let xrayChild = null;
let xrayPorts = new Map(); // accountId -> local socks port
let xrayError = null; // last user-facing error string, or null
let xrayAutoRestarted = false;
let xrayStopping = false; // true while we kill it on purpose (config change / quit)

function xrayExePath() {
  const exe = process.platform === 'win32' ? 'xray.exe' : 'xray';
  const candidates = [
    // packaged layout: resources/xray/xray.exe next to resources/app
    process.resourcesPath && path.join(process.resourcesPath, 'xray', exe),
    // dev layout: src/../xray/xray.exe
    path.join(__dirname, '..', 'xray', exe),
    path.join(__dirname, 'xray', exe),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function stopXray() {
  if (!xrayChild) return;
  xrayStopping = true;
  try { xrayChild.kill(); } catch { /* already gone */ }
  xrayChild = null;
}

function notifyXray(level, message) {
  xrayError = level === 'error' ? message : null;
  send('xray:notice', { level, message });
}

// Rebuild the xray config from current accounts and (re)start the child.
// Returns after spawn; session proxies are (re)applied by the caller.
async function syncXray() {
  const entries = [];
  const ports = new Map();
  for (const account of accounts) {
    if (accountMode(account) !== 'vless') continue;
    const parsed = parseVlessLink(account.nodeLink);
    if (!parsed.ok) continue; // invalid link: fail closed in applyProxy
    const port = xrayPorts.get(account.id) || (await freePort());
    ports.set(account.id, port);
    entries.push({ id: account.id, port, node: parsed.node });
  }
  xrayPorts = ports;

  stopXray();
  if (entries.length === 0) {
    xrayError = null;
    return;
  }
  const exe = xrayExePath();
  if (!exe) {
    notifyXray('error',
      '找不到内置的 xray.exe，VLESS 节点账号无法联网（已阻断直连防串 IP）。' +
      '请用 build-v3.bat 重新打包，或把 xray.exe 放到程序 resources\\xray 文件夹。');
    return;
  }
  const configPath = path.join(userData(), 'xray-config.json');
  fs.writeFileSync(configPath, JSON.stringify(buildXrayConfig(entries), null, 2), 'utf8');

  xrayStopping = false;
  const child = spawn(exe, ['run', '-c', configPath], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  xrayChild = child;
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });
  child.stdout.on('data', () => {});
  const startedAt = Date.now();
  child.on('error', (err) => {
    if (xrayChild === child) xrayChild = null;
    notifyXray('error', `内置 xray 启动失败：${err.message}`);
  });
  child.on('exit', (code) => {
    if (xrayChild === child) xrayChild = null;
    if (xrayStopping) return; // we killed it for a config change / quit
    // Unexpected exit: tell the user, auto-restart once.
    if (!xrayAutoRestarted && Date.now() - startedAt > 3000) {
      xrayAutoRestarted = true;
      notifyXray('error', '内置 xray 意外退出，正在自动重启一次…');
      syncXray().then(() => reapplyVlessProxies(true));
    } else {
      const detail = stderrTail.trim().split('\n').pop() || `退出码 ${code}`;
      notifyXray('error', `内置 xray 已退出，VLESS 节点账号暂时无法联网。${detail}`);
    }
  });
  // A child that survives a few seconds counts as healthy; allow a
  // future auto-restart again.
  setTimeout(() => {
    if (xrayChild === child) {
      xrayAutoRestarted = false;
      if (xrayError) notifyXray('ok', '内置 xray 已恢复运行');
    }
  }, 5000);

  // Wait until the local SOCKS ports actually accept connections before
  // returning, so account views never load muse.ai ahead of the proxy
  // (that race surfaced as muse.ai's 4xx block page on every entry).
  await Promise.all(entries.map(({ port }) => waitForPort(port, 6000)));
}

function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

// Re-apply session proxies for all VLESS accounts (after xray restart);
// optionally reload their pages so they pick up the working exit.
async function reapplyVlessProxies(reload) {
  for (const account of accounts) {
    if (accountMode(account) !== 'vless') continue;
    await applyProxy(account);
    if (reload) views.get(account.id)?.view.webContents.reload();
  }
}

// ---------- account views ----------

// muse.ai's front door rejects Electron's default user agent (4xx page),
// so present as a regular Chrome on Windows for every account session.
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

async function applyProxy(account) {
  const ses = session.fromPartition(partitionOf(account.id));
  ses.setUserAgent(CHROME_UA);
  const mode = accountMode(account);
  if (mode === 'vless') {
    const port = xrayPorts.get(account.id);
    // Fail closed when xray is unavailable: point at a dead local port
    // rather than leaking the account onto the direct connection.
    await ses.setProxy({ proxyRules: `socks5://127.0.0.1:${port || 9}` });
    return;
  }
  const rules = mode === 'proxy' ? proxyRules(account.proxy) : '';
  await ses.setProxy(rules ? { proxyRules: rules } : { mode: 'direct' });
}

function setZoom(account, factor) {
  const clamped = Math.max(0.5, Math.min(2, Math.round(factor * 10) / 10));
  account.zoom = clamped;
  saveAccounts();
  views.get(account.id)?.view.webContents.setZoomFactor(clamped);
  send('app:toast', {
    level: 'ok',
    message: `${account.name} 页面缩放 ${Math.round(clamped * 100)}%`,
  });
}

// accountId: the account this webContents belongs to, or null for the
// shell UI itself (zoom/find then apply to the active account).
function attachShortcuts(webContents, accountId) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
    const key = input.key.toLowerCase();
    const target = accountById(accountId || activeId);
    if (key === '=' || key === '+') {
      if (target) { event.preventDefault(); setZoom(target, (target.zoom || 1) + 0.1); }
      return;
    }
    if (key === '-') {
      if (target) { event.preventDefault(); setZoom(target, (target.zoom || 1) - 0.1); }
      return;
    }
    if (key === '0') {
      if (target) { event.preventDefault(); setZoom(target, 1); }
      return;
    }
    if (key === 'b') {
      event.preventDefault();
      showMainWindow();
      send('sidebar:toggle', {});
      return;
    }
    if (key === 's' && input.shift) {
      event.preventDefault();
      if (target) screenshotAccount(target.id);
      return;
    }
    if (key === 'f') {
      event.preventDefault();
      showMainWindow();
      send('find:open', {});
      return;
    }
    const n = parseInt(input.key, 10);
    if (n >= 1 && n <= 9 && accounts[n - 1]) {
      event.preventDefault();
      activateAccount(accounts[n - 1].id);
    }
  });
}

// "file.zip" -> "file (1).zip" -> "file (2).zip" ... never overwrite.
function uniquePath(dir, filename) {
  const ext = path.extname(filename);
  const base = filename.slice(0, filename.length - ext.length);
  let candidate = path.join(dir, filename);
  for (let n = 1; fs.existsSync(candidate); n += 1) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
  }
  return candidate;
}

const configuredSessions = new WeakSet();
const sessionAccount = new WeakMap(); // session -> accountId
function configureSession(ses, accountId) {
  if (accountId) sessionAccount.set(ses, accountId);
  if (configuredSessions.has(ses)) return;
  configuredSessions.add(ses);
  // Voice input / notifications / clipboard from muse.ai itself.
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    let host = '';
    try { host = new URL(details.requestingUrl || webContents.getURL()).hostname; } catch { /* ignore */ }
    const allowed = ['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen'];
    callback(isAuthHost(host) && allowed.includes(permission));
  });
  // Downloads (files Muse hands back): either ask where to save
  // (default, v1.0.1 behavior) or drop straight into the chosen
  // folder with auto-numbering instead of overwriting.
  ses.on('will-download', (_event, item) => {
    const owner = accountById(sessionAccount.get(ses));
    const dir = (owner && owner.downloadDir) || settings.downloadDir || app.getPath('downloads');
    if (settings.downloadAsk !== false) {
      item.setSaveDialogOptions({
        defaultPath: path.join(dir, item.getFilename()),
      });
    } else {
      try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
      item.setSavePath(uniquePath(dir, item.getFilename()));
    }
    item.once('done', (_e, state) => {
      if (state === 'completed') {
        const saved = item.getSavePath();
        send('app:toast', {
          level: 'ok',
          message: `下载完成：${path.basename(saved)}`,
        });
        try {
          if (Notification.isSupported()) {
            const n = new Notification({
              title: '下载完成',
              body: `${path.basename(saved)}（点击打开所在文件夹）`,
              icon: path.join(__dirname, 'assets', 'icon.png'),
            });
            n.on('click', () => shell.showItemInFolder(saved));
            n.show();
          }
        } catch { /* toast already shown */ }
      } else if (state === 'interrupted') {
        send('app:toast', {
          level: 'error',
          message: `下载失败：${item.getFilename()}`,
        });
      }
    });
  });
}

function createView(account) {
  const ses = session.fromPartition(partitionOf(account.id));
  const view = new WebContentsView({
    webPreferences: { session: ses, sandbox: true, contextIsolation: true },
  });
  const entry = { view, lastActive: Date.now(), popped: null, retries4xx: 0, crashTimes: [], avatarAt: 0 };
  views.set(account.id, entry);
  configureSession(ses, account.id);
  // Set UA on the webContents itself before any navigation: session-level
  // setUserAgent alone can miss the first load, and muse.ai's front door
  // answers Electron's default UA with a 4xx page.
  ses.setUserAgent(CHROME_UA);
  view.webContents.setUserAgent(CHROME_UA);

  // Self-heal: if muse.ai still answers with its 4xx block page (proxy
  // race on startup, stale cache), clear cache and reload a few times.
  view.webContents.on('did-finish-load', async () => {
    try {
      const text = await view.webContents.executeJavaScript(
        'document.body ? document.body.innerText.slice(0, 80) : ""'
      );
      if (typeof text === 'string' && text.includes('4xx Client Error')) {
        if (entry.retries4xx < 3) {
          entry.retries4xx += 1;
          await ses.clearCache().catch(() => {});
          setTimeout(() => {
            if (!view.webContents.isDestroyed()) view.webContents.reloadIgnoringCache();
          }, 1500 * entry.retries4xx);
        }
      } else {
        entry.retries4xx = 0;
        scheduleAvatarCapture(account, entry);
        injectHoverAudio(entry);
      }
    } catch { /* page not ready / navigated away */ }
  });

  // Crash auto-recovery: reload a few times, then stop and point at
  // the clear-cache remedy instead of looping forever.
  view.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    entry.crashTimes = entry.crashTimes.filter((t) => now - t < 5 * 60 * 1000);
    entry.crashTimes.push(now);
    if (entry.crashTimes.length <= 3) {
      send('app:toast', { level: 'error', message: `「${account.name}」页面崩溃，正在自动恢复…` });
      setTimeout(() => {
        if (!view.webContents.isDestroyed()) view.webContents.reload();
      }, 1200);
    } else {
      send('app:toast', {
        level: 'error',
        message: `「${account.name}」页面反复崩溃，已停止自动恢复。右键账号试试「清缓存并重新加载」。`,
      });
    }
  });

  view.webContents.setWindowOpenHandler(({ url }) => {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    // Auth popups always stay in this account's session (login must
    // come back here). Other links follow the external-link setting.
    if (isAuthHost(host) || settings.externalInBrowser === false) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100, height: 800, autoHideMenuBar: true,
          webPreferences: { session: ses, sandbox: true, contextIsolation: true },
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Main-frame navigation away from muse.ai/auth hosts = user clicked
  // an external link in chat; send it to the system browser (default).
  view.webContents.on('will-navigate', (event, url) => {
    if (settings.externalInBrowser === false) return;
    let host = '';
    try { host = new URL(url).hostname; } catch { return; }
    if (host && !isAuthHost(host)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  view.webContents.on('context-menu', (_event, params) => {
    const items = [];
    if (params.linkURL) {
      items.push(
        { label: '在系统浏览器打开链接', click: () => shell.openExternal(params.linkURL) },
        { label: '复制链接', click: () => clipboard.writeText(params.linkURL) },
        { type: 'separator' },
      );
    }
    if (params.mediaType === 'image' && params.srcURL) {
      items.push(
        { label: '另存图片', click: () => view.webContents.downloadURL(params.srcURL) },
        { label: '复制图片', click: () => view.webContents.copyImageAt(params.x, params.y) },
        { type: 'separator' },
      );
    }
    if (params.selectionText) items.push({ label: '复制', role: 'copy' });
    if (params.isEditable) {
      items.push(
        { label: '剪切', role: 'cut' },
        { label: '粘贴', role: 'paste' },
      );
    }
    items.push({ label: '全选', role: 'selectAll' });
    Menu.buildFromTemplate(items).popup();
  });

  view.webContents.on('found-in-page', (_event, result) => {
    send('find:result', {
      active: result.activeMatchOrdinal,
      total: result.matches,
    });
  });

  view.webContents.on('page-title-updated', (_event, title) => {
    const visible = account.id === activeId || account.id === splitId || entry.popped;
    if (!visible && !badgeSet.has(account.id)) {
      badgeSet.add(account.id);
      updateTrayIcon();
      send('badge:update', { id: account.id, has: true });
      // Summary line = page (chat) title only; chat content is never read.
      notifyReply(account, title);
    }
  });
  attachShortcuts(view.webContents, account.id);
  if (account.zoom && account.zoom !== 1) {
    view.webContents.once('did-finish-load', () =>
      view.webContents.setZoomFactor(account.zoom));
  }

  applyProxy(account).finally(() => view.webContents.loadURL(HOME_URL));
  return entry;
}

function ensureView(account) {
  let entry = views.get(account.id);
  if (!entry) entry = createView(account);
  return entry;
}

function destroyView(id) {
  const entry = views.get(id);
  if (!entry) return;
  if (entry.popped && !entry.popped.isDestroyed()) entry.popped.close();
  try { mainWindow.contentView.removeChildView(entry.view); } catch { /* not attached */ }
  try { entry.view.webContents.close(); } catch { /* already gone */ }
  views.delete(id);
  send('view:sleeping', { id, sleeping: true });
}

// Position the visible views (active + optional split) inside the main area.
function layoutViews() {
  if (!mainWindow || locked) return;
  const wanted = new Map(); // id -> rect
  if (activeId && layoutRects.primary) wanted.set(activeId, layoutRects.primary);
  if (splitId && splitId !== activeId && layoutRects.secondary) {
    wanted.set(splitId, layoutRects.secondary);
  }
  for (const [id, entry] of views) {
    if (entry.popped) continue;
    if (wanted.has(id)) {
      if (!mainWindow.contentView.children.includes(entry.view)) {
        mainWindow.contentView.addChildView(entry.view);
      }
      entry.view.setBounds(wanted.get(id));
      entry.view.setVisible(true);
    } else {
      entry.view.setVisible(false);
    }
  }
}

function activateAccount(id) {
  const account = accountById(id);
  if (!account || locked) return;
  activeId = id;
  settings.lastAccountId = id;
  saveSettings();
  const entry = ensureView(account);
  entry.lastActive = Date.now();
  account.lastUsedAt = Date.now();
  saveAccounts();
  badgeSet.delete(id);
  updateTrayIcon();
  send('badge:update', { id, has: false });
  send('view:sleeping', { id, sleeping: false });
  send('account:activated', { id });
  layoutViews();
  refreshLoginExpiry();
}

function setSplit(id) {
  splitId = id && id !== activeId ? id : null;
  settings.splitAccountId = splitId;
  saveSettings();
  if (splitId) {
    const entry = ensureView(accountById(splitId));
    entry.lastActive = Date.now();
    badgeSet.delete(splitId);
    updateTrayIcon();
    send('badge:update', { id: splitId, has: false });
    send('view:sleeping', { id: splitId, sleeping: false });
  }
  layoutViews();
}

function popOut(id) {
  const account = accountById(id);
  if (!account || locked) return;
  const entry = ensureView(account);
  if (entry.popped && !entry.popped.isDestroyed()) {
    entry.popped.focus();
    return;
  }
  try { mainWindow.contentView.removeChildView(entry.view); } catch { /* not attached */ }
  const win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 800, minHeight: 560,
    title: `${account.name} · muse 浪潮专用多开`,
    autoHideMenuBar: true,
    backgroundColor: UI_THEME_WINDOW_BG[settings.uiTheme] || '#ececf0',
  });
  entry.popped = win;
  win.contentView.addChildView(entry.view);
  const fit = () => {
    const [w, h] = win.getContentSize();
    entry.view.setBounds({ x: 0, y: 0, width: w, height: h });
    entry.view.setVisible(true);
  };
  fit();
  win.on('resize', fit);
  win.on('closed', () => {
    entry.popped = null;
    entry.lastActive = Date.now();
    send('view:popped', { id, popped: false });
    layoutViews();
  });
  send('view:popped', { id, popped: true });
  layoutViews();
}

// Notifications when a background account gets a reply (title change).
// Only fires on the transition into "unread", not per title tick while
// streaming, and never for the account currently on screen (active,
// split, or popped out — the caller already filters those). Two
// channels, independently switchable: Windows system notification and
// the in-shell bottom-right popup card (v1.3.4). Clicking either
// switches to that account. Summary is the page/chat title only.
function notifyReply(account, title) {
  if (locked) return;
  const summary = cleanTitleSummary(title);
  if (settings.notifyPopup !== false) showReplyPopup(account, summary);
  if (settings.notifyReply === false) return;
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: account.name,
      body: summary || '有新回复，点击查看',
      silent: settings.notifySound !== true,
      icon: path.join(__dirname, 'assets', 'icon.png'),
    });
    n.on('click', () => {
      showMainWindow();
      activateAccount(account.id);
    });
    n.show();
  } catch { /* notifications unavailable; badge still shows */ }
}

function cleanTitleSummary(title) {
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  // Strip leading unread counters like "(2) " and trailing site name.
  t = t.replace(/^\(\d+\)\s*/, '').replace(/\s*[|·-]\s*Muse.*$/i, '').trim();
  if (!t || /^muse$/i.test(t)) return '';
  return t.length > 60 ? t.slice(0, 60) + '…' : t;
}

// ---- v1.3.4: bottom-right reply popup ----
// A small frameless always-on-top window pinned to the main window's
// bottom-right corner (screen work area if the main window is hidden),
// because the account WebContentsView covers the renderer, so an HTML
// toast there would sit underneath the page. Cards stack (max 3),
// auto-dismiss after 6s, click jumps to the account, ✕ closes.
let popupWindow = null;
let popupCards = []; // [{id, name, summary, color, avatar, timer}]
const POPUP_W = 340;
const POPUP_CARD_H = 78;
const POPUP_GAP = 10;

function avatarDataUrl(id) {
  try {
    const file = avatarFile(id);
    if (!file) return null;
    const buf = fs.readFileSync(file);
    if (buf.length > 512 * 1024) return null;
    const ext = path.extname(file).slice(1).toLowerCase();
    const mime = ext === 'jpg' ? 'jpeg' : ext;
    return `data:image/${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function popupBounds() {
  const h = popupCards.length * POPUP_CARD_H
    + Math.max(0, popupCards.length - 1) * POPUP_GAP + 16;
  let anchor;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
      && !mainWindow.isMinimized()) {
    anchor = mainWindow.getBounds();
  } else {
    anchor = screen.getPrimaryDisplay().workArea;
  }
  return {
    x: Math.round(anchor.x + anchor.width - POPUP_W - 18),
    y: Math.round(anchor.y + anchor.height - h - 18),
    width: POPUP_W,
    height: h,
  };
}

const POPUP_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; }
  body { background: transparent; overflow: hidden; padding: 8px; }
  .card { display: flex; gap: 10px; align-items: center; height: 78px;
    padding: 12px 34px 12px 14px; margin-bottom: 10px; position: relative;
    background: rgba(30,30,36,.94); color: #f2f2f5; border-radius: 14px;
    box-shadow: 0 8px 28px rgba(0,0,0,.35); cursor: pointer;
    animation: slide .25s ease-out; }
  .card:last-child { margin-bottom: 0; }
  @keyframes slide { from { transform: translateX(40px); opacity: 0; }
    to { transform: none; opacity: 1; } }
  .avatar { width: 44px; height: 44px; border-radius: 50%; flex: none;
    object-fit: cover; display: flex; align-items: center;
    justify-content: center; font-size: 19px; font-weight: 600; color: #fff; }
  .texts { min-width: 0; }
  .name { font-size: 14px; font-weight: 600; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis; }
  .summary { font-size: 12.5px; color: #b9b9c4; margin-top: 3px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .close { position: absolute; top: 6px; right: 8px; width: 22px; height: 22px;
    border: none; border-radius: 50%; background: transparent; color: #9a9aa6;
    font-size: 13px; cursor: pointer; }
  .close:hover { background: rgba(255,255,255,.12); color: #fff; }
</style></head><body><div id="cards"></div><script>
  window.__render = (cards) => {
    const box = document.getElementById('cards');
    box.textContent = '';
    for (const c of cards) {
      const card = document.createElement('div');
      card.className = 'card';
      let av;
      if (c.avatar) {
        av = document.createElement('img');
        av.src = c.avatar;
      } else {
        av = document.createElement('div');
        av.textContent = (c.name || '?').trim().charAt(0).toUpperCase();
        av.style.background = c.color || '#5b7fff';
      }
      av.className = 'avatar';
      const texts = document.createElement('div');
      texts.className = 'texts';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = c.name + ' 有新回复';
      const summary = document.createElement('div');
      summary.className = 'summary';
      summary.textContent = c.summary || '点击查看';
      texts.append(name, summary);
      const close = document.createElement('button');
      close.className = 'close';
      close.textContent = '✕';
      close.onclick = (e) => { e.stopPropagation(); window.popup.close(c.id); };
      card.append(av, texts, close);
      card.onclick = () => window.popup.open(c.id);
      box.appendChild(card);
    }
  };
</script></body></html>`;

function renderPopup() {
  if (!popupCards.length) {
    if (popupWindow && !popupWindow.isDestroyed()) popupWindow.hide();
    return;
  }
  if (!popupWindow || popupWindow.isDestroyed()) {
    popupWindow = new BrowserWindow({
      ...popupBounds(),
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      movable: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'popup-preload.js'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    popupWindow.setAlwaysOnTop(true, 'screen-saver');
    popupWindow.loadURL('data:text/html;charset=utf-8,'
      + encodeURIComponent(POPUP_HTML));
    popupWindow.on('closed', () => { popupWindow = null; });
  }
  const payload = JSON.stringify(popupCards.map(
    ({ id, name, summary, color, avatar }) => ({ id, name, summary, color, avatar })));
  const apply = () => {
    if (!popupWindow || popupWindow.isDestroyed()) return;
    popupWindow.setBounds(popupBounds());
    popupWindow.webContents.executeJavaScript(
      `window.__render && window.__render(${payload})`).catch(() => {});
    popupWindow.showInactive();
  };
  if (popupWindow.webContents.isLoading()) {
    popupWindow.webContents.once('did-finish-load', apply);
  } else {
    apply();
  }
}

function dismissPopupCard(id) {
  const i = popupCards.findIndex((c) => c.id === id);
  if (i < 0) return;
  clearTimeout(popupCards[i].timer);
  popupCards.splice(i, 1);
  renderPopup();
}

function showReplyPopup(account, summary) {
  dismissPopupCard(account.id); // refresh instead of stacking duplicates
  const card = {
    id: account.id,
    name: account.name,
    summary,
    color: account.color || null,
    avatar: avatarDataUrl(account.id),
    timer: setTimeout(() => dismissPopupCard(account.id), 6000),
  };
  popupCards.push(card);
  while (popupCards.length > 3) {
    clearTimeout(popupCards[0].timer);
    popupCards.shift();
  }
  renderPopup();
}

ipcMain.on('popup:open', (_e, id) => {
  dismissPopupCard(id);
  showMainWindow();
  activateAccount(id);
});
ipcMain.on('popup:close', (_e, id) => dismissPopupCard(id));

// ---- v1.3.4: hover a video preview to hear it ----
// Injected into each account page. Event delegation + hit-testing by
// pointer position, so dynamically loaded videos and overlay-covered
// previews both work. Hover unmutes (moderate volume) and plays;
// leaving restores mute. Nothing else on the page is touched.
const HOVER_AUDIO_SCRIPT = `(() => {
  if (window.__shellHoverAudioInstalled) return;
  window.__shellHoverAudioInstalled = true;
  const ours = new WeakMap(); // video -> {muted, volume} before we touched it
  let current = null;
  const videoAt = (x, y) => {
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (r.width > 40 && r.height > 40
          && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return v;
      }
    }
    return null;
  };
  const restore = (v) => {
    if (!v || !ours.has(v)) return;
    const prev = ours.get(v);
    v.muted = prev.muted;
    v.volume = prev.volume;
    ours.delete(v);
    if (current === v) current = null;
  };
  document.addEventListener('mouseover', (e) => {
    if (!window.__shellHoverAudioEnabled) return;
    const v = videoAt(e.clientX, e.clientY);
    if (!v) { restore(current); return; }
    if (v === current) return;
    restore(current);
    if (!ours.has(v)) ours.set(v, { muted: v.muted, volume: v.volume });
    current = v;
    v.muted = false;
    if (v.volume < 0.1) v.volume = 0.8;
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  }, true);
  document.addEventListener('mouseout', (e) => {
    if (!current) return;
    if (!videoAt(e.clientX, e.clientY)) restore(current);
  }, true);
  document.addEventListener('mouseleave', () => restore(current), true);
  window.__shellHoverAudioRestore = () => restore(current);
})();`;

function injectHoverAudio(entry) {
  if (!entry || entry.view.webContents.isDestroyed()) return;
  const enabled = settings.hoverVideoAudio !== false;
  entry.view.webContents.executeJavaScript(
    `window.__shellHoverAudioEnabled = ${enabled};\n${HOVER_AUDIO_SCRIPT}`)
    .catch(() => {});
}

function applyHoverAudioSetting() {
  for (const entry of views.values()) {
    if (settings.hoverVideoAudio === false
        && !entry.view.webContents.isDestroyed()) {
      entry.view.webContents.executeJavaScript(
        'window.__shellHoverAudioEnabled = false;'
        + 'window.__shellHoverAudioRestore && window.__shellHoverAudioRestore();')
        .catch(() => {});
    } else {
      injectHoverAudio(entry);
    }
  }
}

// Login-state expiry per account, from the latest muse.ai cookie
// expiration in its own session partition. Only the expiry timestamp
// is read — cookie values never leave the session.
let loginExpiry = {}; // id -> days left (number) | null (unknown)
async function refreshLoginExpiry() {
  const next = {};
  for (const account of accounts) {
    try {
      const ses = session.fromPartition(partitionOf(account.id));
      const cookies = await ses.cookies.get({});
      let latest = 0;
      for (const c of cookies) {
        const domain = String(c.domain || '').replace(/^\./, '');
        if (domain !== 'muse.ai' && !domain.endsWith('.muse.ai')) continue;
        if (c.expirationDate && c.expirationDate > latest) latest = c.expirationDate;
      }
      next[account.id] = latest
        ? Math.floor((latest * 1000 - Date.now()) / 86400000)
        : null;
    } catch {
      next[account.id] = null;
    }
  }
  loginExpiry = next;
  send('login-expiry:update', loginExpiry);
}

// Sleep inactive views to save memory; session partition keeps the login.
// Delay from settings (0 = never); per-account noSleep overrides.
setInterval(() => {
  if (locked) return;
  const minutes = SLEEP_CHOICES.includes(settings.sleepMinutes)
    ? settings.sleepMinutes : 10;
  if (minutes === 0) return;
  const now = Date.now();
  for (const [id, entry] of views) {
    if (id === activeId || id === splitId || entry.popped) {
      entry.lastActive = now;
      continue;
    }
    if (accountById(id)?.noSleep) continue;
    if (now - entry.lastActive > minutes * 60 * 1000) destroyView(id);
  }
}, 60 * 1000);

// Proxy authentication (per-account proxy credentials).
app.on('login', (event, webContents, request, authInfo, callback) => {
  if (!authInfo.isProxy) return;
  for (const [id, entry] of views) {
    if (entry.view.webContents === webContents) {
      const proxy = accountById(id)?.proxy;
      if (proxy && proxy.username) {
        event.preventDefault();
        callback(proxy.username, proxy.password || '');
        return;
      }
    }
  }
});


// ---------- v1.3: avatar sync / insert / screenshot ----------

const avatarDir = () => path.join(userData(), 'avatars');
function avatarFile(id) {
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif']) {
    const f = path.join(avatarDir(), id + ext);
    if (fs.existsSync(f)) return f;
  }
  return null;
}
function avatarMeta() {
  const out = {};
  for (const a of accounts) {
    const f = avatarFile(a.id);
    if (f) {
      try { out[a.id] = { stamp: Math.round(fs.statSync(f).mtimeMs), manual: a.avatarMode === 'manual' }; }
      catch { /* ignore */ }
    }
  }
  return out;
}

function clearAvatarCache(account) {
  const f = avatarFile(account.id);
  if (f) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}

// Read the avatar <img> already shown on the muse.ai page (the
// account's own Muse virtual-image avatar). Page DOM read only —
// no protocol, no cookie values. Silent on any failure.
function scheduleAvatarCapture(account, entry) {
  if (account.avatarMode === 'manual') return;
  const now = Date.now();
  if (now - (entry.avatarAt || 0) < 60 * 1000) return;
  entry.avatarAt = now;
  setTimeout(() => captureAvatar(account, entry).catch(() => {}), 2500);
}

async function captureAvatar(account, entry) {
  const wc = entry.view.webContents;
  if (wc.isDestroyed()) return;
  let url = '';
  try { url = new URL(wc.getURL()).hostname; } catch { return; }
  if (url !== 'muse.ai' && !url.endsWith('.muse.ai')) return;
  const candidates = await wc.executeJavaScript(`(() => {
    // v1.3.3: page chrome only (header/nav/aside/navigation/banner or
    // fixed/sticky edge bars). Conversation area (main/article) is
    // excluded outright — attachment/file/calendar icons live there.
    const out = [];
    const vw = window.innerWidth, vh = window.innerHeight;
    for (const img of document.querySelectorAll('img')) {
      if (img.closest('main, [role="main"], article')) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const style = getComputedStyle(img);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      let context = null;
      if (img.closest('header, [role="banner"]')) context = 'header';
      else if (img.closest('nav, [role="navigation"]')) context = 'nav';
      else if (img.closest('aside')) context = 'sidebar';
      else {
        // Fixed/sticky bar hugging a viewport edge counts as chrome.
        let el = img;
        for (let i = 0; i < 5 && el; i++, el = el.parentElement) {
          const pos = getComputedStyle(el).position;
          if (pos === 'fixed' || pos === 'sticky') {
            if (r.top < 110 || r.left < 340 || r.right > vw - 40 || r.bottom > vh - 40) {
              context = 'chrome';
            }
            break;
          }
        }
      }
      if (!context) continue;
      const rad = parseFloat(style.borderTopLeftRadius) || 0;
      const radiusRatio = style.borderTopLeftRadius.includes('%')
        ? rad / 100
        : rad / Math.max(1, Math.min(r.width, r.height));
      const parent = img.closest('button, a, [role="button"]');
      const parentLabel = parent
        ? (parent.getAttribute('aria-label') || parent.title || parent.textContent || '').trim().slice(0, 80)
        : '';
      out.push({
        src: img.currentSrc || img.src || '',
        width: Math.round(r.width), height: Math.round(r.height),
        x: Math.round(r.x), y: Math.round(r.y),
        viewportW: vw, viewportH: vh,
        alt: img.alt || '', className: String(img.className || ''),
        ariaLabel: img.getAttribute('aria-label') || '',
        parentLabel, radiusRatio, context, inMain: false,
      });
      if (out.length >= 60) break;
    }
    return out;
  })()`);
  const best = features.pickAvatarCandidate(candidates);
  if (!best) return;
  let buf = null;
  let ext = '.png';
  if (best.src.startsWith('data:image/')) {
    const m = best.src.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/);
    if (!m) return;
    ext = m[1] === 'jpeg' ? '.jpg' : '.' + m[1];
    buf = Buffer.from(m[2], 'base64');
  } else {
    const ses = session.fromPartition(partitionOf(account.id));
    const res = await ses.fetch(best.src, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return;
    const type = res.headers.get('content-type') || '';
    if (!type.startsWith('image/') || type.includes('svg')) return;
    ext = type.includes('jpeg') ? '.jpg'
      : type.includes('webp') ? '.webp'
      : type.includes('gif') ? '.gif' : '.png';
    buf = Buffer.from(await res.arrayBuffer());
  }
  if (!buf || buf.length < 100 || buf.length > 2 * 1024 * 1024) return;
  fs.mkdirSync(avatarDir(), { recursive: true });
  const old = avatarFile(account.id);
  const dest = path.join(avatarDir(), account.id + ext);
  fs.writeFileSync(dest, buf);
  if (old && old !== dest) { try { fs.unlinkSync(old); } catch { /* ignore */ } }
  account.avatarMode = 'auto';
  saveAccounts();
  send('avatar:update', avatarMeta());
}

// Reset-countdown expiry reminder: once per configured resetAt.
setInterval(() => {
  if (locked) return;
  let changed = false;
  for (const a of accounts) {
    if (!a.resetAt || a.resetNotifiedFor === a.resetAt) continue;
    if (features.resetCountdown(a.resetAt).state === 'due') {
      a.resetNotifiedFor = a.resetAt;
      changed = true;
      send('app:toast', { level: 'ok', message: `「${a.name}」的重置时间已到` });
      try {
        if (Notification.isSupported()) {
          const n = new Notification({
            title: a.name, body: '重置时间已到',
            icon: path.join(__dirname, 'assets', 'icon.png'),
          });
          n.on('click', () => { showMainWindow(); activateAccount(a.id); });
          n.show();
        }
      } catch { /* toast already shown */ }
    }
  }
  if (changed) saveAccounts();
}, 60 * 1000);

function sleepAllBackground() {
  for (const [id, entry] of [...views]) {
    if (id === activeId || id === splitId || entry.popped) continue;
    destroyView(id);
  }
  send('app:toast', { level: 'ok', message: '后台账号已全部休眠（当前账号保持打开）' });
}
function wakeAll() {
  for (const a of accounts) {
    ensureView(a);
    send('view:sleeping', { id: a.id, sleeping: false });
  }
  layoutViews();
  send('app:toast', { level: 'ok', message: '全部账号已唤醒' });
}

// Fill text into the account page's composer WITHOUT sending.
// Focus the input via DOM, then paste (clipboard saved/restored).
// Fallback: leave text on the clipboard for manual paste.
async function insertIntoAccount(id, text) {
  const account = accountById(id);
  if (!account || !text) return { ok: false, error: '账号或内容为空' };
  const wasSleeping = !views.has(id);
  const entry = ensureView(account);
  entry.lastActive = Date.now();
  send('view:sleeping', { id, sleeping: false });
  const wc = entry.view.webContents;
  if (wasSleeping) {
    await Promise.race([
      new Promise((r) => wc.once('did-finish-load', r)),
      new Promise((r) => setTimeout(r, 20000)),
    ]);
    await new Promise((r) => setTimeout(r, 1500)); // composer mount
  }
  let focused = false;
  try {
    focused = await wc.executeJavaScript(`(() => {
      const els = [...document.querySelectorAll(
        'textarea, [contenteditable="true"], [contenteditable=""], input[type="text"]')];
      const visible = els.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 18 &&
          getComputedStyle(el).visibility !== 'hidden';
      });
      // Composer is normally the lowest large input on the page.
      visible.sort((a, b) =>
        b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      const el = visible[0];
      if (!el) return false;
      el.focus();
      if (el.setSelectionRange && typeof el.value === 'string') {
        el.setSelectionRange(el.value.length, el.value.length);
      } else {
        const sel = getSelection();
        sel.selectAllChildren(el);
        sel.collapseToEnd();
      }
      return document.activeElement === el;
    })()`);
  } catch { focused = false; }
  const previousClipboard = clipboard.readText();
  clipboard.writeText(text);
  if (!focused) {
    return { ok: false, copied: true, error: '没找到输入框，内容已复制到剪贴板，请手动粘贴' };
  }
  wc.focus();
  wc.paste();
  setTimeout(() => {
    // Restore the user's clipboard if our text is still on it.
    if (clipboard.readText() === text) clipboard.writeText(previousClipboard);
  }, 600);
  return { ok: true };
}

async function screenshotAccount(id) {
  const account = accountById(id);
  const entry = views.get(id);
  if (!account || !entry) {
    send('app:toast', { level: 'error', message: '这个账号还没打开，先点开再截图' });
    return { ok: false };
  }
  try {
    const image = await entry.view.webContents.capturePage();
    if (settings.screenshotMode === 'clipboard') {
      clipboard.writeImage(image);
      send('app:toast', { level: 'ok', message: `已截「${account.name}」页面并复制到剪贴板` });
      return { ok: true, mode: 'clipboard' };
    }
    const dir = account.downloadDir || settings.downloadDir || app.getPath('downloads');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = uniquePath(dir, `${account.name}-截图-${stamp}.png`);
    fs.writeFileSync(file, image.toPNG());
    send('app:toast', { level: 'ok', message: `截图已保存：${path.basename(file)}` });
    try {
      if (Notification.isSupported()) {
        const n = new Notification({
          title: '截图已保存', body: path.basename(file),
          icon: path.join(__dirname, 'assets', 'icon.png'),
        });
        n.on('click', () => shell.showItemInFolder(file));
        n.show();
      }
    } catch { /* toast already shown */ }
    return { ok: true, mode: 'file', file };
  } catch (err) {
    send('app:toast', { level: 'error', message: `截图失败：${err.message}` });
    return { ok: false, error: err.message };
  }
}

// ---------- tray / global shortcut ----------

function trayImage(badge) {
  const file = badge ? 'icon-badge.png' : 'icon.png';
  return nativeImage
    .createFromPath(path.join(__dirname, 'assets', file))
    .resize({ width: 32, height: 32 });
}

function updateTrayIcon() {
  if (!tray) return;
  tray.setImage(trayImage(badgeSet.size > 0));
  tray.setToolTip(badgeSet.size > 0
    ? `muse 浪潮专用多开（${badgeSet.size} 个账号有新动态）`
    : 'muse 浪潮专用多开');
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed() &&
      mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const items = [
    { label: '显示窗口', click: showMainWindow },
    { type: 'separator' },
    ...accounts.map((a) => ({
      label: (badgeSet.has(a.id) ? '● ' : '') + a.name,
      click: () => { showMainWindow(); activateAccount(a.id); },
    })),
    { type: 'separator' },
    { label: '一键休眠后台账号', click: () => sleepAllBackground() },
    { label: '一键唤醒全部账号', click: () => wakeAll() },
    { type: 'separator' },
    {
      label: '退出',
      click: () => { quitting = true; stopXray(); app.quit(); },
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayImage(false));
  } catch {
    tray = null; // no tray available; app still works
    return;
  }
  tray.on('click', toggleMainWindow);
  updateTrayIcon();
  rebuildTrayMenu();
}

function applyGlobalShortcut() {
  try { globalShortcut.unregister('CommandOrControl+Alt+M'); } catch { /* ignore */ }
  if (settings.globalShortcut === false) return;
  try {
    globalShortcut.register('CommandOrControl+Alt+M', toggleMainWindow);
  } catch { /* taken by another app; stay silent */ }
}

// ---------- main window ----------

function createMainWindow() {
  let b = settings.bounds || {};
  // If the saved position is on a monitor that is no longer connected,
  // drop it so the window does not open off-screen.
  if (typeof b.x === 'number' && typeof b.y === 'number') {
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      b.x >= a.x - 100 && b.y >= a.y - 20 &&
      b.x < a.x + a.width - 100 && b.y < a.y + a.height - 50);
    if (!visible) b = { width: b.width, height: b.height };
  }
  mainWindow = new BrowserWindow({
    width: b.width || 1320,
    height: b.height || 860,
    x: b.x, y: b.y,
    minWidth: 920, minHeight: 600,
    frame: false,
    alwaysOnTop: !!settings.alwaysOnTop,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: UI_THEME_WINDOW_BG[settings.uiTheme] || '#ececf0',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  attachShortcuts(mainWindow.webContents, null);

  // Red button: hide to tray (default) instead of quitting. Real quit
  // is tray menu > 退出. Views keep running while hidden.
  mainWindow.on('close', (event) => {
    if (!quitting && settings.closeToTray !== false && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  let saveTimer = null;
  const rememberBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!mainWindow.isDestroyed() && !mainWindow.isMaximized()) {
        settings.bounds = mainWindow.getBounds();
        saveSettings();
      }
    }, 400);
  };
  mainWindow.on('resize', rememberBounds);
  mainWindow.on('move', rememberBounds);
  const followPopup = () => {
    if (popupCards.length && popupWindow && !popupWindow.isDestroyed()) {
      popupWindow.setBounds(popupBounds());
    }
  };
  mainWindow.on('resize', followPopup);
  mainWindow.on('move', followPopup);
  mainWindow.on('closed', () => { mainWindow = null; });
}

// ---------- online update (GitHub Releases) ----------

let pendingUpdate = null; // parseRelease result with hasUpdate, or null
let updateBusy = false;

function updateRepo() {
  return (settings.updateRepo || updateLib.UPDATE_REPO).trim();
}

// Fetch through Chromium's network stack so the system proxy applies
// (direct GitHub access from mainland China is often slow/blocked).
async function fetchBuffer(url, timeoutMs) {
  const res = await electronNet.fetch(url, {
    headers: { 'User-Agent': 'muse-multi-shell-updater' },
    signal: AbortSignal.timeout(timeoutMs || 30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function checkForUpdate(manual) {
  const repo = updateRepo();
  if (updateLib.isPlaceholderRepo(repo)) {
    return {
      ok: false,
      error: '还没配置更新源仓库（设置 → 在线更新里填发布者的 GitHub 仓库，格式 owner/repo）',
    };
  }
  try {
    const buf = await fetchBuffer(
      `https://api.github.com/repos/${repo}/releases/latest`, 20000);
    const parsed = updateLib.parseRelease(
      JSON.parse(buf.toString('utf8')), app.getVersion());
    if (!parsed.ok) return parsed;
    pendingUpdate = parsed.hasUpdate ? parsed : null;
    if (pendingUpdate) {
      send('update:available', {
        version: pendingUpdate.version, notes: pendingUpdate.notes,
        manual: !!manual, popup: settings.updatePopup !== false,
      });
    }
    return {
      ok: true,
      hasUpdate: parsed.hasUpdate,
      version: parsed.version,
      notes: parsed.notes,
      current: app.getVersion(),
    };
  } catch (err) {
    return {
      ok: false,
      error: `检查更新失败（${err.message}）。国内直连 GitHub 可能不通，开代理后重试。`,
    };
  }
}

// Download + verify + apply the pending update, then relaunch.
// Account data (userData) is never touched.
async function applyPendingUpdate() {
  if (!pendingUpdate) return { ok: false, error: '没有待更新的版本，先检查更新' };
  if (updateBusy) return { ok: false, error: '更新正在进行中' };
  updateBusy = true;
  try {
    send('update:progress', { phase: '下载更新包…', percent: 10 });
    const [zipBuf, shaBuf] = await Promise.all([
      fetchBuffer(pendingUpdate.zipUrl, 180000),
      fetchBuffer(pendingUpdate.shaUrl, 30000),
    ]);
    send('update:progress', { phase: '校验更新包…', percent: 60 });
    if (!updateLib.verifySha256(zipBuf, shaBuf.toString('utf8'))) {
      return { ok: false, error: '更新包 SHA-256 校验失败，已拒绝应用（文件可能损坏或被篡改）' };
    }
    let entries;
    try {
      entries = parseZip(zipBuf);
    } catch (err) {
      return { ok: false, error: `更新包解压失败：${err.message}` };
    }
    const valid = updateLib.validateUpdateEntries(entries, pendingUpdate.version);
    if (!valid.ok) return valid;
    send('update:progress', { phase: '替换程序文件…', percent: 85 });
    // Packaged layout: resources/app. Dev layout: the src directory.
    const appDir = app.isPackaged
      ? path.join(process.resourcesPath, 'app')
      : __dirname;
    const backupDir = appDir + '-backup';
    const applied = updateLib.applyUpdate(entries, appDir, backupDir);
    if (!applied.ok) return applied;
    send('update:progress', { phase: '更新完成，正在重启…', percent: 100 });
    quitting = true;
    stopXray();
    setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
    return { ok: true, version: pendingUpdate.version };
  } catch (err) {
    return {
      ok: false,
      error: `下载更新失败（${err.message}）。国内直连 GitHub 可能不通，开代理后重试。`,
    };
  } finally {
    updateBusy = false;
  }
}

// ---------- IPC ----------

function publicState() {
  return {
    accounts,
    activeId,
    splitId,
    locked,
    hasPassword: !!settings.password,
    sleeping: accounts.filter((a) => !views.has(a.id)).map((a) => a.id),
    popped: [...views.entries()].filter(([, e]) => e.popped).map(([id]) => id),
    xrayError,
    downloadDir: settings.downloadDir || app.getPath('downloads'),
    downloadAsk: settings.downloadAsk !== false,
    appVersion: app.getVersion(),
    sharedExit: [...sharedExitIds(accounts)],
    loginExpiry,
    avatars: avatarMeta(),
    lastActive: Object.fromEntries(
      [...views.entries()].map(([id, e]) => [id, e.lastActive])),
    update: pendingUpdate
      ? { version: pendingUpdate.version, notes: pendingUpdate.notes }
      : null,
    settings: {
      closeToTray: settings.closeToTray !== false,
      globalShortcut: settings.globalShortcut !== false,
      openAtLogin: !!settings.openAtLogin,
      alwaysOnTop: !!settings.alwaysOnTop,
      externalInBrowser: settings.externalInBrowser !== false,
      theme: THEME_MODES.includes(settings.theme) ? settings.theme : 'system',
      uiTheme: UI_THEMES.includes(settings.uiTheme) ? settings.uiTheme : 'macos',
      bgPreset: BG_PRESETS.includes(settings.bgPreset) ? settings.bgPreset : 'default',
      bgDim: Math.min(80, Math.max(0, Math.round(Number(settings.bgDim)) || 0)),
      sleepMinutes: SLEEP_CHOICES.includes(settings.sleepMinutes)
        ? settings.sleepMinutes : 10,
      notifyReply: settings.notifyReply !== false,
      notifySound: settings.notifySound === true,
      notifyPopup: settings.notifyPopup !== false,
      hoverVideoAudio: settings.hoverVideoAudio !== false,
      updateCheck: settings.updateCheck !== false,
      updatePopup: settings.updatePopup !== false,
      updateRepo: settings.updateRepo || updateLib.UPDATE_REPO,
      sidebarWidth: Math.min(420, Math.max(180, Number(settings.sidebarWidth) || 232)),
      sidebarCollapsed: !!settings.sidebarCollapsed,
      uiFontSize: features.FONT_SIZES.includes(settings.uiFontSize)
        ? settings.uiFontSize : 'medium',
      sortMode: features.SORT_MODES.includes(settings.sortMode)
        ? settings.sortMode : 'manual',
      groups: features.sanitizeGroups(settings.groups),
      snippets: features.sanitizeSnippets(settings.snippets),
      screenshotMode: settings.screenshotMode === 'clipboard' ? 'clipboard' : 'file',
    },
    // Stamp lets the renderer know when to (re)fetch the custom image
    // via bg:get-image instead of shipping a data URL in every state.
    bgStamp: bgImageStamp(),
  };
}

function registerIpc() {
  ipcMain.handle('state:get', () => publicState());

  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('window:close', () => mainWindow?.close());

  ipcMain.handle('layout:rects', (_e, rects) => {
    layoutRects = rects;
    layoutViews();
  });

  ipcMain.handle('vless:parse', (_e, link) => parseVlessLink(link));

  ipcMain.handle('download:choose-dir', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择默认下载文件夹',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.downloadDir || app.getPath('downloads'),
    });
    if (canceled || !filePaths[0]) return publicState();
    settings.downloadDir = filePaths[0];
    saveSettings();
    return publicState();
  });

  ipcMain.handle('download:set-ask', (_e, ask) => {
    settings.downloadAsk = !!ask;
    saveSettings();
    return publicState();
  });

  ipcMain.handle('download:open-folder', () => {
    const dir = settings.downloadDir || app.getPath('downloads');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
    shell.openPath(dir);
  });

  const SETTING_KEYS = [
    'closeToTray', 'globalShortcut', 'openAtLogin',
    'alwaysOnTop', 'externalInBrowser',
    'notifyReply', 'notifySound', 'notifyPopup', 'hoverVideoAudio', 'updateCheck', 'updatePopup',
  ];
  ipcMain.handle('settings:set', (_e, key, value) => {
    if (key === 'sleepMinutes') {
      const mins = Number(value);
      if (!SLEEP_CHOICES.includes(mins)) return publicState();
      settings.sleepMinutes = mins;
      saveSettings();
      return publicState();
    }
    if (key === 'updateRepo') {
      const repo = String(value || '').trim();
      if (repo && !updateLib.isValidRepo(repo)) return publicState();
      settings.updateRepo = repo || updateLib.UPDATE_REPO;
      pendingUpdate = null;
      saveSettings();
      return publicState();
    }
    // Appearance settings are strings/numbers, validated against lists.
    if (key === 'uiTheme') {
      if (!UI_THEMES.includes(value)) return publicState();
      settings.uiTheme = value;
      saveSettings();
      applyTheme(); // also mirrors legacy theme + window bg
      return publicState();
    }
    if (key === 'theme') { // legacy, no longer sent by the UI
      if (!THEME_MODES.includes(value)) return publicState();
      settings.theme = value;
      settings.uiTheme = value === 'dark' ? 'darkpro' : 'macos';
      saveSettings();
      applyTheme();
      return publicState();
    }
    if (key === 'bgPreset') {
      if (!BG_PRESETS.includes(value)) return publicState();
      if (value === 'custom' && !bgImagePath()) return publicState();
      settings.bgPreset = value;
      saveSettings();
      return publicState();
    }
    if (key === 'bgDim') {
      const dim = Math.round(Number(value));
      if (!Number.isFinite(dim)) return publicState();
      settings.bgDim = Math.min(80, Math.max(0, dim));
      saveSettings();
      return publicState();
    }
    if (key === 'sidebarWidth') {
      const w = Math.round(Number(value));
      if (Number.isFinite(w)) settings.sidebarWidth = Math.min(420, Math.max(180, w));
      saveSettings();
      return publicState();
    }
    if (key === 'sidebarCollapsed') {
      settings.sidebarCollapsed = !!value;
      saveSettings();
      return publicState();
    }
    if (key === 'uiFontSize') {
      if (features.FONT_SIZES.includes(value)) settings.uiFontSize = value;
      saveSettings();
      return publicState();
    }
    if (key === 'sortMode') {
      if (features.SORT_MODES.includes(value)) settings.sortMode = value;
      saveSettings();
      return publicState();
    }
    if (key === 'screenshotMode') {
      settings.screenshotMode = value === 'clipboard' ? 'clipboard' : 'file';
      saveSettings();
      return publicState();
    }
    if (!SETTING_KEYS.includes(key)) return publicState();
    settings[key] = !!value;
    saveSettings();
    if (key === 'globalShortcut') applyGlobalShortcut();
    if (key === 'openAtLogin') {
      try {
        app.setLoginItemSettings({ openAtLogin: !!value });
      } catch { /* unsupported environment */ }
    }
    if (key === 'alwaysOnTop' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(!!value);
    }
    if (key === 'hoverVideoAudio') applyHoverAudioSetting();
    if (key === 'notifyPopup' && !value) {
      for (const c of popupCards) clearTimeout(c.timer);
      popupCards = [];
      renderPopup();
    }
    return publicState();
  });

  ipcMain.handle('bg:choose-image', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择背景图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    const src = filePaths[0];
    const ext = path.extname(src).toLowerCase();
    if (!BG_IMAGE_EXTS.includes(ext)) {
      return { ok: false, error: '只支持 png / jpg / webp 图片' };
    }
    let size = 0;
    try { size = fs.statSync(src).size; } catch { /* handled below */ }
    if (!size) return { ok: false, error: '读不到这个文件' };
    if (size > BG_IMAGE_MAX_BYTES) {
      return { ok: false, error: '图片太大了（上限 15MB），换一张小一点的' };
    }
    try {
      removeBgImage();
      fs.copyFileSync(src, path.join(userData(), 'background' + ext));
    } catch {
      return { ok: false, error: '复制图片失败' };
    }
    settings.bgPreset = 'custom';
    // Busy photos hurt readability; start with a moderate dim if unset.
    if (!settings.bgDim) settings.bgDim = 35;
    saveSettings();
    return { ok: true, state: publicState() };
  });

  ipcMain.handle('bg:clear-image', () => {
    removeBgImage();
    if (settings.bgPreset === 'custom') settings.bgPreset = 'default';
    saveSettings();
    return { ok: true, state: publicState() };
  });

  ipcMain.handle('bg:get-image', () => {
    const p = bgImagePath();
    if (!p) return { ok: false };
    try {
      const ext = path.extname(p).toLowerCase();
      const mime = ext === '.png' ? 'image/png'
        : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const data = fs.readFileSync(p).toString('base64');
      return { ok: true, dataUrl: `data:${mime};base64,${data}`, stamp: bgImageStamp() };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('window:toggle-top', () => {
    settings.alwaysOnTop = !settings.alwaysOnTop;
    saveSettings();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(settings.alwaysOnTop);
    }
    return publicState();
  });

  // In-page find on the active account's view.
  ipcMain.handle('find:start', (_e, text, forward) => {
    const wc = views.get(activeId)?.view.webContents;
    if (!wc || !text) return;
    wc.findInPage(text, { forward: forward !== false, findNext: true });
  });
  ipcMain.handle('find:stop', () => {
    views.get(activeId)?.view.webContents.stopFindInPage('clearSelection');
  });

  ipcMain.handle('account:add', (_e, name) => {
    const account = newAccount(name, accounts.length);
    accounts.push(account);
    saveAccounts();
    rebuildTrayMenu();
    return publicState();
  });

  ipcMain.handle('account:update', async (_e, updated) => {
    const i = accounts.findIndex((a) => a.id === updated.id);
    if (i < 0) return publicState();
    const connOf = (a) => JSON.stringify({
      mode: accountMode(a), proxy: a.proxy || null, nodeLink: a.nodeLink || '',
    });
    const connChanged = connOf(accounts[i]) !== connOf(updated);
    accounts[i] = {
      ...accounts[i],
      name: updated.name,
      color: updated.color,
      proxyMode: updated.proxyMode || accountMode(updated),
      proxy: updated.proxy || null,
      nodeLink: updated.nodeLink || '',
      nodeSummary: updated.nodeSummary || '',
      groupId: updated.groupId || null,
      downloadDir: updated.downloadDir || null,
      resetAt: updated.resetAt || null,
    };
    saveAccounts();
    if (connChanged) {
      await syncXray();
      await applyProxy(accounts[i]);
      const entry = views.get(updated.id);
      if (entry) entry.view.webContents.reload();
    }
    rebuildTrayMenu();
    return publicState();
  });

  ipcMain.handle('account:delete', async (_e, id) => {
    destroyView(id);
    accounts = accounts.filter((a) => a.id !== id);
    if (activeId === id) activeId = accounts[0]?.id || null;
    if (splitId === id) splitId = null;
    saveAccounts();
    badgeSet.delete(id);
    const af = avatarFile(id);
    if (af) { try { fs.unlinkSync(af); } catch { /* ignore */ } }
    await syncXray();
    rebuildTrayMenu();
    updateTrayIcon();
    try {
      const ses = session.fromPartition(partitionOf(id));
      await ses.clearStorageData();
      await ses.clearCache();
    } catch { /* best effort */ }
    fs.rm(path.join(userData(), 'Partitions', `acct-${id}`),
      { recursive: true, force: true }, () => {});
    if (activeId) activateAccount(activeId);
    layoutViews();
    return publicState();
  });

  ipcMain.handle('account:reorder', (_e, from, to) => {
    accounts = reorder(accounts, from, to);
    saveAccounts();
    rebuildTrayMenu();
    return publicState();
  });

  // Clone config only (name/color/proxy/node) — never the login state.
  ipcMain.handle('account:clone', async (_e, id) => {
    const src = accountById(id);
    if (!src) return publicState();
    const copy = {
      ...newAccount(`${src.name} 副本`, accounts.length),
      color: src.color,
      proxyMode: accountMode(src),
      proxy: src.proxy ? { ...src.proxy } : null,
      nodeLink: src.nodeLink || '',
      nodeSummary: src.nodeSummary || '',
    };
    accounts.push(copy);
    saveAccounts();
    await syncXray();
    rebuildTrayMenu();
    return publicState();
  });

  // Account list export/import: config only, no login state, no
  // password hash. Node links ARE included (user's own credentials).
  ipcMain.handle('accounts:export-list', async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出账号列表',
      defaultPath: `muse-accounts-${stamp}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const data = {
      app: 'muse-multi-shell',
      type: 'account-list',
      version: 1,
      accounts: accounts.map((a) => ({
        name: a.name,
        color: a.color,
        proxyMode: accountMode(a),
        proxy: a.proxy || null,
        nodeLink: a.nodeLink || '',
        nodeSummary: a.nodeSummary || '',
      })),
    };
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return { ok: true, filePath, count: data.accounts.length };
  });

  ipcMain.handle('accounts:import-list', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '导入账号列表',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
    } catch {
      return { ok: false, error: '文件不是有效的 JSON' };
    }
    const list = Array.isArray(data) ? data : data.accounts;
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false, error: '文件里没有账号列表' };
    }
    let added = 0;
    for (const item of list) {
      if (!item || typeof item.name !== 'string') continue;
      const fresh = newAccount(item.name, accounts.length);
      accounts.push({
        ...fresh,
        color: typeof item.color === 'string' ? item.color : fresh.color,
        proxyMode: ['direct', 'proxy', 'vless'].includes(item.proxyMode)
          ? item.proxyMode : 'direct',
        proxy: item.proxy && item.proxy.host ? item.proxy : null,
        nodeLink: typeof item.nodeLink === 'string' ? item.nodeLink : '',
        nodeSummary: typeof item.nodeSummary === 'string' ? item.nodeSummary : '',
      });
      added += 1;
    }
    if (added === 0) return { ok: false, error: '没有可导入的账号' };
    saveAccounts();
    await syncXray();
    rebuildTrayMenu();
    return { ok: true, count: added, state: publicState() };
  });

  ipcMain.handle('account:activate', (_e, id) => { activateAccount(id); return publicState(); });
  ipcMain.handle('account:split', (_e, id) => { setSplit(id); return publicState(); });
  ipcMain.handle('account:popout', (_e, id) => { popOut(id); return publicState(); });
  ipcMain.handle('account:reload', (_e, id) => {
    views.get(id)?.view.webContents.reload();
  });

  ipcMain.handle('account:set-no-sleep', (_e, id, noSleep) => {
    const account = accountById(id);
    if (account) {
      account.noSleep = !!noSleep;
      saveAccounts();
    }
    return publicState();
  });

  // Clear only the HTTP cache (login cookies kept), then hard reload.
  // First resort for a stuck/blank page.
  ipcMain.handle('account:clear-cache', async (_e, id) => {
    const ses = session.fromPartition(partitionOf(id));
    await ses.clearCache().catch(() => {});
    views.get(id)?.view.webContents.reloadIgnoringCache();
    return { ok: true };
  });

  // Clear login state too (cookies + storage + cache): the account
  // must sign in again. Last resort when the page is thoroughly stuck.
  ipcMain.handle('account:clear-login', async (_e, id) => {
    const ses = session.fromPartition(partitionOf(id));
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
    const entry = views.get(id);
    if (entry) entry.view.webContents.loadURL(HOME_URL);
    refreshLoginExpiry();
    return { ok: true };
  });

  // Batch import preview: parse pasted text, flag conflicts.
  ipcMain.handle('accounts:batch-preview', (_e, text) =>
    parseBatchImport(text, accounts));

  // Batch import apply: items = [{ link, name }] chosen in preview.
  // Links are re-parsed here; invalid ones are skipped, never trusted
  // from the renderer.
  ipcMain.handle('accounts:batch-import', async (_e, items) => {
    let added = 0;
    for (const item of Array.isArray(items) ? items : []) {
      const parsed = parseVlessLink(item && item.link);
      if (!parsed.ok) continue;
      const name = String((item && item.name) || '').trim() || parsed.node.host;
      accounts.push({
        ...newAccount(name, accounts.length),
        proxyMode: 'vless',
        nodeLink: String(item.link).trim(),
        nodeSummary: parsed.summary,
      });
      added += 1;
    }
    if (added > 0) {
      saveAccounts();
      await syncXray();
      rebuildTrayMenu();
      refreshLoginExpiry();
    }
    return { ok: added > 0, count: added, state: publicState() };
  });


  // ---------- v1.3 IPC ----------
  ipcMain.handle('avatar:get-image', (_e, id) => {
    const f = avatarFile(id);
    if (!f) return { ok: false };
    try {
      const ext = path.extname(f).toLowerCase();
      const mime = ext === '.png' ? 'image/png'
        : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      return {
        ok: true,
        dataUrl: `data:${mime};base64,${fs.readFileSync(f).toString('base64')}`,
        stamp: Math.round(fs.statSync(f).mtimeMs),
      };
    } catch { return { ok: false }; }
  });

  ipcMain.handle('avatar:upload', async (_e, id) => {
    const account = accountById(id);
    if (!account) return { ok: false, error: '账号不存在' };
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择头像图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    const src = filePaths[0];
    const ext = path.extname(src).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
      return { ok: false, error: '只支持 png / jpg / webp / gif' };
    }
    let size = 0;
    try { size = fs.statSync(src).size; } catch { /* below */ }
    if (!size || size > 5 * 1024 * 1024) return { ok: false, error: '图片读不到或超过 5MB' };
    fs.mkdirSync(avatarDir(), { recursive: true });
    const old = avatarFile(id);
    const dest = path.join(avatarDir(), id + ext);
    fs.copyFileSync(src, dest);
    if (old && old !== dest) { try { fs.unlinkSync(old); } catch { /* ignore */ } }
    account.avatarMode = 'manual';
    saveAccounts();
    send('avatar:update', avatarMeta());
    return { ok: true, state: publicState() };
  });

  // Re-sync: drop the cached image first (wrong grabs / manual upload
  // alike), then re-capture under the strict rules. Until a capture
  // succeeds the sidebar shows the colour-block initial.
  const resyncAvatar = (id) => {
    const account = accountById(id);
    if (!account) return publicState();
    clearAvatarCache(account);
    account.avatarMode = 'auto';
    saveAccounts();
    send('avatar:update', avatarMeta());
    const entry = views.get(id);
    if (entry) { entry.avatarAt = 0; scheduleAvatarCapture(account, entry); }
    return publicState();
  };
  ipcMain.handle('avatar:resync', (_e, id) => resyncAvatar(id));
  ipcMain.handle('avatar:auto', (_e, id) => resyncAvatar(id));

  ipcMain.handle('groups:set', (_e, groups) => {
    settings.groups = features.sanitizeGroups(groups);
    const valid = new Set(settings.groups.map((g) => g.id));
    for (const a of accounts) if (a.groupId && !valid.has(a.groupId)) a.groupId = null;
    saveSettings();
    saveAccounts();
    return publicState();
  });

  ipcMain.handle('snippets:set', (_e, snippets) => {
    settings.snippets = features.sanitizeSnippets(snippets);
    saveSettings();
    return publicState();
  });

  ipcMain.handle('snippet:insert', (_e, id, text) => insertIntoAccount(id, String(text || '')));

  ipcMain.handle('broadcast:fill', async (_e, ids, text) => {
    const results = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const account = accountById(id);
      if (!account) continue;
      const res = await insertIntoAccount(id, String(text || ''));
      results.push({ id, name: account.name, ok: res.ok, error: res.error || null });
    }
    return { ok: results.some((r) => r.ok), results };
  });

  ipcMain.handle('account:choose-download-dir', async (_e, id) => {
    const account = accountById(id);
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择这个账号的下载文件夹',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: (account && account.downloadDir) || settings.downloadDir || app.getPath('downloads'),
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, dir: filePaths[0] };
  });

  ipcMain.handle('account:screenshot', (_e, id) => screenshotAccount(id));
  ipcMain.handle('accounts:sleep-all', () => { sleepAllBackground(); return publicState(); });
  ipcMain.handle('accounts:wake-all', () => { wakeAll(); return publicState(); });

  ipcMain.handle('update:check', () => checkForUpdate(true));
  ipcMain.handle('update:apply', () => applyPendingUpdate());

  // Exit-IP check through the account's own session (so its proxy/node
  // applies): lets the user verify the account really exits via the
  // node they configured.
  ipcMain.handle('account:check-exit', async (_e, id) => {
    const account = accounts.find((a) => a.id === id);
    if (!account) return { ok: false, error: '账号不存在' };
    await applyProxy(account);
    const ses = session.fromPartition(partitionOf(id));
    try {
      const res = await ses.fetch(
        'http://ip-api.com/json/?fields=status,query,country,city,isp,hosting,proxy',
        { signal: AbortSignal.timeout(15000) }
      );
      const data = await res.json();
      if (data.status !== 'success') return { ok: false, error: '查询失败' };
      let expected = null;
      if (accountMode(account) === 'vless') {
        const parsed = parseVlessLink(account.nodeLink || '');
        if (parsed && parsed.ok) expected = parsed.node.host;
      }
      const match = expected ? data.query === expected : null;
      account.exitIp = data.query;
      account.exitCheckedAt = Date.now();
      saveAccounts();
      send('exit:update', { id, ip: data.query });
      const lines = [
        `账号：${account.name}`,
        `出口 IP：${data.query}`,
        `位置：${data.city || ''} ${data.country || ''}`,
        `运营商：${data.isp || ''}`,
      ];
      if (expected) {
        lines.push(match
          ? `✓ 与设定节点 ${expected} 一致，走的是当前节点`
          : `⚠ 与设定节点 ${expected} 不一致！出口不是当前节点`);
      }
      dialog.showMessageBox(mainWindow, {
        type: match === false ? 'warning' : 'info',
        title: '出口 IP 检测',
        message: lines.join('\n'),
        buttons: ['好'],
      });
      return { ok: true, ip: data.query, expected, match };
    } catch (err) {
      dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: '出口 IP 检测',
        message: `账号：${account.name}\n检测失败：连不上检测服务（节点可能没通）`,
        buttons: ['好'],
      });
      return { ok: false, error: '连不上检测服务（节点可能没通）' };
    }
  });

  ipcMain.handle('lock:unlock', (_e, password) => {
    if (!settings.password) { locked = false; return { ok: true, state: publicState() }; }
    if (!verifyPassword(password, settings.password)) return { ok: false };
    locked = false;
    if (activeId) activateAccount(activeId);
    if (splitId) setSplit(splitId);
    return { ok: true, state: publicState() };
  });

  ipcMain.handle('lock:set', (_e, { current, next }) => {
    if (settings.password && !verifyPassword(current || '', settings.password)) {
      return { ok: false, error: '当前密码不正确' };
    }
    settings.password = next ? hashPassword(next) : null;
    saveSettings();
    return { ok: true, state: publicState() };
  });

  ipcMain.handle('backup:export', async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出账号数据备份',
      defaultPath: `muse-multi-shell-backup-${stamp}.zip`,
      filters: [{ name: 'Zip 备份', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const files = [];
    for (const name of ['accounts.json', 'settings.json']) {
      const p = path.join(userData(), name);
      if (fs.existsSync(p)) files.push({ name, data: fs.readFileSync(p) });
    }
    const partsDir = path.join(userData(), 'Partitions');
    let skipped = [];
    if (fs.existsSync(partsDir)) {
      const collected = collectDir(partsDir, userData());
      files.push(...collected.files);
      skipped = collected.skipped;
    }
    fs.writeFileSync(filePath, buildZip(files));
    return { ok: true, filePath, fileCount: files.length, skipped: skipped.length };
  });

  ipcMain.handle('backup:import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '导入账号数据备份',
      properties: ['openFile'],
      filters: [{ name: 'Zip 备份', extensions: ['zip'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    let entries;
    try {
      entries = parseZip(fs.readFileSync(filePaths[0]));
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (!entries.some((e) => e.name === 'accounts.json')) {
      return { ok: false, error: '备份里没有 accounts.json，不是本程序的备份' };
    }
    const root = userData();
    for (const entry of entries) {
      const dest = path.join(root, entry.name);
      if (!dest.startsWith(root + path.sep)) continue; // path traversal guard
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.data);
    }
    // Restart so sessions/partitions reload cleanly.
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });
}

// ---------- boot ----------

// One running copy only: a second double-click focuses the existing
// window instead of two copies fighting over the same login sessions.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

// Popups (login windows etc.) get the same link handling as account views:
// auth hosts stay in-session, everything else goes to the system browser.
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'window') return;
  contents.setWindowOpenHandler(({ url }) => {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    if (isAuthHost(host) || settings.externalInBrowser === false) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  accounts = loadJson(accountsFile(), []);
  settings = { ...settings, ...loadJson(settingsFile(), {}) };
  // v1.3.3: avatars grabbed by the old loose logic may be file/calendar
  // icons — clear auto caches once and let them re-capture strictly.
  // Manually uploaded avatars are kept.
  if ((settings.avatarCacheVersion || 0) < 2) {
    for (const a of accounts) {
      if (a.avatarMode !== 'manual') clearAvatarCache(a);
    }
    settings.avatarCacheVersion = 2;
    saveSettings();
  }
  settings.groups = features.sanitizeGroups(settings.groups);
  settings.snippets = features.sanitizeSnippets(settings.snippets);
  applyTheme(); // before window creation so backgroundColor matches
  locked = !!settings.password;
  activeId =
    accounts.find((a) => a.id === settings.lastAccountId)?.id || accounts[0]?.id || null;
  splitId =
    accounts.find((a) => a.id === settings.splitAccountId && a.id !== activeId)?.id || null;

  registerIpc();
  await syncXray(); // assign local ports before any account view loads
  createMainWindow();
  createTray();
  applyGlobalShortcut();
  try {
    app.setLoginItemSettings({ openAtLogin: !!settings.openAtLogin });
  } catch { /* unsupported environment */ }
  mainWindow.webContents.once('did-finish-load', () => {
    if (!locked && activeId) activateAccount(activeId);
    if (!locked && splitId) setSplit(splitId);
    refreshLoginExpiry();
    // Delayed silent update check; failures stay silent here (the
    // manual check in Settings reports errors).
    if (settings.updateCheck !== false &&
        !updateLib.isPlaceholderRepo(updateRepo())) {
      setTimeout(() => checkForUpdate(false), 8000);
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  stopXray();
  try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
});
app.on('window-all-closed', () => app.quit());
