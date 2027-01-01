const { app, BrowserWindow, shell, Menu, ipcMain, safeStorage, dialog } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');
const https = require('https');
const { autoUpdater } = require('electron-updater');

let win, available = false, downloaded = false, targetVersion = null, installing = false, startupWarning = null;
let lastDataHash = null, lastChangeAt = 0, lastAutoBackupAt = 0;
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

const userData = () => app.getPath('userData');
const backupDir = () => path.join(userData(), 'Backups');
const historyFile = () => path.join(userData(), 'update-history.json');
const pendingFile = () => path.join(userData(), 'pending-update.json');
const cloudConfigFile = () => path.join(userData(), 'cloud-backup.json');
const rememberedLoginFile = () => path.join(userData(), 'remembered-login.json');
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
  } catch (e) { console.error('写入更新日志失败：', e); }
}

async function readCloudConfig() {
  try { return JSON.parse(await fs.readFile(cloudConfigFile(), 'utf8')); } catch (_) { return null; }
}
async function writeCloudConfig(config) {
  await fs.mkdir(userData(), { recursive: true });
  await fs.writeFile(cloudConfigFile(), JSON.stringify(config, null, 2), 'utf8');
}
function encryptPortableBackup(snapshot, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot), 'utf8'), cipher.final()]);
  return {
    format: 'zhilian-onedrive-backup',
    schemaVersion: 1,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    createdAt: snapshot.createdAt,
    appVersion: snapshot.appVersion,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    encryptedPayload: ciphertext.toString('base64')
  };
}
function decryptPortableBackup(envelope, password) {
  if (!envelope || envelope.format !== 'zhilian-onedrive-backup' || envelope.cipher !== 'aes-256-gcm') {
    throw new Error('文件格式不正确，或不是本系统的 OneDrive 加密备份');
  }
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const key = crypto.scryptSync(password, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(envelope.encryptedPayload, 'base64')),
    decipher.final()
  ]).toString('utf8');
  const snapshot = JSON.parse(plain);
  if (snapshot.format !== 'zhilian-phone-shop-backup' || !snapshot.localStorage) {
    throw new Error('备份内容校验失败');
  }
  return snapshot;
}
async function getLocalStorageSnapshot(reason) {
  if (!win || win.isDestroyed()) throw new Error('应用窗口尚未准备好，无法读取业务数据');
  const data = await win.webContents.executeJavaScript(`(() => {
    const items = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      items[key] = localStorage.getItem(key);
    }
    return items;
  })()`, true);
  return {
    format: 'zhilian-phone-shop-backup',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    reason,
    localStorage: data
  };
}
async function createLocalBackup(reason = 'manual') {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，已取消备份');
  const snapshot = await getLocalStorageSnapshot(reason);
  const encrypted = safeStorage.encryptString(JSON.stringify(snapshot)).toString('base64');
  await fs.mkdir(backupDir(), { recursive: true });
  const stamp = snapshot.createdAt.replace(/[:.]/g, '-');
  const file = path.join(backupDir(), `phone-shop-${stamp}.psbackup`);
  await fs.writeFile(file, JSON.stringify({
    format: 'zhilian-encrypted-backup',
    encryption: 'Windows user-bound safeStorage',
    createdAt: snapshot.createdAt,
    appVersion: snapshot.appVersion,
    encryptedPayload: encrypted
  }, null, 2), { mode: 0o600 });
  await appendUpdateLog('backup', reason === 'pre-update' ? '升级前数据备份成功' : '本地加密备份成功', { backupFile: path.basename(file) });
  return { ok: true, file, createdAt: snapshot.createdAt };
}
async function createCloudBackup(reason = 'manual') {
  const config = await readCloudConfig();
  if (!config || !config.folder || !config.encryptedPassword) throw new Error('尚未配置 OneDrive 备份，请先点击“设置 OneDrive”');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 安全加密服务不可用，无法安全读取备份密码');
  const password = safeStorage.decryptString(Buffer.from(config.encryptedPassword, 'base64'));
  const snapshot = await getLocalStorageSnapshot(reason);
  const envelope = encryptPortableBackup(snapshot, password);
  await fs.mkdir(config.folder, { recursive: true });
  const stamp = snapshot.createdAt.replace(/[:.]/g, '-');
  const file = path.join(config.folder, `智联进销存备份-${stamp}.psbackup`);
  const temp = file + '.tmp';
  await fs.writeFile(temp, JSON.stringify(envelope, null, 2), { mode: 0o600 });
  await fs.rename(temp, file);
  const names = (await fs.readdir(config.folder))
    .filter(name => /^智联进销存备份-.*\.psbackup$/i.test(name)).sort().reverse();
  for (const old of names.slice(30)) await fs.unlink(path.join(config.folder, old)).catch(() => {});
  config.lastBackupAt = snapshot.createdAt;
  config.lastBackupReason = reason;
  await writeCloudConfig(config);
  await appendUpdateLog('cloud-backup', 'OneDrive 加密备份成功', { backupFile: path.basename(file), reason });
  lastAutoBackupAt = Date.now();
  send('cloud-backup', { message: 'OneDrive 加密备份成功', file: path.basename(file) });
  return { ok: true, file, createdAt: snapshot.createdAt };
}
async function configureCloudBackup(folder, password) {
  if (!folder || !password || password.length < 8) throw new Error('请选择 OneDrive 备份文件夹，并设置至少 8 位的独立备份密码');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('当前 Windows 环境不支持安全保存备份密码，不能启用自动云备份');
  await fs.access(folder);
  const config = {
    folder,
    encryptedPassword: safeStorage.encryptString(password).toString('base64'),
    configuredAt: new Date().toISOString(),
    lastBackupAt: null
  };
  await writeCloudConfig(config);
  return { ok: true, folder };
}
async function restoreCloudBackup(file, password) {
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const snapshot = decryptPortableBackup(raw, password);
  if (!win || win.isDestroyed()) throw new Error('应用窗口尚未准备好，无法恢复数据');
  const payload = JSON.stringify(snapshot.localStorage);
  await win.webContents.executeJavaScript(`(() => {
    const values = JSON.parse(${JSON.stringify(payload)});
    localStorage.clear();
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, String(value));
    return true;
  })()`, true);
  await appendUpdateLog('restore', '已从 OneDrive 备份恢复数据', { backupFile: path.basename(file), backupCreatedAt: snapshot.createdAt });
  win.webContents.reload();
  return { ok: true, createdAt: snapshot.createdAt, appVersion: snapshot.appVersion };
}
async function inspectPendingUpdate() {
  try {
    const pending = JSON.parse(await fs.readFile(pendingFile(), 'utf8'));
    if (pending.toVersion === app.getVersion()) {
      await appendUpdateLog('success', '新版本启动成功', { fromVersion: pending.fromVersion, toVersion: pending.toVersion });
    } else {
      await appendUpdateLog('failed', '升级后未检测到目标版本，备份已保留；请检查安装状态', {
        fromVersion: pending.fromVersion, toVersion: pending.toVersion, backupFile: pending.backupFile
      });
      startupWarning = { message: '上次升级未能确认成功。原有数据备份已保留，请检查更新记录。' };
    }
    await fs.unlink(pendingFile()).catch(() => {});
  } catch (_) {}
}
function createWindow() {
  win = new BrowserWindow({
    width: 480, height: 720, minWidth: 420, minHeight: 560, show: false, center: true, maximizable: false, resizable: false,
    autoHideMenuBar: true, backgroundColor: '#f8fafc',
    title: '智联手机店进销存管理系统',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  if (win.setMaximizable) win.setMaximizable(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    if (win.center) win.center(); win.show();
    // 登录前不自动检测备份与更新，登录后由 auth:state 启动。
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url.startsWith('file://')) return { action: 'allow' };
    shell.openExternal(url); return { action: 'deny' };
  });
  win.on('closed', () => win = null);
}
async function pollCloudBackup() {
  const config = await readCloudConfig();
  if (!config || !win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) return;
  try {
    const data = await win.webContents.executeJavaScript(`(() => {
      const items = {};
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); items[k] = localStorage.getItem(k); }
      return items;
    })()`, true);
    const hash = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
    if (lastDataHash === null) lastDataHash = hash;
    else if (hash !== lastDataHash) { lastDataHash = hash; lastChangeAt = Date.now(); }
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    const lastDay = config.lastBackupAt ? new Date(config.lastBackupAt).toISOString().slice(0, 10) : '';
    if (lastChangeAt && now - lastChangeAt > 90000 && now - lastAutoBackupAt > 5 * 60 * 1000) {
      await createCloudBackup('data-change'); lastChangeAt = 0;
    } else if (lastDay !== today && now - lastAutoBackupAt > 5 * 60 * 1000) {
      await createCloudBackup('daily');
    }
  } catch (e) {
    console.error('OneDrive 自动备份检查失败：', e.message);
    send('cloud-error', { message: 'OneDrive 自动备份暂不可用：' + e.message });
  }
}
function startCloudBackupMonitor() {
  if (globalThis.cloudBackupTimer) clearInterval(globalThis.cloudBackupTimer);
  globalThis.cloudBackupTimer = setInterval(pollCloudBackup, 30000);
  setTimeout(pollCloudBackup, 5000);
}

