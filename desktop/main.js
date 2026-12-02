/**
 * 企业信息中心 · Electron 壳
 *
 * 干三件网页版做不到的事：
 *   1. 用 <webview> 代替 iframe —— 不受 X-Frame-Options / frame-ancestors 限制
 *   2. 主进程拦截 guest 的 window.open，转成应用内页签
 *   3. guest preload 覆盖 parent 指向，绕开 "读父页面属性" 的同源报错
 *
 * 它只是壳：不启动、也不携带后端。第一次打开必须先填服务端地址，
 * 之后所有数据都来自那个服务端，和网页版共用同一份。
 */

const { app, BrowserWindow, Menu, Tray, nativeImage, dialog, shell, session, ipcMain, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

const PACKAGED = app.isPackaged;
/* 只是输入框里的建议值，不代表默认就会连它 */
const SUGGEST_ORIGIN = 'http://127.0.0.1:' + (Number(process.env.PORT) || 8080);
const DEV = process.argv.includes('--dev');
const REPO = 'MIAOPANGCI/one-stop-service';

let win = null;
let setupWin = null;
let aboutWin = null;
let tray = null;
let quitting = false;

/* ---------------- 本地偏好（菜单栏显隐这类） ---------------- */

const prefs = {
  hideMenuBar: false,
  /* 点右上角关闭时：tray 收进托盘 / quit 直接退出 */
  closeAction: 'tray',
  /* 关闭时问一句「收托盘还是退出」 */
  confirmClose: true,
  /* 便携版切换后待清理的旧 exe 路径 */
  replacedExe: '',
  /* 下载新版本走的 HTTP 代理，留空直连。GitHub 慢的时候填这个 */
  updateProxy: '',
  /* 连哪个服务端。空 = 本机 127.0.0.1:8080。
     填了远端地址就纯当客户端用，本地不再存一份数据。 */
  serverUrl: ''
};

function prefsPath() {
  return path.join(app.getPath('userData'), 'desktop-prefs.json');
}

function loadPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(prefsPath(), 'utf8'));
    if (raw && typeof raw === 'object') {
      if (typeof raw.hideMenuBar === 'boolean') prefs.hideMenuBar = raw.hideMenuBar;
      if (typeof raw.serverUrl === 'string') prefs.serverUrl = raw.serverUrl;
      if (typeof raw.updateProxy === 'string') prefs.updateProxy = raw.updateProxy;
      if (raw.closeAction === 'tray' || raw.closeAction === 'quit') prefs.closeAction = raw.closeAction;
      if (typeof raw.confirmClose === 'boolean') prefs.confirmClose = raw.confirmClose;
      if (typeof raw.trayHinted === 'boolean') prefs.trayHinted = raw.trayHinted;
      if (typeof raw.replacedExe === 'string') prefs.replacedExe = raw.replacedExe;
      if (typeof raw.iconCustom === 'boolean') prefs.iconCustom = raw.iconCustom;
    }
  } catch (e) {}
}

function savePrefs() {
  try {
    fs.mkdirSync(path.dirname(prefsPath()), { recursive: true });
    fs.writeFileSync(prefsPath(), JSON.stringify(prefs, null, 2));
  } catch (e) {}
}


/* ---------------- 启动日志 ---------------- */
/* 打包后的 GUI 程序看不到控制台，出问题时翻 userData/start.log */
function logStart(msg) {
  try {
    const p = path.join(app.getPath('userData'), 'start.log');
    fs.appendFileSync(p, new Date().toISOString() + '  ' + msg + '\n');
  } catch (e) {}
}

process.on('uncaughtException', (e) => {
  logStart('uncaughtException: ' + (e && e.stack ? e.stack : e));
});

process.on('unhandledRejection', (e) => {
  logStart('unhandledRejection: ' + (e && e.stack ? e.stack : e));
});

/* ---------------- 路径 ---------------- */

/* 没上传任何 logo / 客户端图标时用的内置图标（猫咪） */
function defaultIconPath() {
  const p = path.join(__dirname, 'build', 'default-icon.png');
  return fs.existsSync(p) ? p : '';
}

/* 托盘用多尺寸 ico，缩放/高 DPI 下比 16px 位图清楚 */
/* 上传的客户端图标会被写成这个 ico，托盘/快捷方式都用它 */
/* 上传的客户端图标：单独存一套文件名，别和内置图互相覆盖 */
function customIconPath() {
  const p = path.join(app.getPath('userData'), 'app-icon.ico');
  return fs.existsSync(p) ? p : '';
}

/* 同一张图的 png 版，给「关于」窗那种 <img> 场景用 */
function customIconPng() {
  const p = path.join(app.getPath('userData'), 'app-icon.png');
  return fs.existsSync(p) ? p : '';
}

/* 内置图标转出来的 ico（快捷方式用），第一次用时生成，之后复用 */
function defaultIco() {
  const out = path.join(app.getPath('userData'), 'default-icon.ico');
  if (fs.existsSync(out)) return out;

  const png = defaultIconPath();
  if (!png) return '';

  try {
    const img = nativeImage.createFromPath(png);
    if (!img.isEmpty() && writeIco(img, out)) return out;
  } catch (e) {}

  return '';
}

/* 窗口/关于窗口当前该用的图：上传过就用上传的 */
function currentIconFile() {
  if (prefs.iconCustom) {
    const p = customIconPng() || customIconPath();
    if (p) return p;
  }

  return defaultIconPath() || iconPath();
}

function defaultTrayIconPath() {
  const ico = path.join(__dirname, 'build', 'tray.ico');
  if (fs.existsSync(ico)) return ico;
  return defaultIconPath();
}

function iconPath() {
  const p = path.join(__dirname, 'build', 'icon.png');
  return fs.existsSync(p) ? p : undefined;
}

/* ---------------- 服务端地址 ---------------- */

function normalizeOrigin(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '');
}

/* 只认用户填的（或环境变量给的）。客户端自己不起服务，所以没有默认值。 */
function serverOrigin() {
  return normalizeOrigin(process.env.PORTAL_SERVER) || normalizeOrigin(prefs.serverUrl) || '';
}

function isLocalOrigin(origin) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin);
}

/* 探测时带上桌面客户端 UA：服务端 --mode desktop 会据此放行。
   返回 { state: 'ok' | 'web-only' | 'offline', mode, version, status } */
function probeInfo(origin) {
  return new Promise((resolve) => {
    const offline = (status) => resolve({ state: 'offline', status: status || 0 });

    let target;
    try { target = new URL('/api/ping', origin || serverOrigin()); }
    catch (e) { return offline(0); }
    if (!target.host) return offline(0);

    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.get(target, {
      timeout: 2500,
      // 内网自签证书很常见，别因为这个连不上
      rejectUnauthorized: false,
      headers: { 'User-Agent': 'CorpPortalDesktop/' + app.getVersion() }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4000) body += c; });
      res.on('end', () => {
        let d = null;
        try { d = JSON.parse(body); } catch (e) {}

        if (res.statusCode === 200 && d && d.name === 'corp-portal') {
          return resolve({ state: 'ok', mode: d.mode || 'both', version: d.version || '', status: 200 });
        }

        // 403 + mode=web：服务端活着，只是不让桌面客户端连
        if (res.statusCode === 403 && d && d.mode === 'web') {
          return resolve({ state: 'web-only', mode: 'web', status: 403 });
        }

        offline(res.statusCode);
      });
    });
    req.on('error', () => offline(0));
    req.on('timeout', () => { req.destroy(); offline(0); });
  });
}

/* ---------------- 连接设置窗口 ---------------- */

/* 第一次打开、或者连不上时，先让用户填地址。
   填的东西要能真的连上才保存 —— 免得存了个错的、下次又进不去。 */
function createSetupWindow(origin, message) {
  if (setupWin && !setupWin.isDestroyed()) {
    setupWin.show();
    setupWin.focus();
    return setupWin;
  }

  const self = new BrowserWindow({
    width: 560,
    height: 494,
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    title: '连接服务端',
    icon: iconPath(),
    backgroundColor: '#f5f7fa',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'host-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  setupWin = self;
  self.setMenuBarVisibility(false);

  self.loadFile(path.join(__dirname, 'setup.html'), {
    query: {
      origin: normalizeOrigin(origin) || '',
      suggest: SUGGEST_ORIGIN,
      msg: message || ''
    }
  });

  self.once('ready-to-show', () => { if (!self.isDestroyed()) self.show(); });
  self.on('closed', () => { if (setupWin === self) setupWin = null; });
  self.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  return self;
}

function closeSetupWindow() {
  const target = setupWin;
  setupWin = null;
  if (target && !target.isDestroyed()) target.destroy();
}

/* 连上了才往下走；否则回到设置窗口 */
async function boot() {
  const origin = serverOrigin();

  if (!origin) {
    createSetupWindow('', '第一次使用，先填服务端地址。');
    return;
  }

  const info = await probeInfo(origin);

  if (info.state === 'ok') {
    createWindow();
    return;
  }

  createSetupWindow(origin, info.state === 'web-only'
    ? '这个服务端只开了网页版（--mode web），桌面客户端连不进去。让管理员改成 --mode both 或 desktop。'
    : '连不上 ' + origin + '。确认服务端已经启动，地址和端口没写错。');
}

/* ---------------- 窗口 ---------------- */

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0e141a',
    title: '企业信息中心',
    icon: currentIconFile(),
    autoHideMenuBar: prefs.hideMenuBar,
    webPreferences: {
      preload: path.join(__dirname, 'host-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      spellcheck: false,
      // 收进托盘时别让渲染进程被节流暂停，否则回来可能是一块白屏
      backgroundThrottling: false
    }
  });

  applyMenuBar();

  // 页签里的 <webview> 一律强制使用我们的 preload
  win.webContents.on('will-attach-webview', guardWebview);

  win.loadURL(serverOrigin() + '/');

  if (DEV) win.webContents.openDevTools({ mode: 'detach' });

  win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    // 页签里的 webview 失败不归这里管，只处理主页面
    if (!isMainFrame || !/\/\/?$/i.test(String(url || '').replace(/^https?:\/\/[^/]+/i, '/'))) return;

    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<body style="margin:0;display:grid;place-items:center;height:100vh;' +
      'font:15px/1.9 \'Microsoft YaHei\',system-ui;color:#33404d;background:#f6f8fa">' +
      '<div style="max-width:520px;padding:26px 30px;background:#fff;border-radius:14px;' +
      'box-shadow:0 18px 44px -24px rgba(16,24,40,.4)">' +
      '<h2 style="margin:0 0 10px;font-size:17px">连不上服务端</h2>' +
      '<p style="margin:0;color:#5a6672;word-break:break-all">' + escHtml(serverOrigin() || '（还没设置）') + '</p>' +
      '<p style="margin:14px 0 0;color:#8b95a1;font-size:13px">' +
      '服务端可能关机了，或者网络不通。菜单「文件 → 重新设置服务端…」可以换地址，改完重启客户端。</p>' +
      '</div></body>'
    ));
  });

  // 门户页面里的外链一律交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', handleClose);
  win.on('closed', () => { win = null; });

  // 主窗口动一下，下载浮窗跟着待在框里
  const reclamp = () => { if (dlWin && !dlWin.isDestroyed()) placeDlWindow(dlWin); };
  win.on('move', reclamp);
  win.on('resize', reclamp);
}

