const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

let win;
let saveQueue = Promise.resolve();

// Cloudflare Worker + D1 tabanlı veri deposu — eskiden SMB paylaşımındaki
// data.json'ın yerini alıyor. Token gömülü: bu kapalı, fabrika içi bir araç,
// ayrı bir config dosyası yönetmek yerine otomatik güncellemeyle her PC'ye
// otomatik gelmesi tercih edildi.
const CLOUD_API_URL = 'https://kenan-metal-homojen-data.kbnexusapps.workers.dev';
const CLOUD_API_TOKEN = '92f950f398d9f06a582a6e8da383537c01fb415aeb00b96b4df01dc9bf2d89fd';
const CLOUD_TIMEOUT_MS = 10000;
// Aynı anda tek PC'nin bağlı olmasını sağlayan "sahiplik" (holder)
// mekanizması — sonradan açan öncekini devre dışı bırakır. Kullanıcı girişi
// yok, bu yüzden casting-planner'daki 30sn'lik oturum kontrolünden daha sık
// (15sn) kontrol edilebiliyor.
const HOLDER_POLL_MS = 15000;
const OLD_SHARED_DATA_DIR = '\\\\192.168.1.249\\Kalite10$\\UYGULAMA DOSYALARI\\HomojenData';

let holderId = null;
let holderPollTimer = null;
let kicked = false;
let lastKnownVersion = 0;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