/* ==================== 国内网络自动更新（多线路自动切换） ====================
   GitHub Releases 在国内无代理时经常连不上。更新先通过国内可达的 GitHub
   镜像线路发现最新版本，再用 electron-updater 的 generic feed 从镜像
   下载；任一线路失败自动切换下一条，最后才直连 GitHub。安装包仍由
   electron-updater 按 latest.yml 中的 sha512 校验，校验不过不会安装。 */
const UPDATE_REPO = 'qq414007181/Phone-Shop-Inventory';
const UPDATE_MIRRORS = [
  { name: '国内镜像线路1', prefix: 'https://gh-proxy.com/' },
  { name: '国内镜像线路2', prefix: 'https://ghproxy.net/' }
];
let updateFeedSources = [];
let updateSourceIndex = 0;
let suppressUpdateError = false;
let checkingUpdate = false;
let downloadingUpdate = false;

function fetchUpdateText(url, timeoutMs = 12000, redirects = 0) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': 'ZhilianPhoneShopInventory-Updater' } }, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        if (redirects >= 5) return reject(new Error('更新线路重定向次数过多'));
        return resolve(fetchUpdateText(new URL(response.headers.location, url).toString(), timeoutMs, redirects + 1));
      }
      if (status < 200 || status >= 300) {
        response.resume();
        return reject(new Error('HTTP ' + status));
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) { request.destroy(new Error('更新信息过大')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      response.on('error', reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('连接超时')));
    request.on('error', reject);
  });
}