/* ---------------- 托盘 / 关闭行为 ---------------- */

let hiddenFromMinimized = false;

function showMain() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();

    // 从「最小化 → 收进托盘」这条路回来的，窗口常常是白的：
    // 改一下尺寸能强制重绘，用户基本看不出来
    if (hiddenFromMinimized) {
      hiddenFromMinimized = false;
      setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        try {
          const b = win.getBounds();
          win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height + 1 });
          setTimeout(() => {
            try { win.setBounds(b); } catch (e) {}
          }, 60);
        } catch (e) {}
      }, 30);
    }

    win.moveTop();
    win.focus();

    // Windows 不允许后台进程随便抢前台，抢不到就闪任务栏，让用户点一下
    setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isFocused()) {
        try { win.flashFrame(true); } catch (e) {}
        win.once('focus', () => { try { win.flashFrame(false); } catch (e) {} });
        setTimeout(() => { try { if (win && !win.isDestroyed()) win.flashFrame(false); } catch (e) {} }, 6000);
      }
    }, 260);

    return;
  }

  boot();
}

function ensureTray() {
  if (tray) return tray;

  // 自定义过就用上传的那张（已经存成 ico），否则用内置的猫
  const custom = prefs.iconCustom ? (customIconPath() || customIconPng()) : '';
  const useDefault = !custom;
  const ico = custom || defaultTrayIconPath() || iconPath();
  if (!ico) return null;

  let img = nativeImage.createFromPath(ico);
  if (!img.isEmpty() && !useDefault) img = img.resize({ width: 16, height: 16 });

  try {
    tray = new Tray(img);

    tray.setToolTip('企业信息中心');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主界面', click: () => showMain() },
      { type: 'separator' },
      { label: '检查更新', click: () => checkUpdate(true) },
      { label: '重新设置服务端…', click: () => createSetupWindow(serverOrigin(), '') },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } }
    ]));

    tray.on('click', () => showMain());
    tray.on('double-click', () => showMain());
  } catch (e) {
    tray = null;
  }

  return tray;
}

function hideToTray() {
  if (!ensureTray()) { quitting = true; app.quit(); return; }

  if (win && !win.isDestroyed()) {
    // 最小化状态下直接 hide，之后 show 出来会是一整块白屏（Electron 的老毛病），
    // 先把窗口恢复正常再收起来
    if (win.isMinimized()) {
      hiddenFromMinimized = true;
      try { win.restore(); } catch (e) {}
    }
    win.hide();
  }

  // 头一次收进托盘提示一句，免得以为关掉了
  if (!prefs.trayHinted) {
    prefs.trayHinted = true;
    savePrefs();
    try {
      tray.displayBalloon({
        title: '企业信息中心还在运行',
        content: '已经收进托盘，双击图标就能打开；要彻底退出请右键托盘图标。'
      });
    } catch (e) {}
  }
}

async function askCloseBehavior() {
  const opts = {
    type: 'question',
    message: '关闭主界面？',
    detail: '收到托盘后服务不中断，双击托盘图标就能回来。',
    buttons: ['最小化到托盘', '退出程序', '取消'],
    defaultId: prefs.closeAction === 'quit' ? 1 : 0,
    cancelId: 2,
    checkboxLabel: '记住我的选择，以后不再问',
    checkboxChecked: false,
    noLink: true
  };

  const p = parentWin();
  const r = p ? await dialog.showMessageBox(p, opts) : await dialog.showMessageBox(opts);

  return {
    action: r.response === 1 ? 'quit' : 'tray',
    cancel: r.response === 2,
    remember: !!r.checkboxChecked
  };
}

function handleClose(e) {
  if (quitting) return;

  // 没有托盘（比如图标读不出来）就别拦着了
  if (!iconPath()) return;

  e.preventDefault();

  if (!prefs.confirmClose) {
    if (prefs.closeAction === 'quit') { quitting = true; app.quit(); return; }
    hideToTray();
    return;
  }

  askCloseBehavior().then((r) => {
    if (r.cancel) return;

    if (r.remember) {
      prefs.closeAction = r.action;
      prefs.confirmClose = false;
      savePrefs();
    }

    if (r.action === 'quit') { quitting = true; app.quit(); return; }
    hideToTray();
  }).catch(() => {});
}

/* ---------------- webview 策略 ---------------- */

function isHttp(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

function guardWebview(event, webPreferences, params) {
  if (!isHttp(params.src)) {
    event.preventDefault();
    return;
  }

  delete webPreferences.preload;
  webPreferences.preload = path.join(__dirname, 'guest-preload.js');
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = false;
  webPreferences.webSecurity = true;
}

app.on('web-contents-created', (event, contents) => {
  if (contents.getType() !== 'webview') return;

  contents.setWindowOpenHandler(({ url }) => {
    if (isHttp(url) && win && !win.isDestroyed()) {
      win.webContents.send('guest-open-tab', url);
    }
    return { action: 'deny' };
  });

  contents.session.setPermissionRequestHandler((wc, permission, callback) => {
    callback(['clipboard-sanitized-write', 'fullscreen'].includes(permission));
  });
});

/* ---------------- 菜单 ---------------- */

/* 菜单栏占一行高度，公司电脑多是 1366×768，很值钱。
   默认仍显示，用户自己在「视图」里关掉，关掉后按 Alt 还能临时叫出来。 */
function applyMenuBar() {
  if (!win || win.isDestroyed()) return;

  win.setAutoHideMenuBar(!!prefs.hideMenuBar);
  win.setMenuBarVisibility(!prefs.hideMenuBar);

  const item = Menu.getApplicationMenu() && Menu.getApplicationMenu().getMenuItemById('toggle-menubar');
  if (item) item.checked = !!prefs.hideMenuBar;
}

function setMenuHidden(hidden) {
  prefs.hideMenuBar = !!hidden;
  savePrefs();
  applyMenuBar();
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '重新设置服务端…', click: () => createSetupWindow(serverOrigin(), '') },
        {
          label: '在浏览器中打开',
          enabled: !!serverOrigin(),
          click: () => { if (serverOrigin()) shell.openExternal(serverOrigin() + '/'); }
        },
        { type: 'separator' },
        { label: '当前服务端：' + (serverOrigin() || '未设置'), enabled: false },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', click: () => app.quit() }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { type: 'separator' },
        {
          id: 'toggle-menubar',
          label: '隐藏菜单栏（按 Alt 可临时显示）',
          type: 'checkbox',
          checked: !!prefs.hideMenuBar,
          accelerator: 'Ctrl+Shift+M',
          click: (item) => setMenuHidden(item.checked)
        }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '检查更新', click: () => checkUpdate(true) },
        { label: '关于', click: showAbout }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------- 关于 ---------------- */

