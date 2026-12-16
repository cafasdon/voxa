'use strict';

const path = require('path');
const { BrowserWindow, screen, ipcMain } = require('electron');

class FloatingMeetingWindow {
  constructor(opts = {}) {
    this.onAction = opts.onAction || (() => {});
    this.win = null;
    this.ready = false;
    this.hideFromShare = opts.hideFromShare !== false;
    this.enabled = opts.enabled !== false;
    this.lastState = { mode: 'hidden' };
    this._ipcHandler = (_, payload) => {
      if (payload && payload.name) this.onAction(payload.name, payload.data);
    };
    ipcMain.on('float:action', this._ipcHandler);
  }

  _ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const workArea = screen.getPrimaryDisplay().workArea;
    const width = 376;
    const height = 58;
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = workArea.y + 14;

    this.win = new BrowserWindow({
      width,
      height,
      x,
      y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'floating-preload.js'),
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false
      }
    });

    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.win.setContentProtection(this.hideFromShare);
    this.win.setMenu(null);
    this.ready = false;
    // Windows/Electron resets display affinity on first showInactive(); re-apply on every show
    this.win.on('show', () => {
      if (this.win && !this.win.isDestroyed()) {
        this.win.setContentProtection(this.hideFromShare);
      }
    });
    this.win.webContents.once('did-finish-load', () => {
      this.ready = true;
      if (this.lastState && this.lastState.mode !== 'hidden') {
        this._pushState(this.lastState);
      }
    });
    this.win.loadFile(path.join(__dirname, 'floating.html'));
    this.win.on('closed', () => {
      this.win = null;
      this.ready = false;
    });
    return this.win;
  }

  setOptions({ enabled, hideFromShare }) {
    if (typeof enabled === 'boolean') this.enabled = enabled;
    if (typeof hideFromShare === 'boolean') {
      this.hideFromShare = hideFromShare;
      if (this.win && !this.win.isDestroyed()) {
        this.win.setContentProtection(this.hideFromShare);
      }
    }
    if (!this.enabled && this.lastState.mode !== 'prompt') {
      this.hide();
    } else if (this.lastState.mode !== 'hidden') {
      this.update(this.lastState);
    }
  }

  _pushState(state) {
    if (!this.win || this.win.isDestroyed() || !this.ready) return;
    this.win.webContents.send('float:state', {
      ...state,
      hiddenFromShare: this.hideFromShare
    });
  }

  update(state) {
    this.lastState = state || { mode: 'hidden' };
    if (this.lastState.mode === 'hidden') {
      this.hide();
      return;
    }
    if (!this.enabled && this.lastState.mode !== 'prompt') {
      this.hide();
      return;
    }
    const win = this._ensureWindow();
    const wantWidth = (this.lastState.mode === 'prompt' || this.lastState.mode === 'call_ended') ? 392 : 344;
    const bounds = win.getBounds();
    if (bounds.width !== wantWidth) {
      const center = bounds.x + Math.round(bounds.width / 2);
      win.setBounds({ x: Math.round(center - wantWidth / 2), y: bounds.y, width: wantWidth, height: 58 });
    }
    this._pushState(this.lastState);
    if (!win.isVisible()) {
      win.showInactive();
    }
    win.setContentProtection(this.hideFromShare);
  }

  hide() {
    this.lastState = { mode: 'hidden' };
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  destroy() {
    ipcMain.removeListener('float:action', this._ipcHandler);
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}

module.exports = { FloatingMeetingWindow };
