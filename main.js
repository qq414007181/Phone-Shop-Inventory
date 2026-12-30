const { app, BrowserWindow, shell, Menu, ipcMain, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { autoUpdater } = require('electron-updater');

let win, available = false, downloaded = false, startupWarning = null;
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

const userData = () => app.getPath('userData');
const backupDir = () => path.join(userData(), 'Backups');
const historyFile = () => path.join(userData(), 'update-history.json');
const pendingFile = () => path.join(userData(), 'pending-update.json');

const send = (state, extra = {}) => {
  if (win && !win.isDestroyed()) win.webContents.send('update-status', { state, ...extra });
};

async function appendUpdateLog(event, message, extra = {}) {
  try {
    let rows = [];
    try { rows = JSON.parse(await fs.readFile(historyFile(), 'utf8')); } catch (_) {}
    rows.unshift({ time: new Date().toISOString(), version: app.getVersion(), event, message, ...extra });
    await fs.mkdir(userData(), { recursive: true });
    await fs.writeFile(historyFile(), JSON.stringify(rows.slice(0, 100), null, 2), 'utf8');
  } catch (e) {
    console.error('写入更新日志失败：', e);
  }
}

async function createLocalBackup(reason = 'manual') {
  if (!win || win.isDestroyed()) throw new Error('应用窗口尚未准备好，无法读取业务数据');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，为保护账号和客户资料，本次备份已取消');
  const data = await win.webContents.executeJavaScript(`(() => {
    const items = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      items[key] = localStorage.getItem(key);
    }
    return items;
  })()`, true);
  const snapshot = {
    format: 'zhilian-phone-shop-backup',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    reason,
    localStorage: data
  };
  const encrypted = safeStorage.encryptString(JSON.stringify(snapshot)).toString('base64');
  await fs.mkdir(backupDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(backupDir(), `phone-shop-${stamp}.psbackup`);
  await fs.writeFile(file, JSON.stringify({
    format: 'zhilian-encrypted-backup',
    encryption: 'Windows user-bound safeStorage',
    createdAt: snapshot.createdAt,
    appVersion: snapshot.appVersion,
    encryptedPayload: encrypted
  }, null, 2), { mode: 0o600 });
  await appendUpdateLog('backup', reason === 'pre-update' ? '升级前数据备份成功' : '手动数据备份成功', { backupFile: path.basename(file) });
  return { ok: true, file, createdAt: snapshot.createdAt };
}

async function inspectPendingUpdate() {
  try {
    const pending = JSON.parse(await fs.readFile(pendingFile(), 'utf8'));
    if (pending.toVersion === app.getVersion()) {
      await appendUpdateLog('success', '新版本启动成功', { fromVersion: pending.fromVersion, toVersion: pending.toVersion });
    } else {
      await appendUpdateLog('failed', '升级后未检测到目标版本，可能安装失败；原有版本数据仍保留', {
        fromVersion: pending.fromVersion, toVersion: pending.toVersion, backupFile: pending.backupFile
      });
      startupWarning = { message: '上次升级未能确认成功。原有数据备份已保留，请检查更新记录或打开备份文件夹。' };
    }
    await fs.unlink(pendingFile()).catch(() => {});
  } catch (_) {}
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1100, minHeight: 720, show: false,
    autoHideMenuBar: true, backgroundColor: '#f8fafc',
    title: '智联手机店进销存管理系统',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
    if (startupWarning) send('update-failed', startupWarning);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url.startsWith('file://')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => win = null);
}

async function check() {
  if (!app.isPackaged) {
    send('dev', { message: '开发运行模式不检查在线更新' });
    return;
  }
  try {
    send('checking', { message: '正在检查更新…' });
    await autoUpdater.checkForUpdates();
  } catch (e) {
    await appendUpdateLog('error', '检查更新失败：' + e.message);
    send('error', { message: '检查更新失败：' + e.message });
  }
}

autoUpdater.on('checking-for-update', () => send('checking', { message: '正在检查更新…' }));
autoUpdater.on('update-available', async info => {
  available = true;
  await appendUpdateLog('available', '发现新版本 ' + info.version, { targetVersion: info.version });
  send('available', { version: info.version, message: '发现新版本 ' + info.version });
});
autoUpdater.on('update-not-available', async info => {
  await appendUpdateLog('current', '当前已是最新版本');
  send('none', { version: info.version, message: '当前已是最新版本' });
});
autoUpdater.on('download-progress', progress => {
  send('downloading', { percent: Math.round(progress.percent), message: '正在下载更新 ' + Math.round(progress.percent) + '%' });
});
autoUpdater.on('update-downloaded', async info => {
  downloaded = true;
  await appendUpdateLog('downloaded', '更新包下载完成，等待安装', { targetVersion: info.version });
  send('downloaded', { version: info.version, message: '更新已下载，安装前将自动备份数据' });
});
autoUpdater.on('error', async error => {
  await appendUpdateLog('error', '更新过程出错：' + error.message);
  send('error', { message: '更新出错：' + error.message });
});

ipcMain.handle('app:check', check);
ipcMain.handle('app:download', async () => {
  if (!available) return { ok: false, message: '当前没有可下载的更新' };
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (e) {
    await appendUpdateLog('error', '下载更新失败：' + e.message);
    return { ok: false, message: e.message };
  }
});
ipcMain.handle('app:install', async () => {
  if (!downloaded) return { ok: false, message: '更新包尚未下载完成' };
  try {
    const backup = await createLocalBackup('pre-update');
    const pending = {
      fromVersion: app.getVersion(),
      toVersion: autoUpdater.updateInfo.version,
      backupFile: path.basename(backup.file),
      startedAt: new Date().toISOString()
    };
    await fs.writeFile(pendingFile(), JSON.stringify(pending, null, 2), 'utf8');
    await appendUpdateLog('installing', '升级前备份完成，准备安装新版本', pending);
    autoUpdater.quitAndInstall(false, true);
    return { ok: true, backupFile: backup.file };
  } catch (e) {
    await appendUpdateLog('error', '升级前备份失败，已阻止安装：' + e.message);
    send('error', { message: '升级前备份失败，已取消安装：' + e.message });
    return { ok: false, message: e.message };
  }
});
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:backup', async () => {
  try { return await createLocalBackup('manual'); }
  catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('app:history', async () => {
  try { return JSON.parse(await fs.readFile(historyFile(), 'utf8')).slice(0, 12); }
  catch (_) { return []; }
});
ipcMain.handle('app:open-backups', async () => {
  await fs.mkdir(backupDir(), { recursive: true });
  return shell.openPath(backupDir());
});

app.whenReady().then(async () => {
  app.setAppUserModelId('com.zhilianshop.inventory');
  Menu.setApplicationMenu(null);
  await inspectPendingUpdate();
  createWindow();
  setTimeout(check, 2500);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