function showAbout() {
  if (aboutWin && !aboutWin.isDestroyed()) { aboutWin.focus(); return; }

  aboutWin = new BrowserWindow({
    width: 470,
    height: 430,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: '关于',
    parent: win || undefined,
    icon: iconPath(),
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });

  const rows = [
    ['应用版本', app.getVersion()],
    ['Electron', process.versions.electron],
    ['Chromium', process.versions.chrome],
    ['Node', process.versions.node],
    ['服务端', serverOrigin() || '（未设置）']
  ];

  // 图标直接内联，省得去读文件路径。
  // 没上传过客户端图标时用内置那只猫，和托盘保持一致
  let logoSrc = '';
  try {
    const icoFile = currentIconFile();

    logoSrc = 'data:image/png;base64,' + fs.readFileSync(icoFile).toString('base64');
  } catch (e) {}

  const logo = logoSrc
    ? `<img class="logo" src="${logoSrc}" alt="">`
    : '<div class="logo">万</div>';

  const html = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:26px 28px;font:13px/1.7 "Segoe UI","Microsoft YaHei",system-ui;color:#1a2430;background:#fff}
    .head{overflow:hidden;margin-bottom:14px}
    .logo{width:52px;height:52px;border-radius:13px;background:#f2f7f6;padding:3px;
      display:grid;place-items:center;font-size:24px;font-weight:700;color:#fff;
      float:left;margin-right:12px;object-fit:contain}
    h1{margin:0 0 3px;font-size:16px;font-weight:600}
    p.sub{margin:0;color:#7b8590;font-size:12px}
    table{border-collapse:collapse;width:100%}
    td{padding:5px 0;vertical-align:top;font-size:12.5px}
    td.k{color:#7b8590;width:78px;white-space:nowrap}
    td.v{color:#1a2430;word-break:break-all;font-family:ui-monospace,Consolas,monospace}
  </style>
  <div class="head">
    ${logo}
    <h1>企业信息中心</h1>
    <p class="sub">桌面客户端 · v${app.getVersion()}</p>
  </div>
  <table>${rows.map(r => `<tr><td class="k">${r[0]}</td><td class="v">${String(r[1]).replace(/</g, '&lt;')}</td></tr>`).join('')}</table>`;

  aboutWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  aboutWin.on('closed', () => { aboutWin = null; });
}

/* ---------------- 渲染层（门户设置页）来的请求 ---------------- */

ipcMain.handle('portal:server-info', () => {
  const origin = serverOrigin();
  return {
    origin: origin,
    configured: !!normalizeOrigin(prefs.serverUrl),
    local: !!origin && isLocalOrigin(origin),
    packaged: PACKAGED,
    updateProxy: prefs.updateProxy || '',
    closeAction: prefs.closeAction,
    confirmClose: prefs.confirmClose,
    version: app.getVersion()
  };
});

/* 门户设置页里改地址：先验证能连上，再存 + 重启，避免存个打不开的 */
ipcMain.handle('portal:set-server', async (e, value) => {
  const url = normalizeOrigin(value);
  if (!url) return { ok: false, error: '先填地址，例如 http://192.168.3.20:8080' };

  const info = await probeInfo(url);
  if (info.state === 'web-only') {
    return { ok: false, error: '这个服务端只开了网页版（--mode web），桌面客户端连不进去' };
  }
  if (info.state !== 'ok') {
    return { ok: false, error: '连不上 ' + url + (info.status ? '（HTTP ' + info.status + '）' : '') };
  }

  prefs.serverUrl = url;
  savePrefs();

  setTimeout(() => { app.relaunch(); app.exit(0); }, 300);
  return { ok: true, origin: url, restart: true };
});

/* 关闭主界面时的行为 */
ipcMain.handle('portal:set-close-behavior', (e, action, confirm) => {
  if (action === 'tray' || action === 'quit') prefs.closeAction = action;
  if (typeof confirm === 'boolean') prefs.confirmClose = confirm;
  savePrefs();
  return { ok: true, closeAction: prefs.closeAction, confirmClose: prefs.confirmClose };
});

/* 更新下载代理：空字符串 = 直连 */
ipcMain.handle('portal:set-update-proxy', (e, value) => {
  const v = String(value || '').trim();
  if (v && !/^https?:\/\/[^\s]+$/i.test(v)) {
    return { ok: false, error: '代理要写成 http://127.0.0.1:7897 这样' };
  }
  prefs.updateProxy = v;
  savePrefs();
  return { ok: true, updateProxy: v };
});

/* 连接设置窗口用 */
ipcMain.handle('portal:probe-server', async (e, value) => {
  const url = normalizeOrigin(value);
  if (!url) return { ok: false, error: '先填地址，例如 http://192.168.3.20:8080' };

  const info = await probeInfo(url);
  if (info.state === 'ok') {
    return { ok: true, origin: url, version: info.version, mode: info.mode };
  }
  if (info.state === 'web-only') {
    return { ok: false, error: '这个服务端只开了网页版，桌面客户端连不进去' };
  }
  return { ok: false, error: '连不上 ' + url + (info.status ? '（HTTP ' + info.status + '）' : '，检查地址和端口') };
});

ipcMain.handle('portal:setup-save', async (e, value) => {
  const url = normalizeOrigin(value);
  if (!url) return { ok: false, error: '先填地址，例如 http://192.168.3.20:8080' };

  const info = await probeInfo(url);
  if (info.state === 'web-only') {
    return { ok: false, error: '这个服务端只开了网页版（--mode web），桌面客户端连不进去。让管理员改成 --mode both 或 desktop。' };
  }
  if (info.state !== 'ok') {
    return { ok: false, error: '连不上 ' + url + (info.status ? '（HTTP ' + info.status + '）' : '，检查地址和端口') };
  }

  prefs.serverUrl = url;
  savePrefs();

  if (win && !win.isDestroyed()) {
    // 运行中改地址：重启自己，省得半截状态对不上
    setTimeout(() => { app.relaunch(); app.exit(0); }, 200);
    return { ok: true, restart: true };
  }

  // 先开大厅再关设置窗：反过来的话「最后一个窗口关闭」会直接触发退出
  createWindow();
  closeSetupWindow();

  return { ok: true };
});

ipcMain.on('portal:theme', (e, theme) => {
  tipTheme = theme === 'dark' ? 'dark' : 'light';
  if (!dlWin || dlWin.isDestroyed()) return;

  // 直接换配色，不重建窗口（重建会闪、还会丢进度）
  dlExec('window.__dlTheme && window.__dlTheme(' + JSON.stringify(tipTheme) + ')');
});

ipcMain.on('portal:quit', () => app.quit());

ipcMain.on('portal:relaunch', () => {
  app.relaunch();
  app.exit(0);
});

/* ---------------- 下载进度 ---------------- */

/* 一个自己画的小窗，队列式管理。两种下载共用：
   - 客户端自身的更新包（https 直连 GitHub）
   - 页签里（webview）点的下载，走 will-download

   两个要点：
   1. 先让用户选保存路径，选完才开始真正下载；取消就整条取消，不显示进度。
   2. 多个文件同时下时在同一个小窗里排队，而不是一开一关地闪。 */

const DL_W = 460;
const DL_MIN_W = 380;
const DL_ROW_H = 58;
const DL_GAP = 10;
const DL_PAD = 24;
const DL_MAX_ROWS = 4;

let dlWin = null;
let dlTimer = null;
let dlSeq = 0;
const dlItems = new Map();   // id -> { name, cancel, state, ratio }

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let tipTheme = 'light';

function dlHtml(theme) {
  const dark = theme === 'dark';
  return `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    html,body{height:100%}
    body{margin:0;padding:12px 14px;overflow:hidden;background:${dark ? '#1b2027' : '#fff'};
      font:12.5px/1.5 "Segoe UI","Microsoft YaHei",system-ui;color:${dark ? '#e6ebf1' : '#1a2430'}}
    #list{display:flex;flex-direction:column;gap:${DL_GAP}px;max-height:100%;overflow:auto}
    .row{flex:0 0 auto}
    .top{display:flex;align-items:baseline;gap:8px}
    .nm{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .pct{flex-shrink:0;color:${dark ? '#98a3b0' : '#7b8590'};font-variant-numeric:tabular-nums}
    .bar{height:4px;border-radius:99px;background:${dark ? '#2c333c' : '#eef2f5'};overflow:hidden;margin:6px 0 5px}
    .bar i{display:block;height:100%;width:0;border-radius:99px;background:#2fa795;transition:width .18s linear}
    .ft{display:flex;align-items:center;gap:8px;color:${dark ? '#98a3b0' : '#7b8590'};font-size:11.5px;font-variant-numeric:tabular-nums}
    .ft .txt{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .ft button{flex-shrink:0;padding:2px 9px;border:1px solid ${dark ? '#39414b' : '#e0e6ec'};border-radius:5px;
      background:${dark ? '#242b34' : '#fff'};color:${dark ? '#c8d1dc' : '#41505c'};font:inherit;font-size:11px;cursor:pointer}
    .ft button:hover{background:${dark ? '#2d3540' : '#f4f7f9'}}
    .row.ok .bar i{background:#17a34a}
    .row.err .bar i{background:#e0484d}
    .row.err .nm,.row.err .txt{color:#e0484d}
    .row.ok .ft button,.row.err .ft button{display:none}
  </style>
  <div id="list"></div>
  <script>
    function row(id) { return document.querySelector('.row[data-id="' + id + '"]'); }
    window.__dl = {
      add: function (id, name) {
        var d = document.createElement('div');
        d.className = 'row';
        d.setAttribute('data-id', id);
        d.innerHTML =
          '<div class="top"><span class="nm"></span><span class="pct">0%</span></div>' +
          '<div class="bar"><i></i></div>' +
          '<div class="ft"><span class="txt">准备中…</span>' +
          '<button data-cancel="' + id + '">取消</button></div>';
        d.querySelector('.nm').textContent = name;
        d.querySelector('.nm').title = name;
        document.getElementById('list').appendChild(d);
      },
      set: function (id, p, t) {
        var d = row(id); if (!d) return;
        d.querySelector('.bar i').style.width = p + '%';
        d.querySelector('.pct').textContent = Math.round(p) + '%';
        if (t) d.querySelector('.txt').textContent = t;
      },
      finish: function (id, kind, t) {
        var d = row(id); if (!d) return;
        d.classList.add(kind);
        d.querySelector('.bar i').style.width = (kind === 'ok' ? 100 : 0) + '%';
        d.querySelector('.pct').textContent = kind === 'ok' ? '100%' : '';
        if (t) d.querySelector('.txt').textContent = t;
      },
      remove: function (id) { var d = row(id); if (d) d.remove(); }
    };
    window.__dlTheme = function (theme) {
      var dark = theme === 'dark';
      document.body.style.background = dark ? '#1b2027' : '#fff';
      document.body.style.color = dark ? '#e6ebf1' : '#1a2430';
      [].forEach.call(document.querySelectorAll('.bar'), function (b) { b.style.background = dark ? '#2c333c' : '#eef2f5'; });
      [].forEach.call(document.querySelectorAll('.pct, .ft'), function (x) { x.style.color = dark ? '#98a3b0' : '#7b8590'; });
    };
    document.getElementById('list').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cancel]');
      if (b && window.dlTip) window.dlTip.cancel(b.getAttribute('data-cancel'));
    });
  </script>`;
}

function dlHeight() {
  const n = Math.max(1, Math.min(dlItems.size, DL_MAX_ROWS));
  return DL_PAD + n * DL_ROW_H + (n - 1) * DL_GAP;
}

function placeDlWindow(w) {
  if (!win || win.isDestroyed() || !w || w.isDestroyed()) return;
  try {
    const b = win.getBounds();
    const h = dlHeight();
    const pad = 10;
    const ww = Math.min(DL_W, Math.max(DL_MIN_W, b.width - pad * 2));

    // 主窗口和屏幕工作区取交集：两边都不越界
    let area = { x: b.x, y: b.y, width: b.width, height: b.height };

    try {
      const disp = require('electron').screen.getDisplayMatching(b).workArea;
      const x1 = Math.max(area.x, disp.x);
      const y1 = Math.max(area.y, disp.y);
      const x2 = Math.min(area.x + area.width, disp.x + disp.width);
      const y2 = Math.min(area.y + area.height, disp.y + disp.height);

      if (x2 - x1 > 200 && y2 - y1 > 80) area = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    } catch (e) {}

    const minX = area.x + pad;
    const minY = area.y + pad;
    const maxX = area.x + area.width - ww - pad;
    const maxY = area.y + area.height - h - pad;

    const x = Math.max(minX, Math.min(maxX, Math.round(area.x + area.width - ww - 20)));
    const y = Math.max(minY, Math.min(maxY, Math.round(area.y + area.height - h - 56)));

    w.setBounds({ x, y, width: ww, height: h });
  } catch (e) {}
}

function ensureDlWindow() {
  // 刚要自动关闭时又来了新任务：撤销关闭，继续用这扇窗
  if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }

  if (dlWin && !dlWin.isDestroyed()) {
    if (!dlWin.isVisible()) dlWin.showInactive();
    return dlWin;
  }

  const self = new BrowserWindow({
    width: DL_W,
    height: dlHeight(),
    minWidth: DL_MIN_W,
    minHeight: 96,
    frame: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#ffffff',
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'dl-tip-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  dlWin = self;
  placeDlWindow(self);
  self.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(dlHtml(tipTheme)));
  self.once('ready-to-show', () => { if (!self.isDestroyed()) self.showInactive(); });
  self.on('closed', () => { if (dlWin === self) dlWin = null; });
  self.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  return self;
}

function dlExec(js) {
  if (!dlWin || dlWin.isDestroyed()) return Promise.resolve();
  return dlWin.webContents.executeJavaScript(js).catch(() => {});
}

function dlAdd(name, cancel) {
  const id = ++dlSeq;
  dlItems.set(id, { name: name, cancel: cancel, state: 'run', ratio: 0 });

  ensureDlWindow();
  dlExec('window.__dl.add(' + id + ',' + JSON.stringify(String(name || '下载文件')) + ')');

  placeDlWindow(dlWin);
  return id;
}

function dlSet(id, pct, text, ratio) {
  const it = dlItems.get(id);
  if (!it || it.state !== 'run') return;

  if (typeof ratio === 'number') it.ratio = Math.max(0, Math.min(1, ratio));

  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  dlExec('window.__dl.set(' + id + ',' + JSON.stringify(p) + ',' + JSON.stringify(String(text || '')) + ')');
  updateTaskbar();
}

function dlFinish(id, kind, text) {
  const it = dlItems.get(id);
  if (!it) return;

  it.state = kind;
  it.cancel = null;

  dlExec('window.__dl.finish(' + id + ',' + JSON.stringify(kind) + ',' + JSON.stringify(String(text || '')) + ')');
  updateTaskbar();

  setTimeout(() => {
    dlItems.delete(id);
    dlExec('window.__dl.remove(' + id + ')');

    if (!dlItems.size) {
      closeDlWindow(220);
    } else {
      placeDlWindow(dlWin);
    }
  }, 2800);
}

function closeDlWindow(delay) {
  if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }

  const target = dlWin;
  if (!target || target.isDestroyed()) { dlWin = null; return; }

  if (!delay) {
    dlWin = null;
    target.destroy();
    return;
  }

  dlTimer = setTimeout(() => {
    dlTimer = null;
    if (!target.isDestroyed()) target.destroy();
    if (dlWin === target) dlWin = null;
    setTaskbarProgress(-1);
  }, delay);
}

function setTaskbarProgress(ratio) {
  if (!win || win.isDestroyed()) return;
  try { win.setProgressBar(ratio > 0 && ratio < 1 ? ratio : -1); } catch (e) {}
}

/* 多个同时下时，任务栏进度取平均，别来回跳 */
function updateTaskbar() {
  const running = Array.from(dlItems.values()).filter((x) => x.state === 'run');
  if (!running.length) { setTaskbarProgress(-1); return; }

  const avg = running.reduce((s, x) => s + (x.ratio || 0), 0) / running.length;
  setTaskbarProgress(Math.max(0.01, avg));
}

function notifyDone(name, savePath) {
  if (!Notification.isSupported()) return;
  try {
    const n = new Notification({ title: '下载完成', body: name, icon: iconPath() });
    n.on('click', () => { if (savePath) shell.showItemInFolder(savePath); });
    n.show();
  } catch (e) {}
}

/* 页签里点「下载」：Electron 默认会自己弹保存框并立刻开下，
   结果就是「还没选路径，进度条已经跑了」。这里改成自己控：
   先同步弹保存框 → 取消就整条取消 → 选了才 setSavePath 开始下。 */
function hookDownloads() {
  session.defaultSession.on('will-download', (event, item) => {
    const name = item.getFilename() || '下载文件';

    let savePath = '';
    try {
      const opts = {
        title: '保存文件',
        defaultPath: path.join(app.getPath('downloads'), name),
        buttonLabel: '保存'
      };
      savePath = (win && !win.isDestroyed())
        ? dialog.showSaveDialogSync(win, opts)
        : dialog.showSaveDialogSync(opts);
    } catch (e) {
      savePath = '';
    }

    if (!savePath) {
      try { item.cancel(); } catch (e) {}
      return;
    }

    try { item.setSavePath(savePath); } catch (e) {}

    const id = dlAdd(name, () => { try { item.cancel(); } catch (e) {} });

    item.on('updated', (e, state) => {
      if (state === 'interrupted') return dlSet(id, 0, '连接中断，正在重试…');
      if (state !== 'progressing') return;

      const got = item.getReceivedBytes();
      const tot = item.getTotalBytes();

      if (tot > 0) {
        dlSet(id, (got / tot) * 100, fmtSize(got) + ' / ' + fmtSize(tot), got / tot);
      } else {
        dlSet(id, 0, '已接收 ' + fmtSize(got));
      }
    });

    item.on('done', (e, state) => {
      if (state === 'completed') {
        dlFinish(id, 'ok', '已保存到 ' + path.basename(item.getSavePath()));
        notifyDone(name, item.getSavePath());
      } else if (state === 'cancelled') {
        dlFinish(id, 'err', '已取消');
      } else {
        dlFinish(id, 'err', '下载失败');
      }
    });
  });
}

ipcMain.on('dl-tip-cancel', (e, id) => {
  const it = dlItems.get(Number(id));
  if (!it || it.state !== 'run') return;

  const fn = it.cancel;
  it.cancel = null;
  if (fn) { try { fn(); } catch (e) {} }

  dlFinish(Number(id), 'err', '已取消');
});

/* ---------------- 弹窗辅助 ---------------- */

/* 更新检查可能在「连接服务端」窗口里点，那时还没有大厅窗口，
   所以父窗口要动态找，实在没有就独立弹。 */
function parentWin() {
  if (win && !win.isDestroyed()) return win;
  if (setupWin && !setupWin.isDestroyed()) return setupWin;
  return null;
}

function msgBox(opts) {
  const p = parentWin();
  return p ? dialog.showMessageBox(p, opts) : dialog.showMessageBox(opts);
}

function msgBoxSync(opts) {
  const p = parentWin();
  return p ? dialog.showMessageBoxSync(p, opts) : dialog.showMessageBoxSync(opts);
}

ipcMain.handle('portal:check-update', () => checkUpdate(true));

/* 标记为「不支持内嵌」的服务：开独立窗口，不再塞进 webview */
ipcMain.handle('portal:open-window', (e, url, title) => {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: '地址不正确' };

  try {
    const w = new BrowserWindow({
      width: 1240,
      height: 840,
      title: String(title || '') || '企业信息中心',
      icon: iconPath(),
      autoHideMenuBar: true,
      backgroundColor: '#0e141a',
      webPreferences: { contextIsolation: true, nodeIntegration: false, spellcheck: false }
    });

    w.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:/i.test(target)) shell.openExternal(target);
      return { action: 'deny' };
    });

    w.loadURL(u);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/* 选本机程序，顺便把图标取出来 */
ipcMain.handle('portal:pick-app', async () => {
  const parent = (win && !win.isDestroyed()) ? win : undefined;
  const opts = {
    title: '选择要添加的程序（可多选）',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '程序', extensions: ['exe', 'lnk', 'bat', 'cmd', 'url'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  };

  const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  if (r.canceled || !r.filePaths || !r.filePaths.length) return null;

  const out = [];

  for (const file of r.filePaths) {
    out.push({
      path: file,
      name: path.basename(file).replace(/\.[^.]+$/, ''),
      icon: await iconForPath(file)
    });
  }

  return out;
});

/* 取一个 exe/.lnk 的图标。.lnk 指向的 exe 已经不在了就别硬取，
   否则 Windows 会给「白纸 + 箭头」那个通用快捷方式图标，看着像图标丢了 */
async function iconForPath(file) {
  let iconFile = file;
  let lnkMissing = false;

  if (/\.lnk$/i.test(file)) {
    try {
      const sc = shell.readShortcutLink(file);
      if (sc) {
        const fromIcon = sc.icon ? String(sc.icon).split(",")[0].replace(/^"|"$/g, "") : "";
        if (fromIcon && fs.existsSync(fromIcon)) iconFile = fromIcon;
        else if (sc.target && fs.existsSync(sc.target)) iconFile = sc.target;
        else lnkMissing = true;
      }
    } catch (err) {
      lnkMissing = true;
    }
  }

  if (lnkMissing) return '';

  for (const candidate of [iconFile, file]) {
    if (!candidate) continue;
    try {
      const img = await app.getFileIcon(candidate, { size: 'large' });
      if (!img.isEmpty()) return img.toDataURL();
    } catch (err) {}
  }

  return '';
}

ipcMain.handle('portal:icons', async (e, list) => {
  const items = Array.isArray(list) ? list.slice(0, 40) : [];
  const out = [];

  for (const it of items) {
    const file = String((it && it.path) || '');
    if (!file) { out.push(''); continue; }
    out.push(await iconForPath(file));
  }

  return out.map(function (x) { return x || ''; });
});

/* ---------------- 桌面 / 开始菜单快捷方式图标 ---------------- */
/* 不靠名字找：把桌面、开始菜单、公共桌面、任务栏固定区里的 .lnk 都读一遍，
   谁指向本程序的 exe 就算「我们的快捷方式」。用户改过名字也认得出。 */
function shortcutFiles() {
  const dirs = [];

  try { dirs.push(app.getPath('desktop')); } catch (e) {}
  try { dirs.push(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')); } catch (e) {}
  try { dirs.push('C:////Users////Public////Desktop'); } catch (e) {}
  try {
    dirs.push(path.join(app.getPath('appData'), 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'));
  } catch (e) {}

  const out = [];

  dirs.forEach(function (d) {
    let names = [];

    try { names = fs.readdirSync(d); } catch (e) { return; }

    names.filter(function (n) { return /\.lnk$/i.test(n); }).slice(0, 400).forEach(function (n) {
      out.push(path.join(d, n));
    });
  });

  return out;
}

function isOurShortcut(p) {
  try {
    const info = shell.readShortcutLink(p);
    const t = String(info.target || '').toLowerCase();
    if (!t) return false;

    if (t === String(process.execPath).toLowerCase()) return true;

    return /企业信息中心\.exe$/.test(t) || /portal-(portable-)?[\d.]+\.exe$/.test(t);
  } catch (e) {
    return false;
  }
}

/* 自定义 logo 生成的 ico，有就用它，否则用 exe 自带的图标 */
function shortcutIconFile() {
  try {
    if (prefs.iconCustom) {
      const p = customIconPath();
      if (p) return p;
    }

    const d = defaultIco();
    if (d) return d;
  } catch (e) {}

  return process.execPath;
}

/* 图标文件内容变了就换个文件名：
   Explorer 按路径缓存图标，同名文件改了内容它经常不认（属性里能看到新的，
   桌面上还是旧的）。路径一变，缓存自然失效。 */
function versionedIco(icoPath) {
  try {
    if (!/\.ico$/i.test(icoPath)) return icoPath;

    const buf = fs.readFileSync(icoPath);
    const hash = require('crypto').createHash('md5').update(buf).digest('hex').slice(0, 8);
    const dir = path.dirname(icoPath);
    const base = path.basename(icoPath, '.ico');
    const out = path.join(dir, base + '-' + hash + '.ico');

    if (!fs.existsSync(out)) fs.writeFileSync(out, buf);

    // 同前缀的旧版本留最近两个，其余清掉
    const olds = fs.readdirSync(dir)
      .filter(function (n) { return n.indexOf(base + '-') === 0 && /\.ico$/i.test(n); })
      .map(function (n) { return path.join(dir, n); })
      .filter(function (p) { return p !== out; });

    olds.slice(0, Math.max(0, olds.length - 1)).forEach(function (p) {
      try { fs.unlinkSync(p); } catch (e) {}
    });

    return out;
  } catch (e) {
    return icoPath;
  }
}

/* 同步快捷方式图标；桌面一个都没有时顺手建一个（只在打包版做） */
function syncShortcutIcons(iconFile, opts) {
  const icon = versionedIco(iconFile || shortcutIconFile());
  const options = opts || {};

  let updated = 0;
  let created = 0;

  shortcutFiles().forEach(function (p) {
    if (!isOurShortcut(p)) return;

    try {
      shell.writeShortcutLink(p, 'update', { icon: icon, iconIndex: 0 });
      updated++;
    } catch (e) {}
  });

  if (!updated && options.create && app.isPackaged) {
    try {
      const desk = path.join(app.getPath('desktop'), '企业信息中心.lnk');

      if (!fs.existsSync(desk)) {
        shell.writeShortcutLink(desk, 'create', {
          target: process.execPath,
          icon: icon,
          iconIndex: 0,
          description: '企业信息中心'
        });
        created++;
      }
    } catch (e) {}
  }

  // 资源管理器图标缓存，戳一下让它重读
  if (updated || created) {
    try {
      const cp = require('child_process');
      cp.spawn('ie4uinit.exe', ['-show'], { detached: true, stdio: 'ignore' }).unref();

      // 新版 Windows 上这条才真正清缓存，失败就算了
      try { cp.spawn('ie4uinit.exe', ['-ClearIconCache'], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
    } catch (e) {}
  }

  return { updated: updated, created: created, icon: icon };
}

/* 原生图 → 多尺寸 .ico，给快捷方式用 */
function writeIco(img, file) {
  try {
    const sizes = [16, 24, 32, 48, 64, 128, 256];
    const frames = sizes.map(function (sz) {
      return { size: sz, png: img.resize({ width: sz, height: sz, quality: 'best' }).toPNG() };
    });

    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(frames.length, 4);

    const dir = Buffer.alloc(16 * frames.length);
    let offset = 6 + dir.length;

    frames.forEach(function (f, i) {
      const o = i * 16;
      dir[o] = f.size === 256 ? 0 : f.size;
      dir[o + 1] = f.size === 256 ? 0 : f.size;
      dir.writeUInt16LE(1, o + 4);
      dir.writeUInt16LE(32, o + 6);
      dir.writeUInt32LE(f.png.length, o + 8);
      dir.writeUInt32LE(offset, o + 12);
      offset += f.png.length;
    });

    fs.writeFileSync(file, Buffer.concat([header, dir].concat(frames.map(function (f) { return f.png; }))));
    return true;
  } catch (e) {
    return false;
  }
}

/* 取图片字节：只认 http(s)，最多 6MB */
function fetchBuffer(url, depth) {
  return new Promise((resolve, reject) => {
    if ((depth || 0) > 4) return reject(new Error('跳转太多层'));

    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('地址不对')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('只支持 http(s)'));

    const mod = u.protocol === 'https:' ? require('https') : require('http');

    const req = mod.get(u, { timeout: 8000, headers: { 'User-Agent': 'CorpPortalDesktop/icon' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchBuffer(new URL(res.headers.location, u).toString(), (depth || 0) + 1));
      }

      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }

      const chunks = [];
      let size = 0;

      res.on('data', (c) => {
        size += c.length;
        if (size > 6 * 1024 * 1024) { req.destroy(); reject(new Error('图片太大')); return; }
        chunks.push(c);
      });

      res.on('end', () => resolve(Buffer.concat(chunks)));
    });

    req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
    req.on('error', reject);
  });
}

/* 打开日志目录（设置里那个按钮） */
ipcMain.handle('portal:open-logs', async () => {
  try {
    const dir = app.getPath('userData');
    const err = await shell.openPath(dir);
    return { ok: !err, dir: dir, error: err || '' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* 手动修一次快捷方式图标（设置里那个按钮） */
ipcMain.handle('portal:fix-shortcuts', async () => {
  try {
    const r = syncShortcutIcons(null, { create: true });
    return { ok: true, updated: r.updated, created: r.created };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* 运行时换图标：窗口（任务栏）+ 托盘，传 data URL 或 http(s) 地址 */
ipcMain.handle('portal:set-icon', async (e, src) => {
  const raw = String(src || '');

  try {
    let img = null;

    if (raw === 'app:default') {
      const def = defaultIconPath();
      if (!def) return { ok: false, error: '没有内置图标' };
      img = nativeImage.createFromPath(def);
    } else if (/^data:image\//i.test(raw)) {
      img = nativeImage.createFromDataURL(raw);
    } else if (/^https?:\/\//i.test(raw)) {
      const buf = await fetchBuffer(raw);
      img = nativeImage.createFromBuffer(buf);
    } else {
      return { ok: false, error: '不认识的图片来源' };
    }

    if (!img || img.isEmpty()) return { ok: false, error: '图片解不开' };

    // 用内置图标 = 没自定义过，别让下次启动又拿旧的自定义 ico
    if (raw === 'app:default') {
      prefs.iconCustom = false;
      savePrefs();
    }

    // 太大就缩一下，窗口图标 256 足够
    const size = img.getSize();
    if (size.width > 512 || size.height > 512) img = img.resize({ width: 256, height: 256 });

    if (win && !win.isDestroyed()) win.setIcon(img);

    if (tray) {
      try {
        const t = (raw === 'app:default' && defaultTrayIconPath())
          ? nativeImage.createFromPath(defaultTrayIconPath())
          : img.resize({ width: 16, height: 16 });

        if (!t.isEmpty()) tray.setImage(t);
      } catch (err) {}
    }

    // 快捷方式也跟着换：把图写成 ico，指过去
    try {
      const isDefault = raw === 'app:default';
      const icoFile = isDefault
        ? path.join(app.getPath('userData'), 'default-icon.ico')
        : path.join(app.getPath('userData'), 'app-icon.ico');

      if (!isDefault) {
        try {
          fs.writeFileSync(path.join(app.getPath('userData'), 'app-icon.png'),
            img.resize({ width: 256, height: 256, quality: 'best' }).toPNG());
        } catch (e) {}
      }

      if (writeIco(img, icoFile)) {
        // 内置图标不算「自定义」，重启后还要按默认来
        prefs.iconCustom = !isDefault;
        savePrefs();
        syncShortcutIcons(icoFile, { create: false });
      }
    } catch (e) {}

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('portal:open-path', async (e, target) => {
  const target_ = String(target || '');
  if (!target_) return { ok: false, error: '路径为空' };
  try {
    const err = await shell.openPath(target_);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/* ---------------- 更新 ---------------- */

function cmpVersion(a, b) {
  const pa = String(a || '0').split('-')[0].split('.');
  const pb = String(b || '0').split('-')[0].split('.');
  for (let i = 0; i < 3; i++) {
    const x = parseInt(pa[i], 10) || 0;
    const y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function httpGetJson(url, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };

    const req = https.get(url, {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'corp-portal-desktop' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpGetJson(res.headers.location, timeout).then(finish);
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 200000) body += c; });
      res.on('end', () => {
        try { finish(JSON.parse(body)); } catch (e) { finish(null); }
      });
    });

    req.setTimeout(timeout || 8000, () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
  });
}

async function checkUpdate(manual) {
  const rel = await httpGetJson(`https://api.github.com/repos/${REPO}/releases/latest`, 8000);

  if (!rel || !rel.tag_name) {
    if (manual) {
      msgBox({
        type: 'warning',
        title: '检查更新',
        message: '连不上更新服务',
        detail: '这台机器可能访问不了外网，或者暂时被限流。可以到内网共享盘拿新版本。'
      });
    }
    return;
  }

  const latest = String(rel.tag_name).replace(/^v/i, '');
  if (cmpVersion(latest, app.getVersion()) <= 0) {
    if (manual) {
      msgBox({
        type: 'info',
        title: '检查更新',
        message: '已是最新版本',
        detail: '当前 v' + app.getVersion()
      });
    }
    return;
  }

  const ans = await msgBox({
    type: 'info',
    title: '发现新版本',
    message: `发现 v${latest}（当前 v${app.getVersion()}）`,
    detail: String(rel.body || '').slice(0, 700) || '（这个版本没有写更新说明）',
    buttons: ['下载并安装', '打开下载页', '稍后'],
    defaultId: 0,
    cancelId: 2
  });

  if (ans.response === 1) {
    shell.openExternal(rel.html_url);
    return;
  }
  if (ans.response === 0) downloadAndInstall(rel);
}

function normalizeProxy(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '');
}

/* 安装版还是便携版：两个附件都有就问一句，按当前运行方式给推荐 */
/* 当前是哪种安装形态：便携版 / 目录版 / 安装版 */
function installKind() {
  if (process.env.PORTABLE_EXECUTABLE_FILE || process.env.PORTABLE_EXECUTABLE_DIR) return 'portable';

  try {
    const dir = path.dirname(app.getPath('exe'));
    if (fs.readdirSync(dir).some(function (n) { return /^Uninstall .+\.exe$/i.test(n); })) return 'setup';
  } catch (e) {}

  return 'unpacked';
}

function kindLabel(kind) {
  if (kind === 'portable') return '便携版（单个 exe）';
  if (kind === 'setup') return '安装版（装在系统里）';
  return '目录版（解压出来的文件夹）';
}

/* 手动选择时用的四选一，返回 {kind, asset} */
function askWhichBuild(rel, setup, portable, unpacked) {
  const runningPortable = installKind() === 'portable';

  const ans = msgBoxSync({
    type: 'question',
    message: '下载哪个版本？',
    detail: '安装版：装到本机，有开始菜单和桌面快捷方式，双击即开。\n' +
      '目录版：解压一次，以后直接点里面的 exe，启动和安装版一样快，不写注册表。\n' +
      '便携版：单个 exe，放哪都能跑，但每次双击都要先解压到临时目录。',
    buttons: ['安装版', '目录版', '便携版', '取消'],
    defaultId: runningPortable ? 2 : 0,
    cancelId: 3,
    noLink: true
  });

  if (ans === 3) return null;

  const order = [
    { kind: 'setup', asset: setup },
    { kind: 'unpacked', asset: unpacked },
    { kind: 'portable', asset: portable }
  ].filter(function (x) { return !!x.asset; });

  return order[ans] || order[0] || null;
}

/* 按当前安装形态自动选包，最多问一句「现在更新吗」 */
function pickAsset(rel) {
  const assets = rel.assets || [];
  const setup = assets.find((x) => /setup.*\.exe$/i.test(x.name));
  const portable = assets.find((x) => /portable.*\.exe$/i.test(x.name));
  const unpacked = assets.find((x) => /unpacked.*\.zip$/i.test(x.name));
  const anyExe = assets.find((x) => /\.exe$/i.test(x.name)) || null;

  const kind = installKind();

  // 按当前形态挑同类型的包，没有就退而求其次
  let best = null;
  if (kind === 'portable') best = portable ? { kind: 'portable', asset: portable } : (unpacked ? { kind: 'unpacked', asset: unpacked } : null);
  else if (kind === 'setup') best = setup ? { kind: 'setup', asset: setup } : (portable ? { kind: 'portable', asset: portable } : null);
  else best = unpacked ? { kind: 'unpacked', asset: unpacked } : (portable ? { kind: 'portable', asset: portable } : null);

  if (!best) best = anyExe ? { kind: 'other', asset: anyExe } : null;
  if (!best) return null;

  const tag = String(rel.tag_name || rel.name || '');

  const ans = msgBoxSync({
    type: 'question',
    message: '发现新版本 ' + tag,
    detail: '当前是：' + kindLabel(kind) + '\n' +
      '将下载：' + best.asset.name + '\n\n' +
      (best.kind === 'unpacked'
        ? '下载后会解压并覆盖当前目录，然后自动重启。'
        : best.kind === 'setup'
          ? '下载后会运行安装程序，按提示装完即可。'
          : '下载后新文件会放在同一个文件夹，点「切换并重启」就换过去。'),
    buttons: ['立即更新', '选其他版本', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  });

  if (ans === 2) return null;

  const chosen = ans === 1 ? askWhichBuild(rel, setup, portable, unpacked) : best;
  if (!chosen) return null;

  // 安装版装到系统里，再来一份目录版就成了两份，容易搞不清哪个在跑
  if (kind === 'setup' && chosen.kind === 'unpacked') {
    msgBox({
      type: 'info',
      message: '安装版请用安装包更新',
      detail: '你现在是安装版（装在系统里）。目录版会在旁边另建一个文件夹，' +
        '装完就有两份，双击哪个全看运气。\n\n要换成目录版，请先卸载安装版再装目录版。'
    });
    return null;
  }

  return chosen;
}

/* 目录版装到哪：便携版旁边建一个「企业信息中心」文件夹；
   已经在这个文件夹里跑，就更新它自己 */
function unpackTargetDir() {
  // 目录版统一装在「企业信息中心」这个固定名字的文件夹里。
  // 老版本可能叫「企业信息中心-1.5.8」这种，更新完会被整个删掉。
  let base = portableExe() ? path.dirname(portableExe()) : path.dirname(app.getPath('exe'));

  // 正跑在 .portal-stage-xxx 里的话，安装目录在它的上一级
  if (path.basename(base).indexOf('.portal-stage-') === 0) base = path.dirname(base);

  return path.join(base, '企业信息中心');
}

/* 先解到临时目录，重启进临时目录后再覆盖目标目录：
   正在运行的这份文件谁都不能覆盖，但「从别处跑起来去覆盖它」可以 */
/* 换进程：先 relaunch，再把窗口全关掉强退。
   只要本进程赖着不退，relaunch 就不会发生，表现就是「下载完没反应」 */
/* 便携版没法「就地替换」：exe 被它自己的 launcher 进程占着（EBUSY），
   运行期间任何进程都覆盖不了，包括它自己 —— 所以不硬来：
   新版本落到同一个文件夹、用真实版本号命名，重启到它，旧的下次启动再删。
   文件名带版本号确实不如原地替换好看，但零失败：不碰正在运行的那个文件。 */
function portableExe() {
  return process.env.PORTABLE_EXECUTABLE_FILE || '';
}

/* 切换后要清理的旧 exe：新实例起来再删（那时旧进程已经退了） */
function cleanReplacedPortable() {
  const old = prefs.replacedExe;
  if (!old) return;

  let tries = 0;

  const tick = () => {
    if (!fs.existsSync(old)) { prefs.replacedExe = ''; savePrefs(); return; }
    try {
      fs.unlinkSync(old);
      prefs.replacedExe = '';
      savePrefs();
    } catch (e) {
      if (++tries < 20) setTimeout(tick, 800);
    }
  };

  tick();
}

/* 老版本可能留下的 .old / .new 残骸 */
function cleanPortableLeftovers() {
  const dest = portableExe();
  if (!dest) return;

  ['.old', '.new'].forEach((suffix) => {
    const f = dest + suffix;
    let tries = 0;

    const tick = () => {
      if (!fs.existsSync(f)) return;
      try { fs.unlinkSync(f); }
      catch (e) { if (++tries < 8) setTimeout(tick, 900); }
    };

    tick();
  });
}

/* 同步等待：覆盖被占用时重试之间停一下 */
function sleepSync(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      require('child_process').execFileSync(process.platform === 'win32' ? 'ping' : 'sleep',
        process.platform === 'win32' ? ['-n', '1', '127.0.0.1'] : ['0.1'],
        { stdio: "ignore", windowsHide: true });
    } catch (e) {
      break;
    }
  }
}

const zlib = require('zlib');

function zipEntries(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const list = [];

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const flag = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);

    const rawName = buf.subarray(off + 46, off + 46 + nameLen);
    let name = rawName.toString('utf8');

    // 没打 UTF-8 标记的，多半是 7-Zip 在中文系统上按 GBK 写的
    if (!(flag & 0x800)) {
      try {
        const gbk = new TextDecoder('gbk').decode(rawName);
        if (gbk) name = gbk;
      } catch (e) {}
    }

    name = name.replace(/\\/g, '/');
    list.push({ name, method, csize, lho });
    off += 46 + nameLen + extraLen + cmtLen;
  }

  return list;
}

async function unzipTo(zipPath, outDir, onProgress) {
  const buf = await fs.promises.readFile(zipPath);
  const list = zipEntries(buf).filter((e) => !/\/$/.test(e.name));

  let done = 0;

  for (const e of list) {
    if (e.name.indexOf('..') > -1 || e.name.charAt(0) === '/') throw new Error('压缩包里路径不对：' + e.name);

    const dest = path.join(outDir, e.name);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });

    const nl = buf.readUInt16LE(e.lho + 26);
    const el = buf.readUInt16LE(e.lho + 28);
    const start = e.lho + 30 + nl + el;
    const raw = buf.subarray(start, start + e.csize);

    let data = raw;
    if (e.method === 8) {
      data = await new Promise((res, rej) => {
        zlib.inflateRaw(raw, (err, out) => (err ? rej(err) : res(out)));
      });
    }

    await fs.promises.writeFile(dest, data);
    done++;
    if (onProgress && (done % 8 === 0 || done === list.length)) onProgress(done, list.length);
  }

  return done;
}

