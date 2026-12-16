const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os'), cp = require('child_process');
const { MeetingCoordinator } = require('./meetings/coordinator');
if (!app.requestSingleInstanceLock()) { app.quit(); return; }
let win, tray, meetings, quitting = false, quitFinalized = false;
const procs = new Map(); let pid = 0;

function show() { if (!win) return; win.show(); win.focus(); }
function updateTrayMenu(meetingActive) {
  if (!tray) return;
  tray.setToolTip(meetingActive ? 'Voxa — Recording meeting' : 'Voxa — hold your talk key to dictate');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Voxa', click: show },
    meetingActive
      ? { label: 'Stop Meeting Recording', click: () => { meetings?.stopMeeting().catch(() => {}); } }
      : { label: 'Start Meeting Recording', click: () => { show(); meetings?.startMeeting().catch(() => {}); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
}
app.on('second-instance', show);

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1120, height: 740, minWidth: 380, minHeight: 560, title: 'Voxa', autoHideMenuBar: true,
    show: !process.argv.includes('--hidden'),
    icon: path.join(__dirname, 'tray.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: false, nodeIntegration: false, sandbox: false }
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray.png')));
  updateTrayMenu(false);
  tray.on('click', show);

  meetings = new MeetingCoordinator({
    getMainWindow: () => win,
    showMainWindow: show,
    onTrayUpdate: active => updateTrayMenu(active)
  });
  meetings.init();
});

app.on('before-quit', e => {
  quitting = true;
  if (meetings?.hasActiveWork() && !quitFinalized) {
    e.preventDefault();
    quitFinalized = true;
    meetings.stopForQuit(7000)
      .catch(() => {})
      .finally(() => {
        try { meetings?.cleanup(); } catch {}
        for (const p of procs.values()) { try { p.kill(); } catch {} }
        app.quit();
      });
    return;
  }
  try { meetings?.cleanup(); } catch {}
  for (const p of procs.values()) { try { p.kill(); } catch {} }
});
app.on('window-all-closed', () => {});

const norm = p => p.replace(/^~/, os.homedir());
ipcMain.handle('fs.readFile', async (_, p, enc) => { const b = await fs.promises.readFile(norm(p)); return enc ? b.toString('utf8') : new Uint8Array(b); });
ipcMain.handle('fs.writeFile', async (_, p, d, enc) => { await fs.promises.writeFile(norm(p), typeof d === 'string' ? d : Buffer.from(d), enc || undefined); return true; });
ipcMain.handle('fs.stat', async (_, p) => { const s = await fs.promises.stat(norm(p)); return { size: s.size, mtimeMs: s.mtimeMs }; });
ipcMain.handle('fs.mkdir', async (_, p, o) => { await fs.promises.mkdir(norm(p), o); return true; });
ipcMain.handle('fs.rm', async (_, p, o) => { await fs.promises.rm(norm(p), { force: true, ...(o || {}) }); return true; });
ipcMain.handle('os.platform', () => process.platform === 'win32' ? 'win32' : process.platform);
ipcMain.handle('os.homedir', () => os.homedir());
ipcMain.handle('shell.openPath', async (_, p) => { const r = await shell.openPath(norm(p)); if (r) throw new Error(r); return true; });
ipcMain.handle('win.show', () => { show(); return true; });
ipcMain.handle('exec', (_, cmd, o) => new Promise(res => {
  cp.exec(cmd, { timeout: (o && o.timeout) || 60000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    res({ stdout: stdout || '', stderr: stderr || '', code: err ? (typeof err.code === 'number' ? err.code : 1) : 0 });
  });
}));
ipcMain.handle('spawn', (e, cmd, args) => {
  const id = ++pid, wc = e.sender;
  const p = cp.spawn(cmd, args || [], { windowsHide: true });
  procs.set(id, p);
  const send = (ch, v) => { if (!wc.isDestroyed()) wc.send('proc', id, ch, v); };
  p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', c => send('stdout', c)); p.stderr.on('data', c => send('stderr', c));
  p.on('error', er => send('error', er.message));
  p.on('exit', c => { procs.delete(id); send('exit', c); });
  return id;
});
ipcMain.handle('proc.write', (_, id, d) => { const p = procs.get(id); if (p && p.stdin.writable) p.stdin.write(d); return true; });
ipcMain.handle('proc.kill', (_, id) => { const p = procs.get(id); if (p) { try { p.kill(); } catch {} } return true; });