async function cloudRequest(pathName, { method = 'GET', body, retryOnce = false } = {}) {
  try {
    const response = await withTimeout(fetch(`${CLOUD_API_URL}${pathName}`, {
      method,
      headers: {
        'Authorization': `Bearer ${CLOUD_API_TOKEN}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }), CLOUD_TIMEOUT_MS);
    let data = null;
    try { data = await response.json(); } catch { /* boş gövde olabilir */ }
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    if (retryOnce) {
      // Geçici bir bağlantı sorunu olabilir (ör. uyanma sonrası) — bir kez daha dene.
      await new Promise(resolve => setTimeout(resolve, 2000));
      return cloudRequest(pathName, { method, body, retryOnce: false });
    }
    return { ok: false, reason: 'connection_error', message: err.message };
  }
}

async function loadCloudState() {
  const result = await cloudRequest('/api/state', { method: 'GET', retryOnce: true });
  if (!result.ok) throw new Error((result.data && result.data.error) || result.message || result.reason || 'bilinmeyen hata');
  lastKnownVersion = result.data.version || 0;
  return result.data.payload;
}

async function saveCloudState(data) {
  const result = await cloudRequest('/api/state', {
    method: 'POST',
    retryOnce: true,
    body: {
      payload: data,
      expectedVersion: lastKnownVersion,
      username: os.userInfo().username,
      hostname: os.hostname(),
    },
  });
  if (!result.ok) {
    if (result.status === 409) throw new Error('version_conflict');
    throw new Error((result.data && result.data.error) || result.message || result.reason || 'bilinmeyen hata');
  }
  lastKnownVersion = result.data.version;
}

async function claimHolder() {
  holderId = crypto.randomUUID();
  const result = await cloudRequest('/api/holder/claim', {
    method: 'POST',
    retryOnce: true,
    body: { holderId, username: os.userInfo().username, hostname: os.hostname() },
  });
  if (!result.ok) {
    dialog.showErrorBox(
      'Homojen - Bağlantı Hatası',
      `Sunucuya bağlanılamadı. İnternet bağlantınızı kontrol edin.\n${(result.data && result.data.error) || result.message || result.reason || ''}`
    );
    return false;
  }
  return true;
}

function stopHolderPoll() {
  if (holderPollTimer) clearInterval(holderPollTimer);
  holderPollTimer = null;
}

async function pollHolder() {
  if (kicked || !holderId) return;
  const result = await cloudRequest('/api/holder/check', { method: 'POST', body: { holderId } });
  if (result.ok && result.data && result.data.isHolder === false) {
    kicked = true;
    stopHolderPoll();
    const h = result.data.holder || {};
    if (win && !win.isDestroyed()) {
      win.webContents.send('instance-kicked', {
        user: h.username,
        computer: h.hostname,
        startedAt: h.startedAt,
      });
    }
    setTimeout(() => app.quit(), 3000);
  }
  // Bağlantı hatalarını sessizce yut — sadece kesin "artık sahip değilsin"
  // cevabı kick tetikler, geçici ağ kesintisi uygulamayı kapatmaz.
}

function startHolderPoll() {
  stopHolderPoll();
  holderPollTimer = setInterval(pollHolder, HOLDER_POLL_MS);
}

async function migrateOldSmbDataIfNeeded() {
  if (lastKnownVersion > 0) return; // bulutta zaten veri var
  try {
    const oldPath = path.join(OLD_SHARED_DATA_DIR, 'data.json');
    if (!fs.existsSync(oldPath)) return;
    const data = JSON.parse(fs.readFileSync(oldPath, 'utf8'));
    await saveCloudState(data);
  } catch (e) {
    console.warn('SMB verisi buluta taşınamadı (kritik değil):', e);
  }
}

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(windowStatePath(), 'utf8');
    return JSON.parse(raw);
  } catch (_e) {
    return { width: 1200, height: 800 };
  }
}

function saveWindowState() {
  if (!win) return;
  const bounds = win.getBounds();
  try {
    fs.writeFileSync(windowStatePath(), JSON.stringify({ width: bounds.width, height: bounds.height }), 'utf8');
  } catch (_e) {}
}

function createUpdateProgressWindow(version) {
  const win = new BrowserWindow({
    width: 420, height: 220,
    resizable: false, minimizable: false, maximizable: false,
    closable: false, frame: false, show: false,
    title: 'Homojen Güncelleniyor',
    icon: path.join(__dirname, 'app-icon.ico'),
    backgroundColor: '#0f172a',
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  const safeVersion = String(version).replace(/[<>&"']/g, '');
  const html = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;height:220px;display:flex;flex-direction:column;overflow:hidden}
.header{background:linear-gradient(135deg,#0f766e,#0d9488);padding:20px 24px 18px;flex-shrink:0;-webkit-app-region:drag}
.badge{font-size:10px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:#99f6e4;margin-bottom:6px}
.title{font-size:18px;font-weight:800;color:#fff;line-height:1.2}
.version{font-size:12px;color:#ccfbf1;margin-top:4px;font-weight:500}
.footer{padding:20px 24px;flex:1;display:flex;flex-direction:column;justify-content:center}
.status{font-size:12px;color:#64748b;margin-bottom:10px}
.track{height:6px;background:#1e293b;border-radius:99px;overflow:hidden}
.bar{height:100%;width:2%;background:linear-gradient(90deg,#0f766e,#14b8a6);border-radius:99px;transition:width .3s ease}
.foot{display:flex;justify-content:space-between;color:#475569;font-size:11px;margin-top:7px}
</style></head><body>
<div class="header">
  <div class="badge">Kenan Metal Homojen</div>
  <div class="title">Güncelleme indiriliyor…</div>
  <div class="version">v${safeVersion} yükleniyor — lütfen bekleyin</div>
</div>
<div class="footer">
  <div class="status" id="status">İndirme devam ediyor, uygulama birazdan yeniden başlayacak…</div>
  <div class="track"><div class="bar" id="bar"></div></div>
  <div class="foot"><span>Güvenli güncelleme</span><b id="percent">0%</b></div>
</div>
</body></html>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  win.once('ready-to-show', () => win.show());
  return win;
}

async function checkForStartupUpdate() {
  if (!app.isPackaged) return false;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  let progressWindow = null;

  try {
    const checkResult = await Promise.race([
      autoUpdater.checkForUpdates(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('update_check_timeout')), 6000)),
    ]);
    if (!checkResult || !checkResult.isUpdateAvailable) return false;

    const info = checkResult.updateInfo;
    progressWindow = createUpdateProgressWindow(info.version);
    const onProgress = progress => {
      const percent = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
      if (!progressWindow.isDestroyed()) {
        progressWindow.webContents.executeJavaScript(
          `document.getElementById("bar").style.width="${percent}%";` +
          `document.getElementById("percent").textContent="${percent}%";` +
          `document.getElementById("status").textContent="İndiriliyor… ${percent}%";`
        ).catch(() => {});
      }
    };
    autoUpdater.on('download-progress', onProgress);
    try {
      await autoUpdater.downloadUpdate();
    } finally {
      autoUpdater.removeListener('download-progress', onProgress);
    }
    if (!progressWindow.isDestroyed()) {
      await progressWindow.webContents.executeJavaScript(
        `document.getElementById("bar").style.width="100%";` +
        `document.getElementById("percent").textContent="100%";` +
        `document.getElementById("status").textContent="Kurulum yapılıyor…";`
      ).catch(() => {});
    }
    autoUpdater.quitAndInstall(true, true);
    return true;
  } catch (error) {
    if (progressWindow && !progressWindow.isDestroyed()) progressWindow.destroy();
    console.warn('Açılış güncelleme kontrolü başarısız:', error && error.message);
    return false;
  }
}

function createWindow() {
  const { width, height } = loadWindowState();

  win = new BrowserWindow({
    width,
    height,
    minWidth: 800,
    minHeight: 600,
    icon: path.join(__dirname, 'app-icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false
  });

  win.loadFile('index.html');

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('close', () => {
    saveWindowState();
  });
}

ipcMain.on('restore-focus', () => {
  if (win && !win.isDestroyed()) {
    win.focus();
    win.webContents.focus();
  }
});

ipcMain.handle('save-pdf', async (_event, name) => {
  const date = new Date().toLocaleDateString('tr-TR');
  const baseName = typeof name === 'string' && name.trim() ? name.trim().replace(/[\\/:*?"<>|]/g, '-') : 'Homojen Raporu';
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: `${baseName} ${date}.pdf`,
    filters: [{ name: 'PDF Dosyası', extensions: ['pdf'] }]
  });
  if (!filePath) return { success: false };
  try {
    const data = await win.webContents.printToPDF({ printBackground: true, landscape: true });
    fs.writeFileSync(filePath, data);
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
});

ipcMain.handle('data-load', async () => {
  try {
    const data = await loadCloudState();
    return { success: true, data };
  } catch (e) {
    return {
      success: false,
      error: `Sunucudan veri alınamadı:\n${String(e.message || e)}`
    };
  }
});

ipcMain.handle('data-save', async (_event, data) => {
  saveQueue = saveQueue.then(async () => {
    await saveCloudState(data);
    return { success: true };
  }).catch(e => {
    const message = e && e.message === 'version_conflict'
      ? 'Veri başka bir yerden güncellendi. Lütfen sayfayı yeniden yükleyin.'
      : `Sunucuya kaydedilemedi:\n${String(e.message || e)}`;
    return { success: false, error: message };
  });
  return saveQueue;
});

ipcMain.handle('data-backup', async (_event, data) => {
  try {
    await saveCloudState(data);
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e.message || e) };
  }
});

ipcMain.handle('data-restore', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Yedekten Geri Yükle',
      filters: [{ name: 'JSON Dosyası', extensions: ['json'] }],
      properties: ['openFile']
    });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    const data = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
    await saveCloudState(data);
    return { success: true, data };
  } catch (e) {
    return { success: false, error: String(e.message || e) };
  }
});

ipcMain.handle('data-export', async (_event, data) => {
  try {
    const date = new Date().toLocaleDateString('tr-TR').replace(/\./g, '-');
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Verileri Dışa Aktar',
      defaultPath: `Homojen Verileri ${date}.json`,
      filters: [{ name: 'JSON Dosyası', extensions: ['json'] }]
    });
    if (canceled || !filePath) return { success: false, canceled: true };
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return { success: true, filePath };
  } catch (e) {
    return { success: false, error: String(e) };
  }
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  if (await checkForStartupUpdate()) return;
  if (!await claimHolder()) {
    app.quit();
    return;
  }
  await migrateOldSmbDataIfNeeded();

  createWindow();
  startHolderPoll();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('before-quit', () => {
  stopHolderPoll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