/* 递归覆盖复制。fs.cpSync 覆盖已存在文件时会抛「errno 0」的假错误 */
function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });

  fs.readdirSync(src).forEach(function (name) {
    const s = path.join(src, name);
    const d = path.join(dst, name);

    if (fs.statSync(s).isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  });
}

/* 安装版更新：退出客户端，把舞台让给安装程序，不需要 relaunch 回去 */
function quitForInstall() {
  quitting = true;

  try {
    BrowserWindow.getAllWindows().forEach(function (w) {
      try { w.destroy(); } catch (e) {}
    });
  } catch (e) {}

  setTimeout(function () { app.quit(); }, 150);
  setTimeout(function () { app.exit(0); }, 2500);
}

function restartInto(exePath) {
  try {
    app.relaunch({ execPath: exePath, args: [] });
    updateLog('relaunch -> ' + exePath);
  } catch (e) {
    updateLog('relaunch 失败：' + e.message);
  }

  quitting = true;

  try {
    BrowserWindow.getAllWindows().forEach(function (w) {
      try { w.destroy(); } catch (e) {}
    });
  } catch (e) {}

  setTimeout(function () { app.quit(); }, 150);
  setTimeout(function () { app.exit(0); }, 2500);   // 兜底
}

async function installUnpacked(zipPath, assetName, id) {
  try {
    const tag = (String(assetName).match(/unpacked-(.+)\.zip$/i) || [])[1] || ('v' + app.getVersion());

    const target = unpackTargetDir();
    const stage = path.join(path.dirname(target), '.portal-stage-' + tag);

    updateLog('下载完成，开始解压 ' + assetName + ' -> ' + stage + '（目标 ' + target + '）');

    let outDir = stage;
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
      await fs.promises.mkdir(outDir, { recursive: true });
      await fs.promises.access(outDir, fs.constants.W_OK);
    } catch (e) {
      outDir = path.join(app.getPath('userData'), 'app-' + tag);
      await fs.promises.mkdir(outDir, { recursive: true }).catch(() => {});
      updateLog('安装目录不可写，改解到 ' + outDir);
    }

    dlSet(id, 0, '正在解压…');
    await unzipTo(zipPath, outDir, (done, total) => {
      dlSet(id, (done / total) * 100, '解压 ' + done + '/' + total);
    });
    updateLog('解压完成：' + outDir);

    const exe = path.join(outDir, '企业信息中心.exe');
    if (!fs.existsSync(exe)) throw new Error('解压后没找到主程序');

    dlFinish(id, 'ok', '正在安装…');

    prefs.pendingInstall = {
      stage: outDir,
      target: target,
      oldDir: path.dirname(app.getPath('exe')),
      oldPortable: portableExe() || ''
    };
    savePrefs();
    updateLog('已记录待安装任务，重启进入临时目录');

    restartInto(exe);
  } catch (e) {
    updateLog('安装异常：' + (e && e.message));
    dlFinish(id, 'err', '安装失败');
    msgBox({
      type: 'error',
      message: '安装失败',
      detail: ((e && e.message) || String(e)) + '\n\n日志：' + path.join(app.getPath('userData'), 'update.log') +
        '\n也可以到发布页手动下载 zip，解压覆盖当前目录。'
    });
  }
}

