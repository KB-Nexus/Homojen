const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

let win;
let saveQueue = Promise.resolve();
let lockAcquired = false;

const SHARED_DATA_DIR = '\\\\192.168.1.249\\Kalite10$\\HomojenData';
const LOCK_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

function dataPath() {
  return path.join(SHARED_DATA_DIR, 'data.json');
}

function backupsDir() {
  return path.join(SHARED_DATA_DIR, 'backups');
}

function lockPath() {
  return path.join(SHARED_DATA_DIR, 'homojen.lock');
}

function ensureNetworkDataDir() {
  fs.mkdirSync(SHARED_DATA_DIR, { recursive: true });
  fs.mkdirSync(backupsDir(), { recursive: true });
}

function todayStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${todayStamp()}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function pruneBackups() {
  const dir = backupsDir();
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .map(name => ({ name, full: path.join(dir, name), time: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  files.slice(30).forEach(file => {
    try { fs.unlinkSync(file.full); } catch (_e) {}
  });
}

function createBackup(data, label = 'auto') {
  ensureNetworkDataDir();
  const filePath = path.join(backupsDir(), `${timestamp()}_${label}.json`);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  pruneBackups();
  return filePath;
}

function writeData(data) {
  ensureNetworkDataDir();
  const target = dataPath();
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, target);
  createBackup(data, 'auto');
}

function readDataFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function lockOwnerText(info) {
  if (!info || typeof info !== 'object') return 'Kullanıcı bilgisi okunamadı.';
  const lines = [];
  if (info.user) lines.push(`Kullanıcı: ${info.user}`);
  if (info.computer) lines.push(`Bilgisayar: ${info.computer}`);
  if (info.startedAt) lines.push(`Açılış zamanı: ${new Date(info.startedAt).toLocaleString('tr-TR')}`);
  return lines.length ? lines.join('\n') : 'Kullanıcı bilgisi okunamadı.';
}

async function acquireLock() {
  ensureNetworkDataDir();
  const file = lockPath();

  if (fs.existsSync(file)) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_e) {}
    const startedMs = info && info.startedAt ? new Date(info.startedAt).getTime() : fs.statSync(file).mtimeMs;
    const isStale = Number.isFinite(startedMs) && Date.now() - startedMs > LOCK_MAX_AGE_MS;

    if (!isStale) {
      dialog.showErrorBox(
        'Homojen kullanımda',
        `Uygulama şu anda başka bir kullanıcı tarafından açık.\n\n${lockOwnerText(info)}`
      );
      return false;
    }

    const result = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Kilidi Temizle ve Aç', 'İptal'],
      defaultId: 1,
      cancelId: 1,
      title: 'Eski kilit dosyası bulundu',
      message: 'Homojen kilit dosyası 12 saatten eski.',
      detail: `Bu kilit bozuk/kalmış olabilir.\n\n${lockOwnerText(info)}\n\nUygulamanın başka bilgisayarda açık olmadığından eminseniz kilidi temizleyebilirsiniz.`
    });
    if (result.response !== 0) return false;

    try { fs.unlinkSync(file); } catch (e) {
      dialog.showErrorBox('Kilit temizlenemedi', String(e));
      return false;
    }
  }

  const info = {
    user: os.userInfo().username,
    computer: os.hostname(),
    startedAt: new Date().toISOString()
  };

  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeFileSync(fd, JSON.stringify(info, null, 2), 'utf8');
    fs.closeSync(fd);
    lockAcquired = true;
    return true;
  } catch (e) {
    dialog.showErrorBox(
      'Homojen kullanımda',
      `Kilit dosyası oluşturulamadı veya uygulama başka bir yerde açıldı.\n\n${String(e)}`
    );
    return false;
  }
}

function releaseLock() {
  if (!lockAcquired) return;
  try { fs.unlinkSync(lockPath()); } catch (_e) {}
  lockAcquired = false;
}

function migrateOldUserDataIfNeeded() {
  const target = dataPath();
  const oldPath = path.join(app.getPath('userData'), 'data.json');
  if (!fs.existsSync(target) && fs.existsSync(oldPath)) {
    const data = readDataFile(oldPath);
    writeData(data);
    createBackup(data, 'migrated');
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

ipcMain.handle('save-pdf', async () => {
  const date = new Date().toLocaleDateString('tr-TR');
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: `Homojen Raporu ${date}.pdf`,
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
    ensureNetworkDataDir();
    const file = dataPath();
    if (!fs.existsSync(file)) return { success: true, data: null };
    return { success: true, data: readDataFile(file) };
  } catch (e) {
    return {
      success: false,
      error: `Ağ veri klasörüne erişilemiyor: ${SHARED_DATA_DIR}\n${String(e)}`
    };
  }
});

ipcMain.handle('data-save', async (_event, data) => {
  saveQueue = saveQueue.then(() => {
    writeData(data);
    return { success: true };
  }).catch(e => {
    return {
      success: false,
      error: `Veriler ağ veri dosyasına kaydedilemedi: ${dataPath()}\n${String(e)}`
    };
  });
  return saveQueue;
});

ipcMain.handle('data-backup', async (_event, data) => {
  try {
    const filePath = createBackup(data, 'manual');
    return { success: true, filePath };
  } catch (e) {
    return { success: false, error: String(e) };
  }
});

ipcMain.handle('data-restore', async () => {
  try {
    ensureNetworkDataDir();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Yedekten Geri Yükle',
      defaultPath: backupsDir(),
      filters: [{ name: 'JSON Dosyası', extensions: ['json'] }],
      properties: ['openFile']
    });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    const data = readDataFile(filePaths[0]);
    writeData(data);
    createBackup(data, 'restore');
    return { success: true, data };
  } catch (e) {
    return { success: false, error: String(e) };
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
  try {
    ensureNetworkDataDir();
    if (!await acquireLock()) {
      app.quit();
      return;
    }
    migrateOldUserDataIfNeeded();
  } catch (e) {
    dialog.showErrorBox(
      'Ağ veri klasörüne erişilemiyor',
      `Uygulama veri dosyasına bağlanamadı:\n${dataPath()}\n\nAğ bağlantısını ve paylaşım izinlerini kontrol edin.\n\n${String(e)}`
    );
    app.quit();
    return;
  }

  createWindow();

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
  releaseLock();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
