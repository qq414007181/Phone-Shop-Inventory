const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAuth', {
  loadRemembered: () => ipcRenderer.invoke('auth:remember-load'),
  saveRemembered: args => ipcRenderer.invoke('auth:remember-save', args),
  clearRemembered: () => ipcRenderer.invoke('auth:remember-clear')
});

// NOTE: contextBridge exposes this API to the page's main world only. Code in
// this preload (isolated world) must call the local `api` object directly;
// `window.desktopUpdater` is undefined here and was why the toolbar buttons
// silently did nothing.
const api = {
  check: () => ipcRenderer.invoke('app:check'),
  download: () => ipcRenderer.invoke('app:download'),
  install: () => ipcRenderer.invoke('app:install'),
  getVersion: () => ipcRenderer.invoke('app:version'),
  backup: () => ipcRenderer.invoke('app:backup'),
  history: () => ipcRenderer.invoke('app:history'),
  openBackups: () => ipcRenderer.invoke('app:open-backups'),
  chooseCloudFolder: () => ipcRenderer.invoke('cloud:choose-folder'),
  configureCloud: args => ipcRenderer.invoke('cloud:configure', args),
  cloudBackupNow: () => ipcRenderer.invoke('cloud:backup-now'),
  cloudRestore: password => ipcRenderer.invoke('cloud:restore', password),
  setAuthState: state => ipcRenderer.invoke('auth:state', state),
  enterAppWindow: () => ipcRenderer.invoke('window:enter-app'),
  showLoginWindow: () => ipcRenderer.invoke('window:show-login'),
  cloudStatus: () => ipcRenderer.invoke('cloud:status'),
  changeCloudPassword: args => ipcRenderer.invoke('cloud:change-password', args),
  onStatus: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  }
};
contextBridge.exposeInMainWorld('desktopUpdater', api);

