'use strict';

const { ipcRenderer } = require('electron');

window.voxaFloat = {
  onState: fn => {
    const listener = (_, payload) => fn(payload);
    ipcRenderer.on('float:state', listener);
    return () => ipcRenderer.removeListener('float:state', listener);
  },
  action: (name, data) => ipcRenderer.send('float:action', { name, data })
};