function updateLog(line) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'),
      new Date().toISOString() + '  ' + line + '\n');
  } catch (e) {}
}

/* 更新成功后，把旁边那些「企业信息中心-x.y.z」的老目录清掉 */
function cleanOldVersionDirs(targetDir) {
  const parent = path.dirname(targetDir);
  const self = path.dirname(app.getPath('exe'));

  try {
    fs.readdirSync(parent)
      .filter(function (n) { return /^企业信息中心-\d/.test(n); })
      .forEach(function (n) {
        const dir = path.join(parent, n);
        if (path.resolve(dir) === path.resolve(self)) return;
        if (path.resolve(dir) === path.resolve(targetDir)) return;
        try {
          if (!fs.existsSync(path.join(dir, '企业信息中心.exe'))) return;
          fs.rmSync(dir, { recursive: true, force: true });
          updateLog('已清掉旧版本目录 ' + dir);
        } catch (e) {
          updateLog('旧版本目录删不掉 ' + dir + '：' + e.message);
        }
      });
  } catch (e) {}
}

function applyPendingInstall() {
  const pi = prefs.pendingInstall;
  if (!pi || !pi.stage || !pi.target) return false;

  const stageExe = path.join(pi.stage, '企业信息中心.exe');
  const targetExe = path.join(pi.target, '企业信息中心.exe');

  updateLog('开始安装：stage=' + pi.stage + ' target=' + pi.target);

  if (!fs.existsSync(stageExe)) {
    updateLog('临时目录里没有主程序，放弃');
    prefs.pendingInstall = null;
    savePrefs();
    return false;
  }

  let ok = false;
  let lastErr = '';

  // 目标目录如果就是临时目录，说明已经是新版了
  if (path.resolve(pi.stage) === path.resolve(pi.target)) {
    ok = true;
  } else if (path.resolve(pi.target) === path.resolve(path.dirname(app.getPath('exe')))) {
    // 正跑在这个目录里，删不得也搬不得，退回逐文件覆盖
    for (let i = 0; i < 20; i++) {
      try {
        copyTree(pi.stage, pi.target);
        ok = true;
        break;
      } catch (e) {
        lastErr = e.message;
        sleepSync(400);
      }
    }
  } else {
    // 老目录整个删掉（此刻老版本已经退出，文件不再被占用）
    if (fs.existsSync(pi.target)) {
      for (let i = 0; i < 25; i++) {
        try {
          fs.rmSync(pi.target, { recursive: true, force: true });
          updateLog('已删除旧目录 ' + pi.target);
          break;
        } catch (e) {
          lastErr = e.message;
          sleepSync(400);
        }
      }
    }

    // 把临时目录改名成目标目录：同盘改名是瞬时的，不用拷 200MB
    try {
      fs.mkdirSync(path.dirname(pi.target), { recursive: true });
      fs.renameSync(pi.stage, pi.target);
      ok = true;
      updateLog('临时目录已改名为安装目录');
    } catch (e) {
      lastErr = e.message;
    }

    // 改名失败（跨盘、被占用）就退回拷贝
    if (!ok) {
      for (let i = 0; i < 20; i++) {
        try {
          copyTree(pi.stage, pi.target);
          ok = true;
          updateLog('已拷贝到 ' + pi.target);
          break;
        } catch (e) {
          lastErr = e.message;
          sleepSync(400);
        }
      }
    }
  }

  if (!ok) {
    updateLog('安装失败：' + lastErr);
    msgBox({
      type: 'warning',
      message: '暂时没能装到 ' + pi.target,
      detail: (lastErr ? '原因：' + lastErr + '\n\n' : '') +
        '新版本已经在运行（临时目录里）。关掉所有客户端窗口再打开，会自动再试一次。'
    });
    return false;
  }

  prefs.pendingInstall = null;
  savePrefs();

  // 老版本所在的文件夹整个删掉（只删真正装过客户端的目录，别误删桌面）
  if (pi.oldDir && path.resolve(pi.oldDir) !== path.resolve(pi.target) &&
      fs.existsSync(path.join(pi.oldDir, '企业信息中心.exe'))) {
    try {
      fs.rmSync(pi.oldDir, { recursive: true, force: true });
      updateLog('已删除老版本目录 ' + pi.oldDir);
    } catch (e) {
      updateLog('老目录删不掉：' + e.message);
    }
  }

  if (pi.oldPortable && fs.existsSync(pi.oldPortable)) {
    try {
      fs.unlinkSync(pi.oldPortable);
      updateLog('已删除旧便携版 ' + pi.oldPortable);
    } catch (e) {
      updateLog('旧便携版删不掉：' + e.message);
    }
  }

  cleanOldVersionDirs(pi.target);

  updateLog('安装完成，启动新版：' + targetExe);
  restartInto(targetExe);
  return true;
}