function compareUpdateVersions(a, b) {
  const left = String(a).split('.').map(value => parseInt(value, 10) || 0);
  const right = String(b).split('.').map(value => parseInt(value, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) > (right[i] || 0) ? 1 : -1;
  }
  return 0;
}

async function discoverLatestUpdateVersion() {
  const candidates = [
    ...UPDATE_MIRRORS.map(mirror => ({
      name: mirror.name,
      url: mirror.prefix + 'https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest',
      parse: text => (JSON.parse(text).tag_name || '').replace(/^v/i, '')
    })),
    {
      name: '国内镜像线路2',
      url: UPDATE_MIRRORS[1].prefix + 'https://github.com/' + UPDATE_REPO + '/releases/latest/download/latest.yml',
      parse: text => (text.match(/^version:\s*([0-9][^\s]*)/m) || [])[1] || ''
    },
    {
      name: 'GitHub直连',
      url: 'https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest',
      parse: text => (JSON.parse(text).tag_name || '').replace(/^v/i, '')
    }
  ];
  const attempts = candidates.map(async candidate => {
    const version = candidate.parse(await fetchUpdateText(candidate.url));
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(candidate.name + '返回的版本号无效');
    return { version, sourceName: candidate.name };
  });
  try {
    return await Promise.any(attempts);
  } catch (error) {
    const messages = error && Array.isArray(error.errors) ? error.errors.map(item => item.message).join('；') : (error && error.message) || '未知错误';
    throw new Error('所有更新线路均无法连接（' + messages + '）。请确认电脑已联网后重试，无需开启VPN代理。');
  }
}

function buildUpdateFeedSources(version) {
  const releasePath = 'https://github.com/' + UPDATE_REPO + '/releases/download/v' + version + '/';
  return [
    ...UPDATE_MIRRORS.map(mirror => ({ name: mirror.name, url: mirror.prefix + releasePath })),
    { name: 'GitHub直连', url: releasePath }
  ];
}

