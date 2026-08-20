/**
 * dsh-desktop —— DeepSeek Harness 桌面版（Electron 封装壳）
 *
 * 原理：DSH 的 web 版本质是本地 Node 服务（dsh web，默认 127.0.0.1:3080）
 * 加上浏览器渲染的 UI。本应用只做三件事：
 *   1. 若 3080 已有 DSH 服务在运行 → 直接复用；
 *   2. 否则以子进程方式拉起 `dsh web`，等待端口就绪；
 *   3. 打开原生窗口加载 UI；窗口关闭时清理子进程并退出。
 *
 * 用法：
 *   npm start          # 打开桌面窗口
 *   npm run smoke      # 只验证后端能启动（不开窗口），用于自动化检查
 *   $env:DSH_PORT=9000; npm start   # 自定义端口
 */
'use strict';

const { app, BrowserWindow, shell } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 3080;
const BOOT_TIMEOUT_MS = 90_000; // dsh web 首次运行需自动初始化 profile，给足时间
const SMOKE = process.argv.includes('--smoke');

/** @type {import('node:child_process').ChildProcess | null} */
let dshProc = null;
/** @type {BrowserWindow | null} */
let mainWindow = null;
let quitting = false;

// ---------------------------------------------------------------------------
// 定位 dsh 入口。
// 开发模式：从项目 node_modules 解析（真实文件系统）。
// 打包模式：Node 的 ESM loader 无法从 app.asar 内解析模块，因此 node_modules
// 通过 electron-builder 的 extraResources 放在 resources/node_modules
// （真实文件系统），dsh 从这里启动。
// ---------------------------------------------------------------------------
let dshBin = null;
try {
  if (app.isPackaged) {
    dshBin = path.join(process.resourcesPath, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  } else {
    dshBin = require.resolve('@deepseek-ai/dsh/lib/bin.js');
  }
} catch {
  // 稍后在启动时报出更友好的错误
}

// ---------------------------------------------------------------------------
// 端口探测 / 等待（HTTP 级验证，避免"绑定即崩"的假阳性）
// ---------------------------------------------------------------------------
function probeHttp(port, host, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', timeout: timeoutMs }, (res) => {
      res.resume(); // 丢弃响应体
      resolve(res.statusCode !== undefined);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(port, host, timeoutMs = BOOT_TIMEOUT_MS) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await probeHttp(port, host)) return true;
    await sleep(400);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 拉起 dsh web 子进程
// ---------------------------------------------------------------------------
function startDsh(port) {
  if (!dshBin) {
    console.error('[dsh-desktop] 找不到 @deepseek-ai/dsh，请先运行: npm install');
    return null;
  }
  // ELECTRON_RUN_AS_NODE=1 让 electron.exe 以纯 Node 模式运行 dsh 的 bin.js，
  // 从而不依赖系统是否安装了 node / dsh 是否在 PATH 中。
  // --expose-internals 是 cordis-plugin-hmr 的硬性要求（loader.internal），
  // 缺失会让 dsh web 启动即崩。
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const child = spawn(
    process.execPath,
    ['--expose-internals', dshBin, '--profile', 'web', '--host', HOST, '--port', String(port)],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );
  child.stdout.on('data', (d) => process.stdout.write(`[dsh] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[dsh] ${d}`));
  child.on('exit', (code, signal) => {
    if (quitting) return; // 正常退出流程，不视为异常
    console.error(`[dsh-desktop] dsh 子进程退出 code=${code} signal=${signal}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dsh-crashed');
    }
  });
  return child;
}

// 结束 dsh 进程树（Windows 上 taskkill /T 更可靠；非 Windows 直接 kill）
function killDsh() {
  if (!dshProc || dshProc.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(dshProc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      dshProc.kill('SIGTERM');
    }
  } catch { /* ignore */ }
  dshProc = null;
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: 'DeepSeek Harness',
    autoHideMenuBar: true,
    backgroundColor: '#0f1115',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadURL(`http://${HOST}:${port}`);

  // 外部链接一律交给系统浏览器，不在应用窗口内打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    const allowed = url.startsWith(`http://${HOST}:${port}`);
    if (!allowed) {
      e.preventDefault();
      if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
app.whenReady().then(async () => {
  const port = Number(process.env.DSH_PORT || DEFAULT_PORT);

  // 1) 后端就绪（复用已有实例 或 自行拉起）
  let reused = true;
  if (await probeHttp(port, HOST)) {
    console.log(`[dsh-desktop] 检测到 DSH 服务已在 http://${HOST}:${port}，直接复用`);
  } else {
    reused = false;
    console.log(`[dsh-desktop] 启动 dsh web 后端 @ ${HOST}:${port} ...`);
    dshProc = startDsh(port);
    if (!dshProc) { app.exit(1); return; }
    if (!(await waitForServer(port, HOST))) {
      console.error(`[dsh-desktop] ${BOOT_TIMEOUT_MS / 1000}s 内 DSH 服务未就绪，请查看上方 [dsh] 日志`);
      killDsh();
      app.exit(1);
      return;
    }
    console.log('[dsh-desktop] DSH 后端就绪');
  }

  // 2) smoke 模式：验证到此后端已可用即退出，不开窗口
  if (SMOKE) {
    console.log(`[smoke] OK — DSH 后端 ${reused ? '复用已有实例' : '由本应用启动'}，地址 http://${HOST}:${port}`);
    killDsh();
    app.exit(0);
    return;
  }

  // 3) 打开桌面窗口
  createWindow(port);
});

app.on('window-all-closed', () => {
  quitting = true;
  killDsh();
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  killDsh();
});

process.on('exit', () => { quitting = true; });