/* 安装成功后临时目录会留下，下次启动慢慢扫掉 */
function cleanStageDirs() {
  setTimeout(function () {
    const bases = [];
    try { bases.push(path.dirname(unpackTargetDir())); } catch (e) {}

    bases.forEach(function (base) {
      try {
        fs.readdirSync(base)
          .filter(function (n) { return n.indexOf('.portal-stage-') === 0; })
          .forEach(function (n) {
            try { fs.rmSync(path.join(base, n), { recursive: true, force: true }); } catch (e) {}
          });
      } catch (e) {}
    });
  }, 8000);
}

function downloadAndInstall(rel) {
  const picked = pickAsset(rel);

  if (!picked || !picked.asset) {
    updateLog('没有可用附件（assets=' + JSON.stringify((rel.assets || []).map(function (a) { return a.name; })) + '），打开发布页');
    if (!(rel.assets || []).some((a) => /\.exe$/i.test(a.name))) shell.openExternal(rel.html_url);
    return;
  }

  const asset = picked.asset;
  const kind = picked.kind;

  const proxy = normalizeProxy(prefs.updateProxy || process.env.PORTAL_UPDATE_PROXY || '');

  updateLog('开始更新：kind=' + kind + ' asset=' + asset.name + ' 大小=' + Math.round((asset.size || 0) / 1048576) + 'MB 代理=' + (proxy || '直连') + ' 地址=' + asset.browser_download_url);

  const target = path.join(app.getPath('temp'), asset.name);
  let currentReq = null;
  let cancelled = false;

  const id = dlAdd('新版本 ' + String(rel.tag_name || '') + ' · ' + asset.name, () => {
    cancelled = true;
    if (currentReq) { try { currentReq.destroy(); } catch (e) {} }
  });

  dlSet(id, 0, '连接中…');
  updateLog('下载窗口已创建，等待响应（代理=' + (proxy || '直连') + '）');

  const openStream = (url, onRes) => {
    const u = new URL(url);
    const headers = { 'User-Agent': 'corp-portal-desktop' };

    if (!proxy) {
      const req = https.get(url, { headers: headers }, onRes);

      req.on('error', (e) => {
        updateLog('直连失败（第 ' + (attempt + 1) + ' 次）：' + e.message);

        // 网络抖动、连接被掐断，重试两次再说
        if (attempt < 2) {
          attempt++;
          dlSet(id, 0, '连接中断，重试 ' + attempt + '/2…');
          setTimeout(() => dl(url, 3), 1500);
          return;
        }

        dlFail('连不上服务器：' + e.message);
      });
      req.setTimeout(20000, () => {
        try { req.destroy(new Error('连接超时（20 秒）')); } catch (e) {}
      });
      currentReq = req;

      return req;
    }

    // 走代理：先 CONNECT 一条隧道，再在这条 socket 上发 https 请求
    const pu = new URL(proxy);
    const conn = http.request({
      host: pu.hostname,
      port: pu.port || 80,
      method: 'CONNECT',
      path: u.hostname + ':443',
      headers: { Host: u.hostname + ':443' }
    });

    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        currentReq = null;
        updateLog('代理 CONNECT 返回 ' + res.statusCode);
        if (attempt < 2) {
          attempt++;
          dlSet(id, 0, '代理连接失败，重试 ' + attempt + '/2…');
          setTimeout(() => dl(url, 3), 1500);
          return;
        }

        dlFail('代理返回 ' + res.statusCode + '，检查「更新代理」填得对不对');
        return;
      }
      const req = https.request({
        host: u.hostname,
        path: u.pathname + u.search,
        headers: headers,
        agent: false,
        socket: socket,
        servername: u.hostname
      }, onRes);
      req.on('error', (e) => dlFail('下载中断：' + e.message));
      req.end();
      currentReq = req;
    });

    // CONNECT 阶段本身也会报错（代理没开、被掐断），以前这里没监听，
    // 于是直接冒成「socket hang up」还带着未捕获异常
    conn.on('error', (e) => {
      updateLog('代理隧道失败（第 ' + (attempt + 1) + ' 次）：' + e.message);

      if (attempt < 2) {
        attempt++;
        dlSet(id, 0, '代理连接中断，重试 ' + attempt + '/2…');
        setTimeout(() => dl(url, 3), 1500);
        return;
      }

      dlFail('通过代理 ' + proxy + ' 连不上 GitHub（' + e.message + '）。可以试试关掉代理直连，或换一个代理地址。');
    });

    conn.on('timeout', () => {
      try { conn.destroy(new Error('代理连接超时')); } catch (e) {}
    });

    conn.setTimeout(15000);

    conn.end();
    return conn;
  };

  const dlFail = (msg) => {
    dlFinish(id, 'err', msg);

    const hint = proxy
      ? '代理：' + proxy + '。'
      : '如果反复这样，多半是访问 GitHub 不稳，' +
        '到「设置 → 桌面客户端 → 更新下载代理」填一个可用代理（比如 http://127.0.0.1:7897）再试。';

    updateLog('下载失败：' + msg);

    msgBox({
      type: 'error',
      message: '下载失败',
      detail: msg + '\n\n' + hint + '\n也可以到发布页手动下载。'
    });
  };

  let attempt = 0;

  const dl = (url, redirects) => {
    const req = openStream(url, (res) => {
      updateLog('响应 ' + res.statusCode + ' ' + (res.headers.location || ''));

      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return dl(res.headers.location, redirects - 1);
      }

      if (res.statusCode !== 200) {
        res.resume();
        dlFinish(id, 'err', '下载失败：HTTP ' + res.statusCode);
        msgBox({ type: 'error', message: '下载失败', detail: 'HTTP ' + res.statusCode + '，请到发布页手动下载。' });
        shell.openExternal(rel.html_url);
        return;
      }

      const total = Number(res.headers['content-length']) || 0;
      let got = 0;

      res.on('data', (chunk) => {
        got += chunk.length;
        if (total > 0) {
          dlSet(id, (got / total) * 100,
            fmtSize(got) + ' / ' + fmtSize(total) + '（剩余 ' + fmtSize(total - got) + '）',
            got / total);
        } else {
          dlSet(id, 0, '已下载 ' + fmtSize(got));
        }
      });

      const file = fs.createWriteStream(target);
      res.pipe(file);

      file.on('finish', () => {
        file.close(() => {
          dlFinish(id, 'ok', '下载完成');
          updateLog('下载完成：' + target + '（' + Math.round(got / 1048576) + 'MB）');

          if (kind === 'unpacked') {
            installUnpacked(target, asset.name, id);
            return;
          }

          const runningPortable = !!portableExe();
          const gotPortable = /portable/i.test(asset.name);

          if (runningPortable && gotPortable) {
            // 不碰正在运行的 exe：新版本直接落到同一个文件夹、用真实版本号命名
            const dest = portableExe();
            const dir = path.dirname(dest);
            const next = path.join(dir, asset.name);
            let saved = target;

            try {
              if (path.resolve(target) !== path.resolve(next)) {
                fs.copyFileSync(target, next);
                saved = next;
              }
            } catch (e) {
              msgBox({
                type: 'error',
                message: '保存失败',
                detail: '写不进 ' + dir + '：' + (e.code || e.message) +
                  '\n\n新版本还在：' + target
              });
              shell.showItemInFolder(target);
              return;
            }

            const go = msgBoxSync({
              type: 'question',
              message: '切换到新版本并重启？',
              detail: '新版本已经放在同一个文件夹：\n' + path.basename(saved) +
                '\n\n点「切换」会关掉当前客户端，用新版本重新打开；旧的那个下次启动自动删掉。',
              buttons: ['切换并重启', '只下载（稍后自己开）'],
              defaultId: 0,
              cancelId: 1
            });

            if (go !== 0) { shell.showItemInFolder(saved); return; }

            prefs.replacedExe = dest;
            savePrefs();

            restartInto(saved);
            return;
          }

          if (!runningPortable && gotPortable) {
            msgBox({
              type: 'info',
              message: '便携版已下载',
              detail: '你现在用的是安装版。要用便携版的话，直接运行下载好的文件即可，不用安装。'
            });
            shell.showItemInFolder(target);
            return;
          }

          const go = msgBoxSync({
            type: 'question',
            message: '下载完成，现在安装吗？',
            detail: '安装过程会关闭客户端，装完重新打开即可。',
            buttons: ['立即安装', '稍后（文件已保存）'],
            defaultId: 0,
            cancelId: 1
          });

          if (go === 0) {
            updateLog('启动安装程序：' + target);
            spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
            quitForInstall();
          } else {
            shell.showItemInFolder(target);
          }
        });
      });

      file.on('error', () => {
        dlFinish(id, 'err', '保存失败');
        msgBox({ type: 'error', message: '保存失败', detail: target });
      });
    });

    currentReq = req;

    req.on('error', () => {
      if (cancelled) return;
      dlFinish(id, 'err', '下载失败：网络中断');
      msgBox({ type: 'error', message: '下载失败', detail: '网络中断，请到发布页手动下载。' });
    });
  };

  dl(asset.browser_download_url, 3);
}