window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = `
    #desktop-update-widget{position:fixed;right:16px;bottom:14px;z-index:2147483647;font:13px Arial;color:#1f2937}
    #desktop-update-widget button{border:0;border-radius:7px;padding:8px 11px;margin:4px 4px 0 0;background:#2563eb;color:white;cursor:pointer}
    #desktop-update-widget button.secondary{background:#475569}
    #desktop-update-widget .panel{display:none;min-width:300px;max-width:400px;max-height:60vh;overflow:auto;padding:12px;background:white;border:1px solid #d1d5db;border-radius:10px;box-shadow:0 5px 24px #0002;margin-bottom:8px;white-space:pre-wrap;line-height:1.55}
    #desktop-update-widget .panel input{width:100%;box-sizing:border-box;margin-top:8px;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px}
    #desktop-update-widget .toolbar{display:flex;gap:4px;flex-wrap:wrap}
    #desktop-update-widget .progress{display:none;margin-top:10px}
    #desktop-update-widget .progress-track{height:10px;background:#e5e7eb;border-radius:999px;overflow:hidden}
    #desktop-update-widget .progress-fill{height:100%;width:0%;background:#2563eb;border-radius:999px;transition:width .2s ease}
    #desktop-update-widget .progress-meta{display:flex;justify-content:space-between;gap:12px;margin-top:6px;font-size:12px;color:#475569}
  `;
  document.head.appendChild(style);
  const root = document.createElement('div');
  root.id = 'desktop-update-widget';
  root.innerHTML = '<div class="panel"><div class="msg"></div><div class="progress"><div class="progress-track"><div class="progress-fill"></div></div><div class="progress-meta"><span class="progress-percent">0.0%</span><span class="progress-detail">正在连接下载线路…</span></div></div><div class="actions" style="margin-top:8px"></div></div><div class="toolbar" style="display:none"><button class="check">检查更新</button><button class="backup secondary">本地备份</button><button class="cloud secondary">设置 OneDrive</button><button class="cloud-now secondary">云端备份</button><button class="restore secondary">恢复数据</button><button class="history secondary">更新记录</button></div>';
  document.body.appendChild(root);
  const panel = root.querySelector('.panel'), message = root.querySelector('.msg'), actions = root.querySelector('.actions');
  let authLoggedIn = false;
  ipcRenderer.on('auth:state-changed', (_event, state) => { authLoggedIn = !!(state && state.loggedIn); const bar = root.querySelector('.toolbar'); if (bar) bar.style.display = authLoggedIn ? 'flex' : 'none'; if (!authLoggedIn) panel.style.display = 'none'; });
  const progressWrap = root.querySelector('.progress'), progressFill = root.querySelector('.progress-fill');
  const progressPercent = root.querySelector('.progress-percent'), progressDetail = root.querySelector('.progress-detail');
  let downloadFinished = false, progressPanelClosed = false;
  let panelAutoCloseTimer = null;
  const clearPanelAutoClose = () => {
    if (panelAutoCloseTimer) { clearTimeout(panelAutoCloseTimer); panelAutoCloseTimer = null; }
  };
  const closePanel = () => { clearPanelAutoClose(); panel.style.display = 'none'; };
  // 任务结束后 5 秒自动收起；进行中或等待用户操作时不自动收起。关闭按钮始终保留。
  const schedulePanelAutoClose = () => {
    clearPanelAutoClose();
    panelAutoCloseTimer = setTimeout(() => { panelAutoCloseTimer = null; panel.style.display = 'none'; }, 5000);
  };
  const formatBytes = value => {
    const bytes = Number(value) || 0;
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
  };
  const showDownloadProgress = status => {
    clearPanelAutoClose();
    const percent = Math.max(0, Math.min(100, Number(status && status.percent) || 0));
    if (!progressPanelClosed) panel.style.display = 'block';
    message.textContent = (status && status.message) || ('正在下载更新 ' + percent.toFixed(1) + '%');
    progressWrap.style.display = 'block';
    progressFill.style.width = percent + '%';
    progressPercent.textContent = percent.toFixed(1) + '%';
    const transferred = Number(status && status.transferred) || 0;
    const total = Number(status && status.total) || 0;
    const speed = Number(status && status.bytesPerSecond) || 0;
    progressDetail.textContent = total > 0
      ? formatBytes(transferred) + ' / ' + formatBytes(total) + (speed > 0 ? ' · ' + formatBytes(speed) + '/s' : '')
      : (percent > 0 ? '正在下载…' : '正在连接下载线路…');
    actions.replaceChildren();
    const close = document.createElement('button'); close.textContent = '关闭'; close.className = 'secondary';
    close.onclick = () => { progressPanelClosed = true; closePanel(); };
    actions.appendChild(close);
  };
  const show = (text, buttons = [], options = {}) => {
    if (!authLoggedIn) return; // 登录界面不弹备份/更新提示
    clearPanelAutoClose();
    progressPanelClosed = false;
    panel.style.display = 'block'; message.textContent = text; progressWrap.style.display = 'none'; actions.replaceChildren();
    buttons.forEach(([label, handler, secondary]) => {
      const button = document.createElement('button'); button.textContent = label;
      if (secondary) button.className = 'secondary';
      button.onclick = () => { clearPanelAutoClose(); handler(); };
      actions.appendChild(button);
    });
    if (!buttons.some(([label]) => label === '关闭')) {
      const close = document.createElement('button'); close.textContent = '关闭'; close.className = 'secondary';
      close.onclick = closePanel;
      actions.appendChild(close);
    }
    if (options.autoClose !== false) schedulePanelAutoClose();
  };
  const fail = (prefix, error) => show(prefix + ((error && error.message) || error || '未知错误'));
  // Electron does not support window.prompt, so collect passwords in the panel.
  const askPassword = text => new Promise(resolve => {
    clearPanelAutoClose();
    panel.style.display = 'block'; message.textContent = text; actions.replaceChildren();
    const input = document.createElement('input');
    input.type = 'password'; input.placeholder = '请输入密码'; input.autocomplete = 'off';
    const ok = document.createElement('button'); ok.textContent = '确认';
    const cancel = document.createElement('button'); cancel.textContent = '取消'; cancel.className = 'secondary';
    const close = document.createElement('button'); close.textContent = '关闭'; close.className = 'secondary';
    const done = value => { actions.replaceChildren(); resolve(value); };
    ok.onclick = () => done(input.value || null);
    cancel.onclick = () => done(null);
    close.onclick = () => { closePanel(); done(null); };
    input.addEventListener('keydown', event => { if (event.key === 'Enter') done(input.value || null); });
    actions.append(input, ok, cancel, close);
    input.focus();
  });
  const askConfirm = text => new Promise(resolve => {
    show(text, [['确定', () => resolve(true)], ['取消', () => resolve(false), true]], { autoClose: false });
  });

  root.querySelector('.check').onclick = async () => {
    show('正在检查更新…', [], { autoClose: false });
    try { await api.check(); } catch (error) { fail('检查更新失败：', error); }
  };
  root.querySelector('.backup').onclick = async () => {
    show('正在创建本地加密备份…', [], { autoClose: false });
    try {
      const result = await api.backup();
      if (result.ok) show('本地加密备份成功。\n' + result.file, [['打开备份文件夹', () => api.openBackups()]]);
      else show('备份失败：' + (result.message || '未知错误'));
    } catch (error) { fail('备份失败：', error); }
  };
  root.querySelector('.cloud').onclick = async () => {
    try {
      show('请选择 OneDrive 中的备份文件夹…', [], { autoClose: false });
      const chosen = await api.chooseCloudFolder();
      if (!chosen.ok) return show('已取消设置。');
      const password = await askPassword('请设置 OneDrive 独立备份密码（至少 8 位）。请妥善保存，换电脑恢复时必须使用此密码。');
      if (!password) return show('已取消设置。');
      if (password.length < 8) return show('备份密码至少需要 8 位，请重新设置。');
      const confirmPassword = await askPassword('请再次输入备份密码确认：');
      if (password !== confirmPassword) return show('两次密码不一致，请重新设置。');
      const result = await api.configureCloud({ folder: chosen.folder, password });
      if (!result.ok) return show('设置失败：' + (result.message || '未知错误'));
      show('OneDrive 备份目录已设置。正在创建第一份加密备份…', [], { autoClose: false });
      const backup = await api.cloudBackupNow();
      show(backup.ok ? 'OneDrive 首次加密备份成功。\n' + backup.file + '\n后续将每日备份，并检测数据变更。' : '设置完成，但首次备份失败：' + (backup.message || '未知错误'));
    } catch (error) { fail('设置 OneDrive 失败：', error); }
  };
  root.querySelector('.cloud-now').onclick = async () => {
    show('正在创建 OneDrive 加密备份…', [], { autoClose: false });
    try {
      const result = await api.cloudBackupNow();
      show(result.ok ? 'OneDrive 加密备份成功。\n' + result.file : '云备份失败：' + (result.message || '未知错误'));
    } catch (error) { fail('云备份失败：', error); }
  };
  root.querySelector('.restore').onclick = async () => {
    try {
      const password = await askPassword('请输入创建该备份时设置的独立备份密码：');
      if (!password) return show('已取消恢复。');
      if (!await askConfirm('恢复会覆盖当前系统中的业务数据。请确认已停止其他电脑上的录入操作。确定继续吗？')) return show('已取消恢复。');
      show('请选择要恢复的备份文件…', [], { autoClose: false });
      const result = await api.cloudRestore(password);
      if (result.ok) show('数据恢复成功，系统即将重新载入。');
      else if (!result.canceled) show('恢复失败：' + (result.message || '未知错误'));
      else show('已取消恢复。');
    } catch (error) { fail('恢复失败：', error); }
  };
  root.querySelector('.history').onclick = async () => {
    show('正在读取更新记录…', [], { autoClose: false });
    try {
      const rows = await api.history();
      const content = rows.length ? rows.map(row => new Date(row.time).toLocaleString() + ' · ' + row.message).join('\n') : '暂时没有更新记录';
      show('更新记录（最近12条）\n' + content, [['打开本地备份文件夹', () => api.openBackups()]]);
    } catch (error) { fail('读取更新记录失败：', error); }
  };
  api.onStatus(status => {
    if (status.state === 'available') show('发现新版本 ' + status.version + '，是否下载？', [
      ['下载更新', async () => {
        downloadFinished = false; progressPanelClosed = false;
        showDownloadProgress({ percent: 0, message: '正在准备下载更新…' });
        try {
          const result = await api.download();
          if (!result.ok) show('下载失败：' + (result.message || '请稍后重试'));
          else if (!result.alreadyDownloaded && !downloadFinished) {
            showDownloadProgress({ percent: 100, message: '更新包已下载完成' });
          }
        } catch (error) { fail('下载失败：', error); }
      }],
      ['稍后', () => closePanel(), true]
    ], { autoClose: false });
    else if (status.state === 'downloaded') { downloadFinished = true; show('更新包已下载。点击安装后会先自动创建本地加密备份。', [
      ['备份并重启安装', async () => {
        show('正在备份数据并准备安装…', [], { autoClose: false });
        try {
          const result = await api.install();
          if (result.ok) show('数据备份完成，正在关闭软件并启动安装程序…');
          else show('已取消安装：' + (result.message || '备份失败'));
        } catch (error) { fail('启动安装失败：', error); }
      }],
      ['稍后', () => closePanel(), true]
    ], { autoClose: false }); }
    else if (status.state === 'downloading') showDownloadProgress(status);
    else if (status.state === 'update-failed') show(status.message || '上次更新可能未成功，备份文件仍保留。', [['打开备份文件夹', () => api.openBackups()]]);
    else if (status.state === 'checking') show(status.message || '正在检查更新…', [], { autoClose: false });
    else if (['error', 'none', 'dev', 'cloud-backup', 'cloud-error'].includes(status.state)) show(status.message || '在线更新');
  });
  api.cloudStatus().then(status => {
    if (status.configured) show('OneDrive 已配置。上次备份：' + (status.lastBackupAt || '尚无记录'));
  }).catch(() => {});
});
