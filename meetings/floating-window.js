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
    const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = 448;
    const height = 82;
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = workArea.y + 8;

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

  _ensureVisibleOnScreen(win) {
    try {
      const b = win.getBounds();
      const disp = screen.getDisplayMatching(b);
      const wa = disp.workArea;
      const intersects =
        b.x + b.width > wa.x + 24 &&
        b.x < wa.x + wa.width - 24 &&
        b.y + b.height > wa.y + 16 &&
        b.y < wa.y + wa.height - 16;
      if (!intersects) {
        const curWa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
        win.setPosition(
          Math.round(curWa.x + (curWa.width - b.width) / 2),
          curWa.y + 8
        );
      }
    } catch {}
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
    this._pushState(this.lastState);
    if (!win.isVisible()) {
      this._ensureVisibleOnScreen(win);
      win.showInactive();
      win.setContentProtection(this.hideFromShare);
    }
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