/* 老版本把上传的图标存成 shortcut-icon.ico，换成新文件名，别和内置图混 */
function migrateIconFiles() {
  try {
    const ud = app.getPath('userData');
    const pairs = [['shortcut-icon.ico', 'app-icon.ico'], ['shortcut-icon.png', 'app-icon.png']];

    pairs.forEach(function (pair) {
      const old = path.join(ud, pair[0]);
      const now = path.join(ud, pair[1]);
      if (!fs.existsSync(old)) return;

      try {
        if (!fs.existsSync(now)) fs.renameSync(old, now);
        else fs.unlinkSync(old);

        // 有旧文件说明以前传过图，标记一下，别被默认图盖回去
        if (pair[1] === 'app-icon.ico') {
          prefs.iconCustom = true;
          savePrefs();
        }
      } catch (e) {}
    });
  } catch (e) {}
}

/* ---------------- 老数据迁移 ---------------- */
/* 程序改名后 userData 目录也跟着变（portal-desktop → 企业信息中心），
   把老的 prefs 搬过来，免得连服务端地址都丢了 */
function migrateUserData() {
  try {
    const appData = app.getPath('appData');
    const now = app.getPath('userData');
    const old = path.join(appData, 'portal-desktop');

    if (old === now || !fs.existsSync(old)) return;
    if (fs.existsSync(path.join(now, 'prefs.json'))) return;

    fs.mkdirSync(now, { recursive: true });

    ['prefs.json'].forEach(function (f) {
      const src = path.join(old, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(now, f));
    });

    logStart('userData migrated from ' + old);
  } catch (e) {}
}

