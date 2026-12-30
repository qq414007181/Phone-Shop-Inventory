const { app, BrowserWindow, shell, Menu, ipcMain } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');
let win, available=false, downloaded=false;
autoUpdater.autoDownload=false;
autoUpdater.autoInstallOnAppQuit=false;
const send=(state,extra={})=>{if(win&&!win.isDestroyed())win.webContents.send('update-status',{state,...extra});};
function createWindow(){
 win=new BrowserWindow({width:1440,height:920,minWidth:1100,minHeight:720,show:false,autoHideMenuBar:true,backgroundColor:'#f8fafc',title:'智联手机店进销存管理系统',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.loadFile(path.join(__dirname,'index.html'));
 win.once('ready-to-show',()=>{win.maximize();win.show();});
 win.webContents.setWindowOpenHandler(({url})=>{if(url==='about:blank'||url.startsWith('file://'))return{action:'allow'};shell.openExternal(url);return{action:'deny'};});
 win.on('closed',()=>win=null);
}
async function check(){if(!app.isPackaged){send('dev',{message:'开发运行模式不检查在线更新'});return;}try{send('checking',{message:'正在检查更新…'});await autoUpdater.checkForUpdates();}catch(e){send('error',{message:'检查更新失败：'+e.message});}}
autoUpdater.on('checking-for-update',()=>send('checking',{message:'正在检查更新…'}));
autoUpdater.on('update-available',i=>{available=true;send('available',{version:i.version,message:'发现新版本 '+i.version});});
autoUpdater.on('update-not-available',i=>send('none',{version:i.version,message:'当前已是最新版本'}));
autoUpdater.on('download-progress',p=>send('downloading',{percent:Math.round(p.percent),message:'正在下载更新 '+Math.round(p.percent)+'%'}));
autoUpdater.on('update-downloaded',i=>{downloaded=true;send('downloaded',{version:i.version,message:'更新已下载，重启后安装'});});
autoUpdater.on('error',e=>send('error',{message:'更新出错：'+e.message}));
ipcMain.handle('app:check',check);
ipcMain.handle('app:download',async()=>{if(!available)return{ok:false};try{await autoUpdater.downloadUpdate();return{ok:true};}catch(e){return{ok:false,message:e.message};}});
ipcMain.handle('app:install',()=>{if(downloaded){autoUpdater.quitAndInstall(false,true);return{ok:true};}return{ok:false};});
ipcMain.handle('app:version',()=>app.getVersion());
app.whenReady().then(()=>{app.setAppUserModelId('com.zhilianshop.inventory');Menu.setApplicationMenu(null);createWindow();setTimeout(check,2500);app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});});
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit();});