async function checkUpdateFromSources(startIndex = 0) {
  const failures = [];
  suppressUpdateError = true;
  try {
    for (let index = startIndex; index < updateFeedSources.length; index++) {
      const source = updateFeedSources[index];
      try {
        autoUpdater.setFeedURL({ provider: 'generic', url: source.url });
        const result = await autoUpdater.checkForUpdates();
        updateSourceIndex = index;
        await appendUpdateLog('check-source', '更新检查线路：' + source.name, { source: source.name });
        return result;
      } catch (error) {
        failures.push(source.name + '：' + error.message);
        await appendUpdateLog('check-source-failed', source.name + '检查失败，自动切换下一条线路：' + error.message, { source: source.name });
      }
    }
  } finally {
    suppressUpdateError = false;
  }
  throw new Error('所有更新线路均检查失败（' + failures.join('；') + '）。请确认电脑已联网后重试，无需开启VPN代理。');
}

async function check() {
  if (!app.isPackaged) { send('dev', { message: '开发运行模式不检查在线更新' }); return; }
  if (checkingUpdate) return;
  checkingUpdate = true;
  try {
    send('checking', { message: '正在通过国内线路检查更新…' });
    const discovered = await discoverLatestUpdateVersion();
    if (compareUpdateVersions(discovered.version, app.getVersion()) <= 0) {
      available = false; downloaded = false; targetVersion = null;
      await appendUpdateLog('current', '当前已是最新版本（' + discovered.sourceName + '）');
      send('none', { version: discovered.version, message: '当前已是最新版本' });
      return;
    }
    updateFeedSources = buildUpdateFeedSources(discovered.version);
    await checkUpdateFromSources(0);
  } catch (e) {
    await appendUpdateLog('error', '检查更新失败：' + e.message);
    send('error', { message: '检查更新失败：' + e.message });
  } finally {
    checkingUpdate = false;
  }
}
autoUpdater.on('checking-for-update', () => send('checking', { message: '正在通过国内线路检查更新…' }));
autoUpdater.on('update-available', async info => {
  available = true; downloaded = false; targetVersion = info.version;
  await appendUpdateLog('available', '发现新版本 ' + info.version, { targetVersion: info.version });
  send('available', { version: info.version, message: '发现新版本 ' + info.version });
});
autoUpdater.on('update-not-available', async info => {
  available = false; downloaded = false; targetVersion = null;
  await appendUpdateLog('current', '当前已是最新版本'); send('none', { version: info.version, message: '当前已是最新版本' });
});
let lastDownloadProgressAt = 0;
autoUpdater.on('download-progress', progress => {
  const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  const now = Date.now();
  if (percent < 100 && now - lastDownloadProgressAt < 150) return;
  lastDownloadProgressAt = now;
  send('downloading', {
    percent,
    transferred: Number(progress.transferred) || 0,
    total: Number(progress.total) || 0,
    bytesPerSecond: Number(progress.bytesPerSecond) || 0,
    message: '正在下载更新 ' + percent.toFixed(1) + '%'
  });
});
autoUpdater.on('update-downloaded', async info => {
  downloaded = true; targetVersion = info.version;
  await appendUpdateLog('downloaded', '更新包下载完成，等待安装', { targetVersion: info.version });
  send('downloaded', { version: info.version, message: '更新已下载，安装前将自动备份数据' });
});
autoUpdater.on('error', async error => {
  if (suppressUpdateError) return;
  installing = false;
  await appendUpdateLog('error', '更新过程出错：' + error.message);
  send('error', { message: '更新出错：' + error.message });
});

