const { ipcRenderer: ipc, clipboard } = require('electron');
const inv = (c, ...a) => ipc.invoke(c, ...a);
const handlers = new Map();
ipc.on('proc', (_, id, ch, v) => { const h = handlers.get(id); if (!h) return; (h[ch] || []).forEach(f => { try { f(v); } catch (e) { console.error(e); } }); if (ch === 'exit') handlers.delete(id); });
function mk(id) {
  const h = { stdout: [], stderr: [], error: [], exit: [] }; handlers.set(id, h);
  const em = ch => ({ on: (ev, f) => { if (ev === 'data') h[ch].push(f); } });
  return {
    pid: id, stdout: em('stdout'), stderr: em('stderr'),
    stdin: { write: d => inv('proc.write', id, d) },
    on: (ev, f) => { if (h[ev]) h[ev].push(f); },
    kill: () => inv('proc.kill', id)
  };
}
const noop = async () => true;
const desktop = {
  fs: { readFile: (p, e) => inv('fs.readFile', p, e), writeFile: (p, d, e) => inv('fs.writeFile', p, d, e), stat: p => inv('fs.stat', p), mkdir: (p, o) => inv('fs.mkdir', p, o), rm: (p, o) => inv('fs.rm', p, o) },
  childProcess: {
    exec: (c, o) => inv('exec', c, o),
    spawn: (c, a) => { const h = { stdout: [], stderr: [], error: [], exit: [] }; const pend = inv('spawn', c, a).then(id => { handlers.set(id, h); return id; });
      return { stdout: { on: (e, f) => e === 'data' && h.stdout.push(f) }, stderr: { on: (e, f) => e === 'data' && h.stderr.push(f) },
        stdin: { write: async d => inv('proc.write', await pend, d) }, on: (ev, f) => h[ev] && h[ev].push(f), kill: async () => inv('proc.kill', await pend) }; }
  },
  os: { platform: () => inv('os.platform'), homedir: () => inv('os.homedir') },
  shell: { openPath: p => inv('shell.openPath', p) },
  permissions: { state: async k => (k ? 'denied' : { 'full-access': 'granted' }), request: noop, manage: noop },
  window: { show: () => inv('win.show'), setOptions: noop },
  app: { dock: { setIcon: noop } },
  Menu: { setApplicationMenu: noop },
  install: { state: async () => 'installed', open: noop, request: noop }
};
window.claude = { use: async name => { if (name === 'desktop') return desktop; throw new Error('not available'); } };
window.voxaMeetings = {
  getState: () => inv('meetings.getState'),
  syncConfig: (cfg, dict) => inv('meetings.syncConfig', cfg, dict),
  listDevices: () => inv('meetings.listDevices'),
  start: opts => inv('meetings.start', opts),
  pause: () => inv('meetings.pause'),
  resume: () => inv('meetings.resume'),
  stop: () => inv('meetings.stop'),
  dismissPrompt: key => inv('meetings.dismissPrompt', key),
  keepRecording: () => inv('meetings.keepRecording'),
  list: q => inv('meetings.list', q),
  get: id => inv('meetings.get', id),
  delete: id => inv('meetings.delete', id),
  updateMeta: (id, patch) => inv('meetings.updateMeta', id, patch),
  renameSpeaker: (id, spId, name) => inv('meetings.renameSpeaker', id, spId, name),
  reassignSegment: (id, segId, targetSpId) => inv('meetings.reassignSegment', id, segId, targetSpId),
  mergeSpeakers: (id, srcId, dstId) => inv('meetings.mergeSpeakers', id, srcId, dstId),
  identifySpeakers: id => inv('meetings.identifySpeakers', id),
  unifyLanguage: (id, lang) => inv('meetings.unifyLanguage', id, lang),
  summarize: (id, opts) => inv('meetings.summarize', id, opts),
  toggleAction: (id, idx, done) => inv('meetings.toggleAction', id, idx, done),
  listActionItems: opts => inv('meetings.listActionItems', opts),
  ask: (id, q) => inv('meetings.ask', id, q),
  askAll: q => inv('meetings.askAll', q),
  catchUp: (id, winSec) => inv('meetings.catchUp', id, winSec),
  draftEmail: id => inv('meetings.draftEmail', id),
  preBrief: ev => inv('meetings.preBrief', ev),
  importDialog: () => inv('meetings.importDialog'),
  getAudioPath: id => inv('meetings.getAudioPath', id),
  listVoiceprints: () => inv('meetings.listVoiceprints'),
  deleteVoiceprint: vpId => inv('meetings.deleteVoiceprint', vpId),
  getMcpConfig: () => inv('meetings.getMcpConfig'),
  getActiveContext: () => inv('meetings.getActiveContext'),
  scratchpad: {
    list: q => inv('meetings.scratchpad.list', q),
    add: p => inv('meetings.scratchpad.add', p),
    update: (id, p) => inv('meetings.scratchpad.update', id, p),
    delete: id => inv('meetings.scratchpad.delete', id)
  },
  exportText: (id, mode) => inv('meetings.exportText', id, mode),
  exportFile: id => inv('meetings.exportFile', id),
  calendar: {
    listAccounts: () => inv('meetings.cal.listAccounts'),
    addAccount: payload => inv('meetings.cal.addAccount', payload),
    updateAccount: (id, patch) => inv('meetings.cal.updateAccount', id, patch),
    removeAccount: id => inv('meetings.cal.removeAccount', id),
    syncAll: () => inv('meetings.cal.syncAll'),
    syncAccount: id => inv('meetings.cal.syncAccount', id),
    getUpcoming: () => inv('meetings.cal.getUpcoming'),
    cancelOAuth: () => inv('meetings.cal.cancelOAuth'),
    openJoinUrl: url => inv('meetings.cal.openJoinUrl', url)
  },
  copyClipboard: text => { clipboard.writeText(String(text || '')); return true; },
  onEvent: fn => {
    const listener = (_, ev) => { try { fn(ev); } catch (e) { console.error(e); } };
    ipc.on('meetings:event', listener);
    return () => ipc.removeListener('meetings:event', listener);
  }
};
