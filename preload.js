const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAuth', {
  loadRemembered: () => ipcRenderer.invoke('auth:remember-load'),
  saveRemembered: args => ipcRenderer.invoke('auth:remember-save', args),
  clearRemembered: () => ipcRenderer.invoke('auth:remember-clear')
});

contextBridge.exposeInMainWorld('desktopUpdater', {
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
  cloudStatus: () => ipcRenderer.invoke('cloud:status'),
  onStatus: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  }
});

window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = `
    #desktop-update-widget{position:fixed;right:16px;bottom:14px;z-index:2147483647;font:13px Arial;color:#1f2937}
    #desktop-update-widget button{border:0;border-radius:7px;padding:8px 11px;margin:4px 4px 0 0;background:#2563eb;color:white;cursor:pointer}
    #desktop-update-widget button.secondary{background:#475569}
    #desktop-update-widget .panel{display:none;min-width:280px;max-width:390px;max-height:55vh;overflow:auto;padding:12px;background:white;border:1px solid #d1d5db;border-radius:10px;box-shadow:0 5px 24px #0002;margin-bottom:8px;white-space:pre-wrap;line-height:1.55}
    #desktop-update-widget .toolbar{display:flex;gap:4px;flex-wrap:wrap}
  `;
  document.head.appendChild(style);
  const root = document.createElement('div');
  root.id = 'desktop-update-widget';
  root.innerHTML = '<div class="panel"><div class="msg"></div><div class="actions" style="margin-top:8px"></div></div><div class="toolbar"><button class="check">检查更新</button><button class="backup secondary">本地备份</button><button class="cloud secondary">设置 OneDrive</button><button class="cloud-now secondary">云端备份</button><button class="restore secondary">恢复数据</button><button class="history secondary">更新记录</button></div>';
  document.body.appendChild(root);
  const panel = root.querySelector('.panel'), message = root.querySelector('.msg'), actions = root.querySelector('.actions');
  const show = (text, buttons = []) => {
    panel.style.display = 'block'; message.textContent = text; actions.replaceChildren();
    buttons.forEach(([label, handler, secondary]) => {
      const button = document.createElement('button'); button.textContent = label;
      if (secondary) button.className = 'secondary'; button.onclick = handler; actions.appendChild(button);
    });
  };
  root.querySelector('.check').onclick = () => window.desktopUpdater.check();
  root.querySelector('.backup').onclick = async () => {
    show('正在创建本地加密备份…');
    const result = await window.desktopUpdater.backup();
    if (result.ok) show('本地加密备份成功。\n' + result.file, [['打开备份文件夹', () => window.desktopUpdater.openBackups()]]);
    else show('备份失败：' + (result.message || '未知错误'));
  };
  root.querySelector('.cloud').onclick = async () => {
    const chosen = await window.desktopUpdater.chooseCloudFolder();
    if (!chosen.ok) return;
    const password = window.prompt('请设置 OneDrive 独立备份密码（至少 8 位）。请妥善保存，换电脑恢复时必须使用此密码。');
    if (!password) return show('已取消设置。');
    const confirmPassword = window.prompt('请再次输入备份密码确认：');
    if (password !== confirmPassword) return show('两次密码不一致，请重新设置。');
    const result = await window.desktopUpdater.configureCloud({ folder: chosen.folder, password });
    if (!result.ok) return show('设置失败：' + (result.message || '未知错误'));
    show('OneDrive 备份目录已设置。正在创建第一份加密备份…');
    const backup = await window.desktopUpdater.cloudBackupNow();
    show(backup.ok ? 'OneDrive 首次加密备份成功。\n' + backup.file + '\n后续将每日备份，并检测数据变更。' : '设置完成，但首次备份失败：' + (backup.message || '未知错误'));
  };
  root.querySelector('.cloud-now').onclick = async () => {
    show('正在创建 OneDrive 加密备份…');
    const result = await window.desktopUpdater.cloudBackupNow();
    show(result.ok ? 'OneDrive 加密备份成功。\n' + result.file : '云备份失败：' + (result.message || '未知错误'));
  };
  root.querySelector('.restore').onclick = async () => {
    const password = window.prompt('请输入创建该备份时设置的独立备份密码：');
    if (!password) return;
    if (!window.confirm('恢复会覆盖当前系统中的业务数据。请确认已停止其他电脑上的录入操作。确定继续吗？')) return;
    show('正在验证备份并恢复数据…');
    const result = await window.desktopUpdater.cloudRestore(password);
    if (result.ok) show('数据恢复成功，系统即将重新载入。');
    else if (!result.canceled) show('恢复失败：' + (result.message || '未知错误'));
  };
  root.querySelector('.history').onclick = async () => {
    const rows = await window.desktopUpdater.history();
    const content = rows.length ? rows.map(row => new Date(row.time).toLocaleString() + ' · ' + row.message).join('\n') : '暂时没有更新记录';
    show('更新记录（最近12条）\n' + content, [['打开本地备份文件夹', () => window.desktopUpdater.openBackups()]]);
  };
  window.desktopUpdater.onStatus(status => {
    if (status.state === 'available') show('发现新版本 ' + status.version + '，是否下载？', [
      ['下载更新', async () => { const result = await window.desktopUpdater.download(); if (!result.ok) show('下载失败：' + (result.message || '请稍后重试')); else show('已开始下载更新，请稍候…'); }],
      ['稍后', () => panel.style.display = 'none', true]
    ]);
    else if (status.state === 'downloaded') show('更新包已下载。点击安装后会先自动创建本地加密备份。', [
      ['备份并重启安装', async () => { show('正在备份数据并准备安装…'); const result = await window.desktopUpdater.install(); if (!result.ok) show('已取消安装：' + (result.message || '备份失败')); }],
      ['稍后', () => panel.style.display = 'none', true]
    ]);
    else if (status.state === 'update-failed') show(status.message || '上次更新可能未成功，备份文件仍保留。', [['打开备份文件夹', () => window.desktopUpdater.openBackups()]]);
    else if (['checking', 'downloading', 'error', 'none', 'dev', 'cloud-backup', 'cloud-error'].includes(status.state)) show(status.message || '在线更新');
  });
  window.desktopUpdater.cloudStatus().then(status => {
    if (status.configured) show('OneDrive 已配置。上次备份：' + (status.lastBackupAt || '尚无记录'));
  });
});