ipcMain.handle('auth:remember-load', async () => {
  try {
    const raw = JSON.parse(await fs.readFile(rememberedLoginFile(), 'utf8'));
    if (!raw.encrypted) return { ok: false };
    const data = JSON.parse(safeStorage.decryptString(Buffer.from(raw.encrypted, 'base64')));
    return data.username ? { ok: true, username: data.username, password: data.password || '' } : { ok: false };
  } catch (_) { return { ok: false }; }
});
ipcMain.handle('auth:remember-save', async (_event, args) => {
  try {
    const username = String((args && args.username) || '').slice(0, 64);
    const password = String((args && args.password) || '').slice(0, 256);
    if (!username || !password) return { ok: false, message: '账号或密码为空' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'Windows 安全加密服务不可用，未保存密码' };
    await fs.mkdir(userData(), { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify({ username, password })).toString('base64');
    await fs.writeFile(rememberedLoginFile(), JSON.stringify({ encrypted }), 'utf8');
    return { ok: true };
  } catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('auth:remember-clear', async () => {
  try { await fs.rm(rememberedLoginFile(), { force: true }); } catch (_) {}
  return { ok: true };
});
ipcMain.handle('app:check', check);
ipcMain.handle('app:download', async () => {
  if (!available) return { ok: false, message: '当前没有可下载的更新' };
  if (downloaded && targetVersion) {
    send('downloaded', { version: targetVersion, message: '更新已下载，安装前将自动备份数据' });
    return { ok: true, alreadyDownloaded: true };
  }
  if (downloadingUpdate) return { ok: true, alreadyDownloading: true };
  if (!updateFeedSources.length && targetVersion) updateFeedSources = buildUpdateFeedSources(targetVersion);
  downloadingUpdate = true;
  const failures = [];
  suppressUpdateError = true;
  try {
    for (let index = updateSourceIndex; index < updateFeedSources.length; index++) {
      const source = updateFeedSources[index];
      try {
        if (index !== updateSourceIndex) {
          send('downloading', { percent: 0, message: '上一条线路下载失败，正在切换' + source.name + '重试…' });
          await checkUpdateFromSources(index);
          index = updateSourceIndex;
        }
        send('downloading', { percent: 0, message: '正在通过' + updateFeedSources[updateSourceIndex].name + '下载更新…' });
        await autoUpdater.downloadUpdate();
        await appendUpdateLog('download-source', '更新下载线路：' + updateFeedSources[updateSourceIndex].name, { source: updateFeedSources[updateSourceIndex].name });
        return { ok: true };
      } catch (error) {
        downloaded = false;
        failures.push(source.name + '：' + error.message);
        await appendUpdateLog('download-source-failed', source.name + '下载失败，自动切换下一条线路：' + error.message, { source: source.name });
      }
    }
  } finally {
    suppressUpdateError = false;
    downloadingUpdate = false;
  }
  const message = '所有更新线路均下载失败（' + failures.join('；') + '）。请确认电脑已联网后重试，无需开启VPN代理。';
  await appendUpdateLog('error', '下载更新失败：' + message);
  return { ok: false, message };
});
ipcMain.handle('app:install', async () => {
  if (!downloaded || !targetVersion) return { ok: false, message: '更新包尚未下载完成' };
  if (installing) return { ok: false, message: '正在备份并准备安装，请勿重复点击' };
  installing = true;

  let backup;
  try {
    backup = await createLocalBackup('pre-update');
  } catch (e) {
    installing = false;
    await appendUpdateLog('error', '升级前备份失败，已阻止安装：' + e.message);
    return { ok: false, message: '升级前备份失败：' + e.message };
  }

  // electron-updater does not expose autoUpdater.updateInfo; the target
  // version must come from the update-available/update-downloaded events.
  // Reading the nonexistent property used to throw here, after the backup
  // had already succeeded, and was misreported as a backup failure.
  const pending = {
    fromVersion: app.getVersion(),
    toVersion: targetVersion,
    backupFile: path.basename(backup.file),
    startedAt: new Date().toISOString()
  };
  try {
    await fs.writeFile(pendingFile(), JSON.stringify(pending, null, 2), 'utf8');
    await appendUpdateLog('installing', '升级前备份完成，准备安装新版本', pending);
  } catch (e) {
    // The data backup itself succeeded; failing to record pending-update
    // metadata must not cancel an otherwise ready installation.
    console.error('写入待安装更新记录失败：', e);
  }

  // Let the IPC response reach the panel before quitAndInstall closes the
  // window. If launching the installer throws, report that separately from
  // backup failure and allow another attempt.
  setImmediate(() => {
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (e) {
      installing = false;
      appendUpdateLog('error', '备份已完成，但启动安装失败：' + e.message);
      send('error', { message: '备份已完成，但启动安装失败：' + e.message + '。请重试，或手动下载新版安装包覆盖安装。' });
    }
  });
  return { ok: true, backupFile: backup.file, version: targetVersion };
});
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:backup', async () => { try { return await createLocalBackup('manual'); } catch (e) { return { ok: false, message: e.message }; } });
ipcMain.handle('app:history', async () => { try { return JSON.parse(await fs.readFile(historyFile(), 'utf8')).slice(0, 12); } catch (_) { return []; } });
ipcMain.handle('app:open-backups', async () => { await fs.mkdir(backupDir(), { recursive: true }); return shell.openPath(backupDir()); });
ipcMain.handle('cloud:choose-folder', async () => {
  const result = await dialog.showOpenDialog(win, { title: '选择 OneDrive 中的“手机店进销存云备份”文件夹', properties: ['openDirectory', 'createDirectory'] });
  return result.canceled || !result.filePaths[0] ? { ok: false, canceled: true } : { ok: true, folder: result.filePaths[0] };
});
ipcMain.handle('cloud:configure', async (_event, args) => {
  try { return await configureCloudBackup(args.folder, args.password); }
  catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('cloud:backup-now', async () => {
  try { return await createCloudBackup('manual'); }
  catch (e) { return { ok: false, message: e.message }; }
});
let loggedInAdmin = false;
let postLoginChecksStarted = false;
ipcMain.handle('auth:state', async (_event, state) => { loggedInAdmin = !!(state && state.loggedIn && state.isAdmin); if (win && !win.isDestroyed() && win.webContents) win.webContents.send('auth:state-changed', { loggedIn: !!(state && state.loggedIn) }); if (state && state.loggedIn && !postLoginChecksStarted) { postLoginChecksStarted = true; if (startupWarning) send('update-failed', startupWarning); startCloudBackupMonitor(); setTimeout(check, 2500); } return { ok: true }; });
ipcMain.handle('window:enter-app', async () => { if (win && !win.isDestroyed()) { if (win.setMinimumSize) win.setMinimumSize(1100, 720); if (win.setMaximizable) win.setMaximizable(true); if (win.setResizable) win.setResizable(true); try { const { screen } = require('electron'); const area = screen.getDisplayMatching(win.getBounds()).workArea; if (win.setBounds) win.setBounds(area); } catch (_) {} win.maximize(); } return { ok: true }; });
ipcMain.handle('window:show-login', async () => { if (win && !win.isDestroyed()) { if (win.isMaximized && win.isMaximized()) win.unmaximize(); if (win.setMaximizable) win.setMaximizable(false); if (win.setResizable) win.setResizable(true); if (win.setMinimumSize) win.setMinimumSize(420, 560); if (win.setSize) win.setSize(480, 720); if (win.center) win.center(); if (win.setResizable) win.setResizable(false); } return { ok: true }; });
ipcMain.handle('cloud:restore', async (_event, password) => {
  if (!loggedInAdmin) return { ok: false, message: '请先用原管理员账号登录系统，再恢复系统备份。换电脑时请先注册/登录原管理员账号，登录后再点“恢复数据”。' };
  const result = await dialog.showOpenDialog(win, { title: '选择 OneDrive 加密备份文件', properties: ['openFile'], filters: [{ name: '进销存加密备份', extensions: ['psbackup'] }] });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  try { return await restoreCloudBackup(result.filePaths[0], password); }
  catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('cloud:change-password', async (_event, args) => {
  try {
    const currentPassword = String((args && args.currentPassword) || '');
    const newPassword = String((args && args.newPassword) || '');
    if (newPassword.length < 8) return { ok: false, message: '新的独立备份密码至少需要 8 位' };
    const config = await readCloudConfig();
    if (!config || !config.folder || !config.encryptedPassword) return { ok: false, message: '尚未配置 OneDrive 备份，请先点击“设置 OneDrive”' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'Windows 安全加密服务不可用，无法修改备份密码' };
    const savedPassword = safeStorage.decryptString(Buffer.from(config.encryptedPassword, 'base64'));
    if (currentPassword !== savedPassword) return { ok: false, message: '当前独立备份密码不正确' };
    if (newPassword === savedPassword) return { ok: false, message: '新密码不能与当前密码相同' };
    config.encryptedPassword = safeStorage.encryptString(newPassword).toString('base64');
    config.passwordChangedAt = new Date().toISOString();
    await writeCloudConfig(config);
    await appendUpdateLog('cloud-password', 'OneDrive 独立备份密码已修改');
    let backup = null;
    try { backup = await createCloudBackup('password-change'); } catch (e) { backup = { ok: false, message: e.message }; }
    return { ok: true, backup };
  } catch (e) { return { ok: false, message: e.message }; }
});
ipcMain.handle('cloud:status', async () => {
  const config = await readCloudConfig();
  return config ? { configured: true, folder: config.folder, lastBackupAt: config.lastBackupAt || null } : { configured: false };
});

app.whenReady().then(async () => {
  app.setAppUserModelId('com.zhilianshop.inventory'); Menu.setApplicationMenu(null);
  await inspectPendingUpdate(); createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