migrateUserData();

/* ---------------- 生命周期 ---------------- */

if (!app.requestSingleInstanceLock()) {
  // 已经有实例在跑：通知已经发出去了，自己退干净。
  // 用 exit 而不是 quit，跳过整个生命周期，任务栏不会闪。
  setTimeout(() => app.exit(0), 50);
} else {
  app.on('second-instance', () => showMain());

  app.whenReady().then(async () => {
    logStart('ready: packaged=' + app.isPackaged + ' exec=' + process.execPath + ' desktop=' + app.getPath('desktop'));

    try { app.setAppUserModelId('cn.szwl.portal'); } catch (e) {}

    loadPrefs();

    session.defaultSession.setUserAgent(
      session.defaultSession.getUserAgent() + ' CorpPortalDesktop/' + app.getVersion()
    );

    migrateIconFiles();

    // 快捷方式图标：上传的优先，没有就用内置猫；桌面一个都没有就建一个
    try {
      const r = syncShortcutIcons(null, { create: app.isPackaged });
      logStart('shortcut sync: updated=' + r.updated + ' created=' + r.created + ' icon=' + r.icon + ' custom=' + !!prefs.iconCustom);
    } catch (e) {
      logStart('shortcut sync failed: ' + e.message);
    }

    hookDownloads();
    buildMenu();
    cleanReplacedPortable();
    cleanPortableLeftovers();

    // 目录版更新：先把新文件覆盖到安装目录，再重启过去，别留着两个版本
    if (applyPendingInstall()) return;
    cleanStageDirs();

    // 连得上就进大厅，连不上（含第一次）先填地址
    await boot();

    // 打包版启动后静默查一次更新，连不上就算了
    if (PACKAGED) setTimeout(() => checkUpdate(false), 5000);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) boot();
    });
  });

  app.on('before-quit', () => { quitting = true; });

  app.on('window-all-closed', () => {
    // 设置窗 → 大厅的切换有个瞬间可能没有窗口，等一拍再判断
    setTimeout(() => {
      if (BrowserWindow.getAllWindows().length) return;
      if (!quitting && tray && prefs.closeAction === 'tray') return;   // 收在托盘里，别退
      app.quit();
    }, 80);
  });
}
