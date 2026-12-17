'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const cp = require('child_process');
const crypto = require('crypto');
const { ipcMain, dialog } = require('electron');

const { DualTrackChunker } = require('./chunker');
const { MeetingDiarizer } = require('./diarizer');
const { MeetingDetectionTracker } = require('./detector-classifier');
const {
  GroqMeetingClient,
  normalizeLangCode,
  getLangName,
  guessTextLanguage,
  hasMixedLanguageMarkers,
  detectDominantLanguage
} = require('./groq-client');

function trimOverlapPrefix(prevText, nextText) {
  const prevRaw = String(prevText || '').trim();
  const nextRaw = String(nextText || '').trim();
  if (!prevRaw || !nextRaw) return nextRaw;
  const norm = w => w.toLowerCase().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
  const pWords = prevRaw.split(/\s+/).map(norm).filter(Boolean);
  const nOrig = nextRaw.split(/\s+/);
  const nWords = nOrig.map(norm);
  const maxK = Math.min(6, pWords.length, nWords.length);
  for (let k = maxK; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      if (!nWords[i] || pWords[pWords.length - k + i] !== nWords[i]) {
        match = false;
        break;
      }
    }
    if (match && (k >= 2 || (nWords[0] && nWords[0].length >= 5))) {
      return nOrig.slice(k).join(' ').replace(/^[,;:\-–—\s]+/, '').trim();
    }
  }
  return nextRaw;
}
const {
  MeetingStore,
  createMeetingId,
  exportFullMarkdown,
  exportSummaryMarkdown,
  exportTranscriptMarkdown
} = require('./store');
const { FloatingMeetingWindow } = require('./floating-window');
const { CalendarManager } = require('./calendar-manager');
const { VoiceprintStore } = require('./voiceprints');
const { MeetingAudioRecorder } = require('./audio-recorder');
const { TRANSCRIPT_EXTS, AUDIO_EXTS, importTranscriptFile, parsePcmWavTo16kMono, buildMeetingFromParsedTurns } = require('./importer');

class MeetingCoordinator {
  constructor(opts = {}) {
    this.getMainWindow = opts.getMainWindow || (() => null);
    this.showMainWindow = opts.showMainWindow || (() => {});
    this.onTrayUpdate = opts.onTrayUpdate || (() => {});
    this.voxaDir = opts.voxaDir || path.join(os.homedir(), '.voxa');
    this.helperDir = path.join(this.voxaDir, 'helpers');
    this.store = new MeetingStore(opts.meetingsDir || path.join(this.voxaDir, 'meetings'));

    this.cfg = {
      engine: 'groq',
      groqKey: '',
      localCmd: '',
      lang: 'auto',
      mic: '',
      meetingDetect: 'prompt',          // 'prompt' | 'auto' | 'manual'
      meetingMeName: 'Me',
      meetingFloat: true,
      meetingHideFromShare: true,
      meetingBleedSuppress: true,
      meetingAutoSummarize: true,
      meetingOutputLang: 'auto',        // 'auto' | 'en' | 'pt' | 'es' | 'fr' | 'de' | 'original'
      meetingSummaryTemplate: 'executive',
      meetingCustomTemplate: '',
      meetingSaveAudio: false,
      whisperMode: false,
      meetingRenderDevice: ''
    };
    this.dict = [];

    this.groq = new GroqMeetingClient({
      getConfig: () => this.cfg,
      onUsage: secs => this._emitRenderer('usage', { secs, t: Date.now() }),
      onStatus: msg => this._emitStatus(msg)
    });

    this.floating = new FloatingMeetingWindow({
      enabled: true,
      hideFromShare: true,
      onAction: (name, data) => this._handleFloatAction(name, data)
    });

    this.calendars = new CalendarManager({
      voxaDir: this.voxaDir,
      ensureHelperScript: name => this._ensureHelperScript(name),
      getMeName: () => this.cfg.meetingMeName || 'Me',
      onUpdated: payload => this._emitRenderer('calendar_updated', payload),
      onCalendarPrompt: ev => this._onCalendarStartPrompt(ev)
    });

    this.voiceprints = new VoiceprintStore(this.voxaDir);
    this.scratchpadPath = path.join(this.voxaDir, 'scratchpad.json');
    this._scratchQueue = Promise.resolve();
    this._lastCtxAt = 0;
    this._lastCtx = { processName: '', windowTitle: '' };

    this.detectorProc = null;
    this.detectorTracker = new MeetingDetectionTracker();
    this.pendingPrompt = null;

    // Active recording state
    this.session = null;
    this._startPromise = null;
    this._meetingLocks = new Map();
    this._summarizingIds = new Set();
    this._saveTimer = null;
    this._tickTimer = null;
    this._ipcRegistered = false;
  }

  /**
   * Per-meeting mutex serializing read-modify-write and delete operations on the same ID.
   */
  _runMeetingOp(id, fn) {
    const prev = this._meetingLocks.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this._meetingLocks.set(id, next);
    const clear = () => {
      if (this._meetingLocks.get(id) === next) this._meetingLocks.delete(id);
    };
    next.then(clear, clear);
    return next;
  }

  _canUseGroq() {
    const engine = this.cfg.engine || 'groq';
    return engine === 'groq' && /^[A-Za-z0-9_\-]{20,}$/.test(String(this.cfg.groqKey || '').trim());
  }

  _assertEngineReady() {
    const engine = this.cfg.engine || 'groq';
    if (engine === 'groq') {
      if (!/^[A-Za-z0-9_\-]{20,}$/.test(String(this.cfg.groqKey || '').trim())) {
        throw new Error('Add a valid Groq API key in Settings before recording a meeting.');
      }
      return;
    }
    if (engine === 'local') {
      if (!String(this.cfg.localCmd || '').trim()) {
        throw new Error('Configure a Local Whisper command in Settings before recording a meeting.');
      }
      return;
    }
    throw new Error(`Speech engine "${engine}" cannot record meetings. Switch to Groq or Local Whisper in Settings.`);
  }

  hasActiveWork() {
    return Boolean(this.session);
  }

  _recomputeSpeakerCounts(meeting, diarizer) {
    const counts = {};
    for (const seg of meeting.segments || []) {
      counts[seg.speakerId] = (counts[seg.speakerId] || 0) + 1;
    }
    for (const sp of Object.values(meeting.speakers || {})) {
      sp.segmentCount = counts[sp.id] || 0;
    }
    if (diarizer) {
      for (const sp of Object.values(diarizer.speakers || {})) {
        sp.segmentCount = counts[sp.id] || 0;
      }
    }
  }

  init() {
    this._loadConfigFromDisk();
    this.voiceprints.load();
    this._deployMcpServerScript();
    this._recoverInterruptedMeetings().catch(() => {});
    this._registerIpc();
    this._syncDetector();
    this.calendars.start();
  }

  _deployMcpServerScript() {
    try {
      const mcpDir = path.join(this.voxaDir, 'mcp');
      fs.mkdirSync(mcpDir, { recursive: true });
      const src = path.join(__dirname, 'mcp-server.js');
      const dst = path.join(mcpDir, 'voxa-mcp.js');
      const content = fs.readFileSync(src, 'utf8');
      let existing = '';
      try { existing = fs.readFileSync(dst, 'utf8'); } catch {}
      if (existing !== content) fs.writeFileSync(dst, content, 'utf8');
    } catch {}
  }

  getMcpConfig() {
    this._deployMcpServerScript();
    const scriptPath = path.join(this.voxaDir, 'mcp', 'voxa-mcp.js');
    const configObj = {
      mcpServers: {
        voxa: {
          command: 'node',
          args: [scriptPath]
        }
      }
    };
    return {
      scriptPath,
      command: `node "${scriptPath}"`,
      configJson: JSON.stringify(configObj, null, 2)
    };
  }

  async _recoverInterruptedMeetings() {
    const idx = await this.store.readIndex();
    for (const item of idx) {
      if (item.status === 'recording' || item.status === 'summarizing') {
        try {
          let changed = false;
          const updated = await this._applyToFreshMeeting(item.id, (fresh, activeSess) => {
            if (activeSess || this._summarizingIds.has(fresh.id)) return false;
            if (fresh.status !== 'recording' && fresh.status !== 'summarizing') return false;
            fresh.status = 'ready';
            if (!fresh.endedAt) fresh.endedAt = Date.now();
            changed = true;
            return true;
          });
          if (changed && updated) {
            this._emitRenderer('meeting_updated', { meeting: updated });
          }
        } catch {}
      }
    }
  }

  _loadConfigFromDisk() {
    try {
      const raw = fs.readFileSync(path.join(this.voxaDir, 'voxa-data.json'), 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed?.cfg) this.cfg = { ...this.cfg, ...parsed.cfg };
      if (Array.isArray(parsed?.dict)) this.dict = parsed.dict;
      this.floating.setOptions({
        enabled: this.cfg.meetingFloat !== false,
        hideFromShare: this.cfg.meetingHideFromShare !== false
      });
    } catch {}
  }

  _ensureHelperScript(name) {
    const src = path.join(__dirname, name);
    const dst = path.join(this.helperDir, name);
    fs.mkdirSync(this.helperDir, { recursive: true });
    const content = fs.readFileSync(src, 'utf8');
    let existing = null;
    try { existing = fs.readFileSync(dst, 'utf8'); } catch {}
    if (existing !== content) {
      fs.writeFileSync(dst, content, 'utf8');
    }
    return dst;
  }

  _emitRenderer(type, payload = {}) {
    const win = this.getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('meetings:event', { type, ...payload });
    }
  }

  _emitStatus(message) {
    this._emitRenderer('status', {
      message,
      meetingId: this.session?.meeting?.id || null
    });
  }

  getActiveState() {
    if (!this.session) {
      return {
        active: false,
        paused: false,
        meetingId: null,
        elapsedSec: 0,
        pendingChunks: 0,
        pendingPrompt: this.pendingPrompt
      };
    }
    return {
      active: true,
      paused: this.session.paused,
      meetingId: this.session.meeting.id,
      title: this.session.meeting.title,
      app: this.session.meeting.app,
      elapsedSec: this._getElapsedSec(),
      pendingChunks: this.session.pendingChunks,
      captureDevices: this.session.captureDevices,
      pendingPrompt: null
    };
  }

  _getElapsedSec() {
    if (!this.session) return 0;
    const base = this.session.accumulatedSec;
    if (this.session.paused || !this.session.resumedAt) return base;
    return base + (Date.now() - this.session.resumedAt) / 1000;
  }

  /* ---------- Auto-Detection ---------- */

  _syncDetector() {
    if (process.platform !== 'win32') return;
    const mode = this.cfg.meetingDetect || 'prompt';
    if (mode === 'manual') {
      this._stopDetector();
      if (this.pendingPrompt) {
        this.pendingPrompt = null;
        if (!this.session) this.floating.hide();
      }
      return;
    }
    if (this.detectorProc) return;

    try {
      const scriptPath = this._ensureHelperScript('detector.ps1');
      const p = cp.spawn('powershell', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-IntervalMs', '4000'
      ], { windowsHide: true });
      this.detectorProc = p;
      let buf = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const snap = JSON.parse(line);
            if (snap.type === 'scan') this._onDetectorScan(snap);
          } catch {}
        }
      });
      p.on('exit', () => {
        if (this.detectorProc === p) this.detectorProc = null;
      });
      p.on('error', () => {
        if (this.detectorProc === p) this.detectorProc = null;
      });
    } catch (err) {
      this._emitStatus('Meeting detector could not start: ' + err.message);
    }
  }

  _stopDetector() {
    if (this.detectorProc) {
      const p = this.detectorProc;
      this.detectorProc = null;
      try { p.kill(); } catch {}
    }
  }

  _onCalendarStartPrompt(ev) {
    if (this.session || this.pendingPrompt) return;
    if ((this.cfg.meetingDetect || 'prompt') === 'manual') return;
    const promptObj = {
      app: ev.appHint || ev.accountLabel || 'Calendar',
      title: ev.title,
      sessionKey: `cal::${ev.id}`,
      participants: ev.participants || [],
      calendarEventId: ev.id,
      calendarAccount: ev.accountLabel || '',
      joinUrl: ev.joinUrl || ''
    };
    this.pendingPrompt = promptObj;
    this.floating.update({
      mode: 'prompt',
      app: promptObj.app,
      title: promptObj.title,
      sessionKey: promptObj.sessionKey
    });
    this._emitRenderer('detected', { meeting: promptObj });
  }

  _onDetectorScan(snap) {
    const ev = this.detectorTracker.update(snap);
    if (!ev) return;

    if (ev.type === 'detected') {
      if (this.session) return; // already recording
      const matchedCal = this.calendars.findMatchingEvent({
        app: ev.meeting.app,
        windowTitle: ev.meeting.title
      });
      const enriched = matchedCal
        ? {
            ...ev.meeting,
            title: matchedCal.title || ev.meeting.title,
            participants: matchedCal.participants || [],
            calendarEventId: matchedCal.id,
            calendarAccount: matchedCal.accountLabel || ''
          }
        : ev.meeting;
      const mode = this.cfg.meetingDetect || 'prompt';
      if (mode === 'auto') {
        this.startMeeting({
          title: enriched.title,
          app: enriched.app,
          participants: enriched.participants,
          calendarEventId: enriched.calendarEventId,
          calendarAccount: enriched.calendarAccount,
          detectedSessionKey: enriched.sessionKey
        }).catch(err => this._emitStatus('Auto-record failed: ' + err.message));
      } else if (mode === 'prompt') {
        this.pendingPrompt = enriched;
        this.floating.update({
          mode: 'prompt',
          app: enriched.app,
          title: enriched.title,
          sessionKey: enriched.sessionKey
        });
        this._emitRenderer('detected', { meeting: enriched });
      }
    } else if (ev.type === 'ended') {
      if (this.pendingPrompt && this.pendingPrompt.sessionKey === ev.meeting.sessionKey) {
        this.pendingPrompt = null;
        if (!this.session) this.floating.hide();
        this._emitRenderer('prompt_cleared', {});
      } else if (this.session && this.session.detectedSessionKey === ev.meeting.sessionKey && !this.session.callEndIgnored) {
        this.session.callEndedBanner = true;
        this.floating.update({
          mode: 'call_ended',
          meetingId: this.session.meeting.id
        });
        this._emitRenderer('call_ended_hint', { meetingId: this.session.meeting.id, app: ev.meeting.app });
      }
    }
  }

  _handleFloatAction(name, data) {
    if (name === 'accept_prompt') {
      const pending = this.pendingPrompt;
      this.pendingPrompt = null;
      const src = (pending && (!data?.sessionKey || pending.sessionKey === data.sessionKey)) ? pending : (data || {});
      this.startMeeting({
        title: src.title || data?.title || src.app || data?.app || 'Meeting',
        app: src.app || data?.app || '',
        participants: src.participants || [],
        calendarEventId: src.calendarEventId || '',
        calendarAccount: src.calendarAccount || '',
        detectedSessionKey: src.sessionKey || data?.sessionKey || null
      }).catch(err => this._emitStatus('Could not start recording: ' + err.message));
    } else if (name === 'dismiss_prompt') {
      const prevCalId = this.pendingPrompt?.calendarEventId;
      this.pendingPrompt = null;
      if (data?.sessionKey) {
        if (String(data.sessionKey).startsWith('cal::')) {
          this.calendars.dismissCalendarEvent(String(data.sessionKey).slice(5));
        } else {
          this.detectorTracker.dismiss(data.sessionKey);
        }
      }
      if (prevCalId) this.calendars.dismissCalendarEvent(prevCalId);
      if (!this.session) this.floating.hide();
      this._emitRenderer('prompt_cleared', {});
    } else if (name === 'pause') {
      this.pauseMeeting();
    } else if (name === 'resume') {
      this.resumeMeeting();
    } else if (name === 'stop') {
      this.stopMeeting().catch(err => this._emitStatus('Stop error: ' + err.message));
    } else if (name === 'keep_recording') {
      if (this.session) {
        this.session.callEndedBanner = false;
        this.session.callEndIgnored = true;
        this._pushFloatingRecordingState();
        this._emitRenderer('call_ended_cleared', { meetingId: this.session.meeting.id });
      }
    } else if (name === 'open_notes') {
      this.showMainWindow();
      this._emitRenderer('open_meeting', { meetingId: this.session?.meeting?.id || null });
    }
  }

  /* ---------- Live Recording Lifecycle ---------- */

  async startMeeting(opts = {}) {
    if (this._startPromise) {
      return this._startPromise;
    }
    if (this.session) {
      if (this.session.stopping) {
        throw new Error('Previous meeting is still finalizing — try again in a moment.');
      }
      return { ok: true, alreadyActive: true, meeting: this.session.meeting };
    }
    if (process.platform !== 'win32') {
      throw new Error('Dual-channel WASAPI meeting capture is currently supported on Windows.');
    }
    this._assertEngineReady();

    this._startPromise = this._startMeetingInternal(opts).finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _startMeetingInternal(opts = {}) {
    const now = new Date();
    const id = createMeetingId(now);
    const matchedCal = (!opts.calendarEventId && (!opts.title?.trim() || !(opts.participants && opts.participants.length)))
      ? this.calendars.findMatchingEvent({ app: opts.app || '', windowTitle: opts.title || '', nowMs: now.getTime() })
      : null;

    const resolvedTitle = opts.title?.trim() || matchedCal?.title || '';
    const defaultTitle = resolvedTitle || `Meeting · ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
    const hasCustomTitle = Boolean(resolvedTitle);
    const rawParticipants = Array.isArray(opts.participants) && opts.participants.length
      ? opts.participants
      : (matchedCal?.participants || []);
    const cleanParticipants = [...new Set(rawParticipants.map(p => String(p || '').trim()).filter(Boolean))];

    const diarizer = new MeetingDiarizer({
      meName: this.cfg.meetingMeName || 'Me',
      voiceprintStore: this.voiceprints,
      participants: cleanParticipants
    });
    const chunker = new DualTrackChunker({
      bleedSuppression: this.cfg.meetingBleedSuppress !== false,
      micThreshold: this.cfg.whisperMode ? 0.0045 : 0.012
    });
    let audioRecorder = null;
    if (this.cfg.meetingSaveAudio) {
      try {
        audioRecorder = new MeetingAudioRecorder(path.join(this.store.baseDir, `${id}.wav`));
        audioRecorder.open();
      } catch {
        audioRecorder = null;
      }
    }

    const meeting = {
      id,
      title: defaultTitle,
      hasCustomTitle,
      app: opts.app || matchedCal?.appHint || '',
      calendarEventId: opts.calendarEventId || matchedCal?.id || '',
      calendarAccount: opts.calendarAccount || matchedCal?.accountLabel || '',
      createdAt: now.getTime(),
      endedAt: null,
      durationSec: 0,
      status: 'recording',
      participants: cleanParticipants,
      speakers: diarizer.getSpeakers(),
      segments: [],
      notes: opts.notes || '',
      summary: null,
      qa: []
    };

    const token = crypto.randomBytes(16).toString('hex');
    const tcpServer = net.createServer();

    const session = {
      meeting,
      diarizer,
      chunker,
      audioRecorder,
      tcpServer,
      socket: null,
      proc: null,
      paused: false,
      accumulatedSec: 0,
      resumedAt: Date.now(),
      pendingChunks: 0,
      chunkQueue: [],
      activeWorkers: 0,
      drainWaiters: [],
      drainPromise: null,
      segSeq: 0,
      lastLevels: { micLevel: 0, sysLevel: 0, micActive: false, sysActive: false },
      captureDevices: {},
      detectedSessionKey: opts.detectedSessionKey || null,
      callEndedBanner: false,
      callEndIgnored: false,
      stopping: false
    };

    const rollback = async () => {
      clearInterval(this._tickTimer); this._tickTimer = null;
      clearInterval(this._saveTimer); this._saveTimer = null;
      try { session.proc?.kill(); } catch {}
      try { session.socket?.destroy(); } catch {}
      try { session.tcpServer?.close(); } catch {}
      try { session.audioRecorder?.close(); } catch {}
      if (this.session === session) this.session = null;
      this.floating.hide();
      this.onTrayUpdate(false);
    };

    try {
      // Prepare helper script BEFORE creating meeting record or listening
      const scriptPath = this._ensureHelperScript('capture.ps1');
      await this.store.saveMeeting(meeting);
      this.pendingPrompt = null;
      this.session = session;

      // Bind chunker events
      chunker.on('chunk', chunk => this._onSpeechChunk(session, chunk));
      chunker.on('levels', lv => {
        if (this.session !== session || session.paused || session.stopping) return;
        session.lastLevels = lv;
        this._emitRenderer('levels', {
          meetingId: meeting.id,
          ...lv,
          elapsedSec: this._getElapsedSec(),
          pendingChunks: session.pendingChunks
        });
        if (!session.callEndedBanner) {
          this._pushFloatingRecordingState();
        }
      });

      // Listen on local loopback ephemeral port
      const port = await new Promise((resolve, reject) => {
        tcpServer.once('error', reject);
        tcpServer.listen(0, '127.0.0.1', () => resolve(tcpServer.address().port));
      });

      // Guard against stopMeeting() / stopForQuit() firing while listen() was awaiting
      if (this.session !== session || session.stopping) {
        await rollback();
        return { ok: false, canceled: true };
      }

      tcpServer.on('error', err => {
        if (this.session === session && !session.stopping) {
          this._emitStatus('Audio stream error: ' + err.message);
        }
      });

      const tokenBuf = Buffer.from(token, 'ascii');
      let preAuthCount = 0;

      tcpServer.on('connection', sock => {
        if (session.socket || session.stopping || preAuthCount >= 4) {
          sock.destroy();
          return;
        }
        preAuthCount++;
        let authed = false;
        let preAuthReleased = false;
        const releasePreAuth = () => {
          if (!preAuthReleased) {
            preAuthReleased = true;
            preAuthCount = Math.max(0, preAuthCount - 1);
          }
        };
        let headBuf = Buffer.alloc(0);

        // Pre-auth idle timeout (prevents local Slowloris / port-scanner deadlock)
        sock.setTimeout(3000, () => {
          if (!authed) sock.destroy();
        });

        sock.on('close', releasePreAuth);
        sock.on('error', () => { releasePreAuth(); });

        sock.on('data', data => {
          if (session.stopping) return;
          // Always process the auth line first even if paused before packet 1
          if (!authed) {
            headBuf = Buffer.concat([headBuf, data]);
            const nl = headBuf.indexOf(10);
            if ((nl < 0 && headBuf.length > 128) || nl > 128) {
              sock.destroy();
              return;
            }
            if (nl < 0) return;

            const gotStr = headBuf.subarray(0, nl).toString('ascii').trim();
            const gotBuf = Buffer.from(gotStr, 'ascii');
            const valid = gotBuf.length === tokenBuf.length && crypto.timingSafeEqual(gotBuf, tokenBuf);
            if (!valid || session.socket || session.stopping) {
              sock.destroy();
              return;
            }
            authed = true;
            releasePreAuth();
            sock.setTimeout(0);
            session.socket = sock;
            // Close TCP listener immediately once capture.ps1 authenticates
            try { tcpServer.close(); } catch {}

            const rest = headBuf.subarray(nl + 1);
            headBuf = Buffer.alloc(0);
            if (rest.length && !session.paused) {
              session.audioRecorder?.appendStreamBytes(rest);
              session.chunker.pushStreamBytes(rest);
            }
            return;
          }
          if (session.paused) return;
          session.audioRecorder?.appendStreamBytes(data);
          session.chunker.pushStreamBytes(data);
        });
      });

      // Spawn WASAPI capture helper (pass token via stdin, colon-bind -Mic/-Render for leading-hyphen safety)
      const args = [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
        '-Port', String(port),
        `-Mic:${this.cfg.mic || 'default'}`,
        `-Render:${this.cfg.meetingRenderDevice || 'default'}`
      ];
      const proc = cp.spawn('powershell', args, { windowsHide: true });
      session.proc = proc;
      try { proc.stdin.write(`AUTH:${token}\n`); } catch {}

      let outBuf = '';
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', data => {
        outBuf += data;
        let idx;
        while ((idx = outBuf.indexOf('\n')) >= 0) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'track_ready') {
              session.captureDevices[ev.track] = ev.device;
              this._emitRenderer('capture_info', {
                meetingId: meeting.id,
                devices: session.captureDevices
              });
            } else if (ev.type === 'warn') {
              this._emitStatus(`Audio (${ev.track}): ${ev.message}`);
            }
          } catch {}
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', errText => {
        const msg = errText.trim();
        if (msg) this._emitStatus('Capture helper: ' + msg.slice(0, 180));
      });
      proc.on('error', err => {
        if (this.session === session && !session.stopping) {
          this._emitStatus('Capture helper failed to start: ' + err.message);
          this.stopMeeting().catch(() => {});
        }
      });
      proc.on('exit', code => {
        if (this.session === session && !session.stopping) {
          this._emitStatus(`Audio capture stopped unexpectedly (code ${code}). Saving meeting…`);
          this.stopMeeting().catch(() => {});
        }
      });

      // Periodic timer tick (keeps elapsed display smooth even during pure silence)
      this._tickTimer = setInterval(() => {
        if (this.session !== session || session.stopping) return;
        if (!session.paused) {
          session.meeting.durationSec = Math.round(this._getElapsedSec());
          if (!session.callEndedBanner) this._pushFloatingRecordingState();
        }
      }, 1000);

      // Periodic crash-safe auto-save every 5 seconds
      this._saveTimer = setInterval(() => {
        if (this.session === session && !session.stopping) {
          session.meeting.durationSec = Math.round(this._getElapsedSec());
          this.store.saveMeeting(session.meeting).catch(err => {
            this._emitStatus('Auto-save failed: ' + err.message);
          });
        }
      }, 5000);

      this._pushFloatingRecordingState();
      this.onTrayUpdate(true);
      this._emitRenderer('started', { meeting });
      return { ok: true, meeting };
    } catch (err) {
      await rollback();
      await this.store.deleteMeeting(id).catch(() => {});
      throw err;
    }
  }

  _pushFloatingRecordingState() {
    if (!this.session || this.session.stopping) return;
    this.floating.update({
      mode: this.session.paused ? 'paused' : 'recording',
      meetingId: this.session.meeting.id,
      elapsedSec: this._getElapsedSec(),
      micLevel: this.session.paused ? 0 : (this.session.lastLevels?.micLevel || 0),
      sysLevel: this.session.paused ? 0 : (this.session.lastLevels?.sysLevel || 0)
    });
  }

  pauseMeeting() {
    if (!this.session || this.session.paused || this.session.stopping) return { ok: false };
    this.session.accumulatedSec = this._getElapsedSec();
    this.session.resumedAt = null;
    this.session.paused = true;
    this.session.chunker.flush();
    try { this.session.proc?.stdin?.write('PAUSE\n'); } catch {}
    this._pushFloatingRecordingState();
    this._emitRenderer('paused', { meetingId: this.session.meeting.id, elapsedSec: this.session.accumulatedSec });
    return { ok: true };
  }

  resumeMeeting() {
    if (!this.session || !this.session.paused || this.session.stopping) return { ok: false };
    this.session.paused = false;
    this.session.resumedAt = Date.now();
    try { this.session.proc?.stdin?.write('RESUME\n'); } catch {}
    this._pushFloatingRecordingState();
    this._emitRenderer('resumed', { meetingId: this.session.meeting.id, elapsedSec: this.session.accumulatedSec });
    return { ok: true };
  }

  _buildWhisperPrompt(meeting) {
    // Pass ONLY glossary proper nouns + participant names — NEVER prior transcript sentences,
    // which poison Whisper's language auto-detection in multilingual meetings and trigger repetition loops.
    const terms = (this.dict || []).map(d => d.to).filter(Boolean).join(', ');
    const participants = (meeting.participants || []).join(', ');
    return [terms, participants].filter(Boolean).join(', ').replace(/[\r\n]+/g, ' ').slice(0, 240);
  }

  _resolveMeetingTargetLang(segments, explicitLang = null) {
    if (explicitLang !== null && explicitLang !== undefined) {
      const ex = String(explicitLang).trim().toLowerCase();
      if (ex === 'original') return '';
      const normEx = normalizeLangCode(ex);
      if (normEx) return normEx;
    }
    const mode = String(this.cfg.meetingOutputLang || 'auto').trim().toLowerCase();
    if (mode === 'original') return '';
    const normMode = normalizeLangCode(mode);
    if (normMode) return normMode;
    // 'auto' mode: use explicit speech language if set, else dominant language across meeting
    const speechLang = normalizeLangCode(this.cfg.lang);
    if (speechLang) return speechLang;
    return detectDominantLanguage(segments, '');
  }

  _segmentNeedsTranslation(seg, targetLang, includeUnknownShort = false) {
    const target = normalizeLangCode(targetLang);
    if (!target) return false;
    const rawText = String(seg.originalText || seg.text || '').trim();
    if (!rawText) return false;
    // Already translated to this exact target language
    if (seg.translatedTo && normalizeLangCode(seg.translatedTo) === target) return false;
    const srcLang = normalizeLangCode(seg.sourceLanguage || seg.language) || guessTextLanguage(rawText);
    if (srcLang && srcLang !== target) return true;
    if (hasMixedLanguageMarkers(rawText, target)) return true;
    if (!srcLang && target === 'en' && /[äöüßçãõáàâéêíóôúñ]/i.test(rawText)) return true;
    if (!srcLang && includeUnknownShort && rawText.length >= 4) return true;
    // If segment was previously translated to a DIFFERENT language, re-check against original
    if (seg.originalText && seg.translatedTo && normalizeLangCode(seg.translatedTo) !== target) return true;
    return false;
  }

  _coalesceChunks(prev, next) {
    const gapSec = Math.max(0, next.startSec - prev.endSec);
    const totalSpan = next.endSec - prev.startSec;
    if (prev.track !== next.track || totalSpan > 25.0 || gapSec > 10.0) return null;
    const gapSamples = Math.round(gapSec * 16000);
    const combinedLen = prev.pcm.length + gapSamples + next.pcm.length;
    if (combinedLen > 25 * 16000) return null;
    const pcm = new Int16Array(combinedLen);
    pcm.set(prev.pcm, 0);
    pcm.set(next.pcm, prev.pcm.length + gapSamples);
    return {
      ...prev,
      endSec: next.endSec,
      durationSec: combinedLen / 16000,
      speechSec: (prev.speechSec || 0) + (next.speechSec || 0),
      rms: Math.max(prev.rms || 0, next.rms || 0),
      peakRms: Math.max(prev.peakRms || 0, next.peakRms || 0),
      pcm
    };
  }

  _updateQueueCount(session) {
    session.pendingChunks = session.chunkQueue.length + session.activeWorkers;
    this._emitRenderer('queue', { meetingId: session.meeting.id, pendingChunks: session.pendingChunks });
    if (session.pendingChunks === 0 && session.drainWaiters.length) {
      const waiters = session.drainWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  _waitChunksDrained(session) {
    if (session.chunkQueue.length === 0 && session.activeWorkers === 0) {
      return Promise.resolve();
    }
    return new Promise(res => session.drainWaiters.push(res));
  }

  _onSpeechChunk(session, chunk) {
    if (this.session !== session) return;

    // Coalesce with the latest waiting chunk of the same track (up to 25s) so sustained
    // rapid-fire back-and-forth exchanges never exceed Groq's 18 RPM cap or drop speech
    let merged = false;
    for (let i = session.chunkQueue.length - 1; i >= 0; i--) {
      if (session.chunkQueue[i].track === chunk.track) {
        const combined = this._coalesceChunks(session.chunkQueue[i], chunk);
        if (combined) {
          session.chunkQueue[i] = combined;
          merged = true;
        }
        break;
      }
    }

    if (!merged) {
      if (session.chunkQueue.length >= 48) {
        this._emitStatus('Transcription queue is backed up — dropping oldest queued chunk.');
        session.chunkQueue.shift();
      }
      session.chunkQueue.push(chunk);
    }

    this._updateQueueCount(session);
    this._pumpChunkQueue(session);
  }

  _pumpChunkQueue(session) {
    if (this.session !== session) return;
    const maxWorkers = this.groq.maxConcurrency || 2;
    while (this.session === session && session.activeWorkers < maxWorkers && session.chunkQueue.length > 0) {
      const chunk = session.chunkQueue.shift();
      session.activeWorkers++;
      this._updateQueueCount(session);

      (async () => {
        try {
          const prompt = this._buildWhisperPrompt(session.meeting);
          const res = await this.groq.transcribeChunk(chunk, { prompt });
          if (!res.segments || res.segments.length === 0) return;

          const attributed = session.diarizer.assignWhisperSegments(chunk, res.segments);
          if (!attributed.length) return;

          const chunkLang = normalizeLangCode(res.language);
          const added = [];
          for (const seg of attributed) {
            // Trim duplicated boundary words caused by hard-split audio overlap
            let text = String(seg.text || '').trim();
            const prevSameTrack = [...session.meeting.segments, ...added]
              .filter(s => s.track === seg.track && s.endSec >= seg.startSec - 1.5 && s.startSec <= seg.startSec + 0.5)
              .sort((a, b) => b.endSec - a.endSec)[0];
            if (prevSameTrack && (prevSameTrack.originalText || prevSameTrack.text)) {
              text = trimOverlapPrefix(prevSameTrack.originalText || prevSameTrack.text, text);
            }
            if (!text) continue;

            const segLang = chunkLang || guessTextLanguage(text);
            const entry = {
              id: `seg_${++session.segSeq}`,
              speakerId: seg.speakerId,
              track: seg.track,
              startSec: Number(seg.startSec.toFixed(2)),
              endSec: Number(seg.endSec.toFixed(2)),
              text,
              language: segLang || undefined,
              sourceLanguage: segLang || undefined,
              ts: Date.now()
            };
            added.push(entry);
          }
          if (!added.length) return;

          // Live single-language translation for foreign or mixed-language turns (Groq engine only)
          if (this._canUseGroq() && String(this.cfg.meetingOutputLang || 'auto').toLowerCase() !== 'original') {
            const liveTarget = this._resolveMeetingTargetLang([...session.meeting.segments, ...added]);
            if (liveTarget) {
              const toTranslate = added.filter(e => this._segmentNeedsTranslation(e, liveTarget));
              if (toTranslate.length > 0) {
                try {
                  const tr = await this.groq.translateSegments({ segments: toTranslate, targetLang: liveTarget });
                  for (const e of toTranslate) {
                    const translated = tr.translations?.[e.id];
                    if (translated && translated.toLowerCase() !== e.text.toLowerCase()) {
                      e.originalText = e.text;
                      e.translatedFrom = e.sourceLanguage || guessTextLanguage(e.text) || 'auto';
                      e.translatedTo = liveTarget;
                      e.language = liveTarget;
                      e.text = translated;
                    }
                  }
                } catch {}
              }
            }
          }

          for (const entry of added) {
            session.meeting.segments.push(entry);
          }

          // Keep chronological order across mic & sys tracks
          session.meeting.segments.sort((a, b) => a.startSec - b.startSec);
          session.meeting.speakers = session.diarizer.getSpeakers();
          this._recomputeSpeakerCounts(session.meeting, session.diarizer);

          this._emitRenderer('segments', {
            meetingId: session.meeting.id,
            added,
            speakers: session.meeting.speakers
          });
        } catch (err) {
          this._emitStatus(`Transcription warning: ${err.message}`);
        } finally {
          session.activeWorkers--;
          this._updateQueueCount(session);
          this._pumpChunkQueue(session);
        }
      })();
    }
  }

  _stopCaptureAndDrain(session, waitTimeoutMs = 0) {
    if (session.drainPromise) {
      return waitTimeoutMs > 0
        ? Promise.race([session.drainPromise, new Promise(res => setTimeout(res, waitTimeoutMs))])
        : session.drainPromise;
    }

    const deadlineAt = waitTimeoutMs > 0 ? Date.now() + waitTimeoutMs : 0;

    const drain = (async () => {
      try {
        clearInterval(this._tickTimer); this._tickTimer = null;
        clearInterval(this._saveTimer); this._saveTimer = null;

        const finalDuration = Math.round(this._getElapsedSec());
        session.meeting.durationSec = finalDuration;
        session.meeting.endedAt = Date.now();

        // Stop capture helper gracefully
        if (session.proc) {
          const p = session.proc;
          try { p.stdin.write('STOP\n'); } catch {}
          const procWait = deadlineAt > 0
            ? Math.max(300, Math.min(2500, deadlineAt - Date.now() - 1200))
            : 2500;
          await Promise.race([
            new Promise(res => p.once('exit', res)),
            new Promise(res => setTimeout(() => { try { p.kill(); } catch {} res(); }, procWait))
          ]);
        }
        try { session.socket?.destroy(); } catch {}
        try { session.tcpServer?.close(); } catch {}
        const savedWav = session.audioRecorder ? session.audioRecorder.close() : '';
        if (savedWav) {
          session.meeting.audioFile = path.basename(savedWav);
        }

        // Flush any remaining speech tail BEFORE clearing session so _onSpeechChunk accepts it
        session.chunker.flush();

        this.floating.hide();
        this._emitRenderer('finishing', {
          meetingId: session.meeting.id,
          pendingChunks: session.pendingChunks
        });

        // Wait for queued + in-flight transcriptions within single shared deadline (leaving 800ms for atomic save)
        const drained = this._waitChunksDrained(session);
        if (deadlineAt > 0) {
          const remaining = Math.max(50, deadlineAt - Date.now() - 800);
          let timedOut = false;
          await Promise.race([
            drained,
            new Promise(res => setTimeout(() => { timedOut = true; res(); }, remaining))
          ]);
          if (timedOut) {
            session.chunkQueue.length = 0;
          }
        } else {
          await drained;
        }

        session.meeting.speakers = session.diarizer.getSpeakers();
        this._recomputeSpeakerCounts(session.meeting, session.diarizer);
        session.meeting.status = 'ready';

        // Clear session BEFORE final save finishes so no timed-out worker keeps pumping
        session.chunkQueue.length = 0;

        // Persist final flushed segments under per-meeting lock
        await this._runMeetingOp(session.meeting.id, () => this.store.saveMeeting(session.meeting));
      } catch (err) {
        this._emitStatus('Final meeting save failed: ' + err.message);
        throw err;
      } finally {
        session.chunkQueue.length = 0;
        if (this.session === session) this.session = null;
        this.onTrayUpdate(false);
      }
    })();

    session.drainPromise = drain;
    return waitTimeoutMs > 0
      ? Promise.race([drain, new Promise(res => setTimeout(res, waitTimeoutMs))])
      : drain;
  }

  async stopForQuit(timeoutMs = 7000) {
    if (!this.session) return;
    const session = this.session;
    session.stopping = true;
    await this._stopCaptureAndDrain(session, timeoutMs).catch(() => {});
  }

  async stopMeeting() {
    if (!this.session) return { ok: false };
    const session = this.session;
    if (session.stopping) {
      if (session.drainPromise) {
        await session.drainPromise;
      }
      return { ok: true, meeting: session.meeting };
    }
    session.stopping = true;

    try {
      await this._stopCaptureAndDrain(session, 0);
    } catch (err) {
      this._emitRenderer('stopped', { meeting: session.meeting, error: err.message, saveError: true });
      throw err;
    }
    const meetingId = session.meeting.id;

    let latest = session.meeting;
    let postStopError = '';
    let hadSaveError = false;
    try {
      latest = await this._readFreshIfExists(meetingId);
      if (!latest) {
        this._emitRenderer('stopped', { meeting: null });
        return { ok: true, meeting: null };
      }

      // Automatic AI speaker identification (only when Groq engine active)
      if (this._canUseGroq() && latest.segments.length >= 2) {
        try {
          const nameMap = await this.groq.inferSpeakerNames({
            segments: latest.segments,
            speakers: latest.speakers,
            participants: latest.participants,
            notes: latest.notes
          });
          const applied = [];
          const updated = await this._applyToFreshMeeting(meetingId, fresh => {
            const used = new Set(Object.values(fresh.speakers || {}).filter(s => s.customName).map(s => s.name.toLowerCase()));
            for (const [spId, rawName] of Object.entries(nameMap || {})) {
              const sp = fresh.speakers?.[spId];
              const clean = String(rawName || '').trim();
              if (!sp || sp.track === 'mic' || sp.customName || !clean || clean.length > 48 || /^speaker\s*\d+$/i.test(clean) || used.has(clean.toLowerCase())) continue;
              applied.push({ speakerId: spId, oldName: sp.name, newName: clean });
              sp.name = clean;
              used.add(clean.toLowerCase());
            }
            return applied.length > 0;
          });
          if (!updated) {
            this._emitRenderer('stopped', { meeting: null });
            return { ok: true, meeting: null };
          }
          latest = updated;
          if (applied.length) {
            this._emitRenderer('speakers_updated', { meetingId, speakers: latest.speakers, applied });
          }
        } catch {}
      }

      // Post-stop single-language normalization pass (unifies early mismatched turns or code-switching before summarizing)
      if (this._canUseGroq() && String(this.cfg.meetingOutputLang || 'auto').toLowerCase() !== 'original' && latest.segments.length > 0) {
        try {
          const unified = await this._unifyMeetingLanguageInternal(meetingId, latest, null, false);
          if (unified === null) {
            this._emitRenderer('stopped', { meeting: null });
            return { ok: true, meeting: null };
          }
          if (unified && unified.meeting) {
            latest = unified.meeting;
            if (unified.translatedCount > 0) {
              this._emitRenderer('meeting_updated', { meeting: latest });
            }
          }
        } catch {}
      }

      // Re-check engine right before automatic summary (user may have switched to Local during speaker ID / translation)
      const hasContent = latest.segments.length > 0 || (latest.notes || '').trim().length > 0;
      if (this._canUseGroq() && hasContent && this.cfg.meetingAutoSummarize !== false) {
        this._summarizingIds.add(meetingId);
        try {
          const marked = await this._applyToFreshMeeting(meetingId, fresh => {
            fresh.status = 'summarizing';
            return true;
          });
          if (!marked) {
            this._emitRenderer('stopped', { meeting: null });
            return { ok: true, meeting: null };
          }
          latest = marked;
          this._emitRenderer('summarizing', { meetingId });
          try {
            const outputLanguage = this._resolveMeetingTargetLang(latest.segments);
            const summary = await this.groq.generateSummary({
              ...latest,
              outputLanguage,
              template: this.cfg.meetingSummaryTemplate || 'executive',
              customTemplatePrompt: this.cfg.meetingCustomTemplate || ''
            });
            try {
              const saved = await this._applyToFreshMeeting(meetingId, fresh => {
                fresh.summary = summary;
                if (!fresh.hasCustomTitle && summary.suggestedTitle) {
                  fresh.title = summary.suggestedTitle;
                }
                fresh.status = 'ready';
                return true;
              });
              latest = saved; // null if deleted while summarizing
            } catch (saveErr) {
              hadSaveError = true;
              postStopError = 'Summary save failed: ' + saveErr.message;
              const fallback = await this._applyToFreshMeeting(meetingId, fresh => {
                fresh.status = 'ready';
                return true;
              }).catch(() => ({ ...latest, summary, status: 'ready' }));
              latest = fallback ? { ...fallback, status: 'ready' } : null;
              this._emitStatus(postStopError);
            }
          } catch (aiErr) {
            postStopError = 'Summary could not be generated: ' + aiErr.message;
            const saved = await this._applyToFreshMeeting(meetingId, fresh => {
              fresh.status = 'ready';
              return true;
            }).catch(() => ({ ...latest, status: 'ready' }));
            latest = saved ? { ...saved, status: 'ready' } : null;
            this._emitStatus(postStopError);
          }
        } finally {
          this._summarizingIds.delete(meetingId);
        }
      }
    } catch (err) {
      hadSaveError = true;
      postStopError = err.message;
      const safeLatest = latest ? { ...latest, status: 'ready' } : null;
      this._emitStatus('Post-meeting save error: ' + err.message);
      this._emitRenderer('stopped', { meeting: safeLatest, error: postStopError, saveError: true });
      throw err;
    }

    this._emitRenderer('stopped', {
      meeting: latest,
      error: postStopError || undefined,
      saveError: hadSaveError || undefined
    });
    return { ok: true, meeting: latest };
  }

  /* ---------- Meeting Operations (Post & Live) ---------- */

  async _getMutableMeeting(id) {
    if (this.session && this.session.meeting.id === id) {
      return { meeting: this.session.meeting, isActive: true };
    }
    const meeting = await this.store.getMeeting(id);
    return { meeting, isActive: false };
  }

  async _readFreshIfExists(id) {
    if (this.session && this.session.meeting.id === id) {
      return this.session.meeting;
    }
    try {
      return await this.store.getMeeting(id);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * Serialized per-meeting read-modify-write. Re-reads latest record inside the lock,
   * applies a delta mutator, and saves atomically. Returns null if deleted.
   */
  _applyToFreshMeeting(id, mutator) {
    return this._runMeetingOp(id, async () => {
      const fresh = await this._readFreshIfExists(id);
      if (!fresh) return null;
      const isActive = Boolean(this.session && this.session.meeting.id === id);
      const changed = mutator(fresh, isActive ? this.session : null);
      if (changed !== false) {
        await this.store.saveMeeting(fresh);
      }
      return fresh;
    });
  }

  deleteMeeting(id) {
    return this._runMeetingOp(id, async () => {
      if (this.session && this.session.meeting.id === id) {
        throw new Error('Stop recording this meeting before deleting it.');
      }
      return this.store.deleteMeeting(id);
    });
  }

  async updateMeetingMeta(id, patch) {
    const meeting = await this._applyToFreshMeeting(id, fresh => {
      if (typeof patch.title === 'string' && patch.title.trim()) {
        fresh.title = patch.title.trim().slice(0, 120);
        fresh.hasCustomTitle = true;
      }
      if (typeof patch.notes === 'string') {
        fresh.notes = patch.notes;
      }
      if (Array.isArray(patch.participants)) {
        fresh.participants = [...new Set(patch.participants.map(p => String(p || '').trim()).filter(Boolean))];
      }
      return true;
    });
    if (!meeting) throw new Error('Meeting no longer exists');
    this._emitRenderer('meeting_updated', { meeting });
    return meeting;
  }

  async renameSpeaker(id, speakerId, newName) {
    const clean = String(newName || '').trim().slice(0, 64);
    if (!clean) throw new Error('Speaker name cannot be empty');
    let centroidToEnroll = null;
    let centroidWeight = 2;
    const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
      if (!fresh.speakers?.[speakerId]) throw new Error('Speaker not found');
      if (activeSess) {
        activeSess.diarizer.renameSpeaker(speakerId, clean, true);
        fresh.speakers = activeSess.diarizer.getSpeakers();
        this._recomputeSpeakerCounts(fresh, activeSess.diarizer);
        if (fresh.speakers[speakerId].track !== 'mic') {
          centroidToEnroll = activeSess.diarizer.getCentroid(speakerId);
          centroidWeight = fresh.speakers[speakerId].centroidWeight || 2;
        }
      } else {
        fresh.speakers[speakerId].name = clean;
        fresh.speakers[speakerId].customName = true;
        if (fresh.speakers[speakerId].track !== 'mic' && Array.isArray(fresh.speakers[speakerId].centroid)) {
          centroidToEnroll = fresh.speakers[speakerId].centroid;
          centroidWeight = fresh.speakers[speakerId].centroidWeight || 2;
        }
      }
      return true;
    });
    if (!meeting) throw new Error('Meeting no longer exists');
    if (centroidToEnroll) {
      this.voiceprints.enroll(clean, centroidToEnroll, centroidWeight).catch(() => {});
    }
    this._emitRenderer('speakers_updated', { meetingId: id, speakers: meeting.speakers });
    return meeting;
  }

  async reassignSegmentSpeaker(id, segmentId, targetSpeakerId) {
    const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
      const seg = (fresh.segments || []).find(s => s.id === segmentId);
      if (!seg) throw new Error('Segment not found');
      if (!fresh.speakers?.[targetSpeakerId]) throw new Error('Target speaker not found');
      if (seg.speakerId === targetSpeakerId) return false;
      seg.speakerId = targetSpeakerId;
      this._recomputeSpeakerCounts(fresh, activeSess ? activeSess.diarizer : null);
      return true;
    });
    if (!meeting) throw new Error('Meeting no longer exists');
    this._emitRenderer('meeting_updated', { meeting });
    return meeting;
  }

  async mergeSpeakers(id, sourceId, targetId) {
    if (sourceId === targetId || sourceId === 'me') throw new Error('Cannot merge those speakers');
    const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
      if (!fresh.speakers?.[sourceId] || !fresh.speakers?.[targetId]) throw new Error('Speaker not found');
      for (const seg of fresh.segments || []) {
        if (seg.speakerId === sourceId) seg.speakerId = targetId;
      }
      if (activeSess) {
        activeSess.diarizer.mergeSpeakers(sourceId, targetId);
        fresh.speakers = activeSess.diarizer.getSpeakers();
      } else {
        delete fresh.speakers[sourceId];
      }
      this._recomputeSpeakerCounts(fresh, activeSess ? activeSess.diarizer : null);
      return true;
    });
    if (!meeting) throw new Error('Meeting no longer exists');
    this._emitRenderer('meeting_updated', { meeting });
    return meeting;
  }

  async identifySpeakers(id) {
    const snap = await this._readFreshIfExists(id);
    if (!snap) throw new Error('Meeting not found');
    const nameMap = await this.groq.inferSpeakerNames({
      segments: snap.segments,
      speakers: snap.speakers,
      participants: snap.participants,
      notes: snap.notes,
      throwOnConfigError: true
    });
    let applied = [];
    const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
      if (activeSess) {
        applied = activeSess.diarizer.applyAiNames(nameMap);
        fresh.speakers = activeSess.diarizer.getSpeakers();
        this._recomputeSpeakerCounts(fresh, activeSess.diarizer);
      } else {
        const used = new Set(Object.values(fresh.speakers || {}).filter(s => s.customName).map(s => s.name.toLowerCase()));
        for (const [spId, rawName] of Object.entries(nameMap || {})) {
          const sp = fresh.speakers?.[spId];
          const clean = String(rawName || '').trim();
          if (!sp || sp.track === 'mic' || sp.customName || !clean || clean.length > 48 || /^speaker\s*\d+$/i.test(clean) || used.has(clean.toLowerCase())) continue;
          applied.push({ speakerId: spId, oldName: sp.name, newName: clean });
          sp.name = clean;
          used.add(clean.toLowerCase());
        }
      }
      return applied.length > 0;
    });
    if (meeting && applied.length) {
      for (const item of applied) {
        const sp = meeting.speakers?.[item.speakerId];
        if (sp && sp.track !== 'mic' && Array.isArray(sp.centroid)) {
          this.voiceprints.enroll(item.newName, sp.centroid, sp.centroidWeight || 1).catch(() => {});
        }
      }
      this._emitRenderer('speakers_updated', { meetingId: id, speakers: meeting.speakers, applied });
    }
    return { meeting, applied };
  }

  async _unifyMeetingLanguageInternal(id, snap, explicitLang = null, throwOnConfigError = true) {
    if (throwOnConfigError) this.groq._requireKey();
    const targetLang = this._resolveMeetingTargetLang(snap.segments || [], explicitLang)
      || detectDominantLanguage(snap.segments || [], 'en');
    if (!targetLang) return { meeting: snap, targetLang: '', translatedCount: 0 };

    const segs = snap.segments || [];
    const hasKnownForeign = segs.some(s => this._segmentNeedsTranslation(s, targetLang, false));
    const includeUnknownShort = Boolean(explicitLang || hasKnownForeign);
    const restoreIds = new Set();
    const candidates = [];
    for (const s of segs) {
      if (!this._segmentNeedsTranslation(s, targetLang, includeUnknownShort)) continue;
      if (s.originalText && normalizeLangCode(s.sourceLanguage) === targetLang && !hasMixedLanguageMarkers(s.originalText, targetLang)) {
        restoreIds.add(s.id);
      } else {
        candidates.push(s);
      }
    }
    if (candidates.length === 0 && restoreIds.size === 0) {
      return { meeting: snap, targetLang, translatedCount: 0 };
    }
    let tr = { translations: {} };
    if (candidates.length > 0) {
      this._emitStatus(`Translating ${candidates.length} segment${candidates.length === 1 ? '' : 's'} into ${getLangName(targetLang)}…`);
      tr = await this.groq.translateSegments({ segments: candidates, targetLang });
    }

    let translatedCount = 0;
    const updated = await this._applyToFreshMeeting(id, fresh => {
      for (const seg of fresh.segments || []) {
        if (restoreIds.has(seg.id) && seg.originalText) {
          seg.text = seg.originalText;
          delete seg.originalText;
          delete seg.translatedFrom;
          delete seg.translatedTo;
          seg.language = targetLang;
          translatedCount++;
          continue;
        }
        const nextText = tr.translations?.[seg.id];
        if (!nextText) continue;
        const orig = seg.originalText || seg.text;
        const srcLang = normalizeLangCode(seg.sourceLanguage || seg.language) || guessTextLanguage(orig) || 'auto';
        if (nextText.trim().toLowerCase() !== orig.trim().toLowerCase()) {
          seg.originalText = orig;
          seg.sourceLanguage = srcLang;
          seg.translatedFrom = srcLang;
          seg.translatedTo = targetLang;
          seg.language = targetLang;
          seg.text = nextText;
          translatedCount++;
        } else if (seg.originalText && seg.translatedTo !== targetLang) {
          // Restored back to original language
          seg.text = orig;
          delete seg.originalText;
          delete seg.translatedFrom;
          delete seg.translatedTo;
          seg.language = targetLang;
          translatedCount++;
        }
      }
      if (translatedCount > 0) fresh.outputLanguage = targetLang;
      return translatedCount > 0;
    });
    if (!updated) return null;
    return { meeting: updated, targetLang, translatedCount };
  }

  async unifyMeetingLanguage(id, explicitLang = null) {
    const snap = await this._readFreshIfExists(id);
    if (!snap) throw new Error('Meeting not found');
    const res = await this._unifyMeetingLanguageInternal(id, snap, explicitLang, true);
    if (!res) throw new Error('Meeting no longer exists');
    if (res.translatedCount > 0) {
      this._emitRenderer('meeting_updated', { meeting: res.meeting });
    }
    this._emitStatus('');
    return res;
  }

  async generateSummary(id, opts = {}) {
    const snap = await this._readFreshIfExists(id);
    if (!snap) throw new Error('Meeting not found');
    const wasRecording = Boolean(this.session && this.session.meeting.id === id);
    const tpl = opts.template || this.cfg.meetingSummaryTemplate || 'executive';
    this._summarizingIds.add(id);
    try {
      const marked = await this._applyToFreshMeeting(id, fresh => { fresh.status = 'summarizing'; return true; });
      if (!marked) return null;
      this._emitRenderer('summarizing', { meetingId: id });
      try {
        const outputLanguage = this._resolveMeetingTargetLang(marked.segments);
        const summary = await this.groq.generateSummary({
          ...marked,
          outputLanguage,
          template: tpl,
          customTemplatePrompt: opts.customTemplatePrompt ?? (this.cfg.meetingCustomTemplate || '')
        });
        const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
          fresh.summary = summary;
          if (!fresh.hasCustomTitle && summary.suggestedTitle) {
            fresh.title = summary.suggestedTitle;
          }
          fresh.status = activeSess ? 'recording' : 'ready';
          return true;
        });
        if (meeting) this._emitRenderer('meeting_updated', { meeting });
        return meeting;
      } catch (err) {
        const meeting = await this._applyToFreshMeeting(id, (fresh, activeSess) => {
          fresh.status = (activeSess || (wasRecording && this.session?.meeting?.id === id)) ? 'recording' : 'ready';
          return true;
        }).catch(() => ({ ...marked, status: (wasRecording && this.session?.meeting?.id === id) ? 'recording' : 'ready' }));
        if (meeting) this._emitRenderer('meeting_updated', { meeting });
        throw err;
      }
    } finally {
      this._summarizingIds.delete(id);
    }
  }

  async toggleActionItem(id, index, done) {
    const meeting = await this._applyToFreshMeeting(id, fresh => {
      if (!fresh.summary?.actionItems?.[index]) return false;
      fresh.summary.actionItems[index].done = Boolean(done);
      return true;
    });
    if (!meeting) throw new Error('Meeting no longer exists');
    return meeting;
  }

  async askMeeting(id, question) {
    const q = String(question || '').trim();
    if (!q) throw new Error('Ask a question first.');
    const snap = await this._readFreshIfExists(id);
    if (!snap) throw new Error('Meeting not found');
    const res = await this.groq.askMeeting({
      question: q,
      title: snap.title,
      notes: snap.notes,
      summary: snap.summary,
      segments: snap.segments,
      speakers: snap.speakers,
      history: snap.qa || [],
      outputLanguage: this._resolveMeetingTargetLang(snap.segments)
    });
    const entry = {
      id: `qa_${Date.now().toString(36)}`,
      q,
      a: res.answer,
      model: res.model,
      ts: Date.now()
    };
    const meeting = await this._applyToFreshMeeting(id, fresh => {
      fresh.qa = [...(fresh.qa || []), entry];
      return true;
    });
    return { entry, meeting };
  }

  async askAllMeetings(question) {
    const meetings = await this.store.loadAllMeetings(120);
    return this.groq.askAllMeetings({
      question,
      meetings,
      outputLanguage: this.cfg.meetingOutputLang && this.cfg.meetingOutputLang !== 'original' && this.cfg.meetingOutputLang !== 'auto'
        ? this.cfg.meetingOutputLang
        : ''
    });
  }

  async catchUpMeeting(id, windowSec = 300) {
    const targetId = id || this.session?.meeting?.id;
    if (!targetId) throw new Error('No meeting selected or active.');
    const snap = await this._readFreshIfExists(targetId);
    if (!snap) throw new Error('Meeting not found');
    return this.groq.catchUpMeeting({
      title: snap.title,
      segments: snap.segments,
      speakers: snap.speakers,
      windowSec,
      outputLanguage: this._resolveMeetingTargetLang(snap.segments)
    });
  }

  async draftFollowUpEmail(id) {
    const snap = await this._readFreshIfExists(id);
    if (!snap) throw new Error('Meeting not found');
    return this.groq.draftFollowUpEmail({
      title: snap.title,
      createdAt: snap.createdAt,
      participants: snap.participants,
      summary: snap.summary,
      notes: snap.notes,
      segments: snap.segments,
      speakers: snap.speakers,
      outputLanguage: this._resolveMeetingTargetLang(snap.segments)
    });
  }

  async getPreMeetingBrief(eventObj) {
    if (!eventObj || typeof eventObj !== 'object') throw new Error('Calendar event required.');
    const related = await this.store.findRelatedMeetings({
      title: eventObj.title || '',
      participants: eventObj.participants || [],
      limit: 5
    });
    const openActionItems = [];
    for (const m of related) {
      const acts = m.summary?.actionItems || [];
      for (let i = 0; i < acts.length; i++) {
        if (!acts[i].done) {
          openActionItems.push({
            meetingId: m.id,
            meetingTitle: m.title,
            index: i,
            owner: acts[i].owner || 'Unassigned',
            task: acts[i].task,
            due: acts[i].due || ''
          });
        }
      }
    }
    let brief = '';
    let aiError = '';
    if (related.length > 0 && this._canUseGroq()) {
      try {
        const res = await this.groq.generatePreMeetingBrief({
          event: eventObj,
          relatedMeetings: related,
          outputLanguage: this.cfg.meetingOutputLang && this.cfg.meetingOutputLang !== 'original' && this.cfg.meetingOutputLang !== 'auto'
            ? this.cfg.meetingOutputLang
            : 'en'
        });
        brief = res.brief;
      } catch (err) {
        aiError = err.message;
      }
    }
    return {
      eventTitle: eventObj.title,
      participants: eventObj.participants || [],
      related: related.map(m => ({ id: m.id, title: m.title, createdAt: m.createdAt, overview: m.summary?.overview || '' })),
      openActionItems,
      brief,
      aiError
    };
  }

  async importMeetingFromDialog() {
    const win = this.getMainWindow();
    const res = await dialog.showOpenDialog(win || undefined, {
      title: 'Import Recording or Transcript',
      properties: ['openFile'],
      filters: [
        { name: 'Recordings & Transcripts', extensions: ['vtt', 'srt', 'txt', 'md', 'wav', 'mp3', 'm4a', 'ogg', 'flac', 'webm'] },
        { name: 'Transcripts (VTT, SRT, TXT)', extensions: ['vtt', 'srt', 'txt', 'md'] },
        { name: 'Audio Files (WAV, MP3, M4A, OGG)', extensions: ['wav', 'mp3', 'm4a', 'ogg', 'flac', 'webm'] }
      ]
    });
    if (res.canceled || !res.filePaths?.[0]) return { canceled: true };
    const meeting = await this.importMeetingFile(res.filePaths[0]);
    return { canceled: false, meeting };
  }

  async importMeetingFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const now = new Date();
    const id = createMeetingId(now);
    const meName = this.cfg.meetingMeName || 'Me';

    let base;
    if (TRANSCRIPT_EXTS.has(ext)) {
      base = await importTranscriptFile(filePath, { meName });
    } else if (AUDIO_EXTS.has(ext)) {
      const buf = await fs.promises.readFile(filePath);
      const baseTitle = path.basename(filePath, ext).replace(/[_-]+/g, ' ').trim() || 'Imported Recording';
      const turns = [];
      let totalDur = 0;

      if (ext === '.wav' && (buf.length > 20 * 1024 * 1024 || (this.cfg.engine || 'groq') === 'local')) {
        const pcm = parsePcmWavTo16kMono(buf);
        if (!pcm) throw new Error('WAV file must be uncompressed 16-bit PCM to chunk/transcribe.');
        const CHUNK_SAMPLES = 16000 * 60 * 6; // 6-minute chunks (~11.5 MB each)
        let offset = 0;
        let idx = 0;
        while (offset < pcm.length) {
          const slice = pcm.subarray(offset, Math.min(pcm.length, offset + CHUNK_SAMPLES));
          const startOff = offset / 16000;
          this._emitStatus(`Transcribing imported audio part ${++idx}…`);
          const tr = await this.groq.transcribeChunk({ id: `imp_${idx}`, pcm: slice, durationSec: slice.length / 16000, rms: 0.08 });
          for (const s of tr.segments || []) {
            turns.push({ speaker: 'Speaker 1', startSec: startOff + s.start, endSec: startOff + s.end, text: s.text });
          }
          offset += CHUNK_SAMPLES;
        }
        totalDur = pcm.length / 16000;
      } else {
        if (buf.length > 24.5 * 1024 * 1024) {
          throw new Error('Compressed audio file exceeds Groq 25 MB limit. Convert to 16-bit WAV for automatic chunked import.');
        }
        this._emitStatus(`Transcribing ${path.basename(filePath)}…`);
        const tr = await this.groq.transcribeAudioFileBuffer(buf, path.basename(filePath));
        totalDur = tr.duration || 0;
        for (const s of tr.segments || []) {
          turns.push({ speaker: 'Speaker 1', startSec: s.start, endSec: s.end, text: s.text });
        }
      }
      if (!turns.length) throw new Error('No speech was detected in the imported audio file.');
      base = buildMeetingFromParsedTurns(turns, { title: baseTitle, meName, sourceExt: ext.slice(1) });
      if (totalDur > base.durationSec) base.durationSec = Math.round(totalDur);
    } else {
      throw new Error(`Unsupported file type "${ext}".`);
    }

    const meeting = {
      id,
      title: base.title,
      hasCustomTitle: true,
      app: base.app,
      createdAt: now.getTime(),
      endedAt: now.getTime(),
      durationSec: base.durationSec,
      status: 'ready',
      participants: Object.values(base.speakers).filter(s => s.id !== 'me' && s.customName).map(s => s.name),
      speakers: base.speakers,
      segments: base.segments,
      notes: '',
      summary: null,
      qa: []
    };
    await this._runMeetingOp(id, () => this.store.saveMeeting(meeting));
    this._emitStatus('');
    this._emitRenderer('meeting_updated', { meeting });
    return meeting;
  }

  getMeetingAudioPath(id) {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(String(id || ''))) return null;
    const fp = path.join(this.store.baseDir, `${id}.wav`);
    return fs.existsSync(fp) ? fp : null;
  }

  /* ---------- Voice Scratchpad (~/.voxa/scratchpad.json) ---------- */

  async _readScratchpad() {
    try {
      const raw = await fs.promises.readFile(this.scratchpadPath, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _writeScratchpad(notes) {
    const body = JSON.stringify(notes, null, 2);
    const run = async () => {
      await fs.promises.mkdir(path.dirname(this.scratchpadPath), { recursive: true });
      const tmp = `${this.scratchpadPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        await fs.promises.writeFile(tmp, body, 'utf8');
        await fs.promises.rename(tmp, this.scratchpadPath).catch(async () => {
          await fs.promises.writeFile(this.scratchpadPath, body, 'utf8');
          await fs.promises.unlink(tmp).catch(() => {});
        });
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw err;
      }
    };
    const next = this._scratchQueue.then(run, run);
    this._scratchQueue = next.catch(() => {});
    return next;
  }

  async listScratchpad(query = '') {
    const notes = await this._readScratchpad();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return notes;
    return notes.filter(n => `${n.title || ''} ${n.text || ''}`.toLowerCase().includes(q));
  }

  async addScratchpadNote({ title = '', text = '' } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Note text cannot be empty.');
    const notes = await this._readScratchpad();
    const note = {
      id: `note_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      title: String(title || '').trim().slice(0, 100) || cleanText.split(/[\n.!?]/)[0].trim().slice(0, 60) || 'Voice Note',
      text: cleanText,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    notes.unshift(note);
    await this._writeScratchpad(notes);
    return note;
  }

  async updateScratchpadNote(id, patch = {}) {
    const notes = await this._readScratchpad();
    const note = notes.find(n => n.id === id);
    if (!note) throw new Error('Scratchpad note not found');
    if (typeof patch.title === 'string') note.title = patch.title.trim().slice(0, 100) || note.title;
    if (typeof patch.text === 'string') note.text = patch.text;
    note.updatedAt = Date.now();
    await this._writeScratchpad(notes);
    return note;
  }

  async deleteScratchpadNote(id) {
    const notes = await this._readScratchpad();
    const next = notes.filter(n => n.id !== id);
    await this._writeScratchpad(next);
    return true;
  }

  /* ---------- Active Foreground App & Window Context (Per-App Auto Style + IDE Context) ---------- */

  async getActiveWindowContext() {
    if (process.platform !== 'win32') return { processName: '', windowTitle: '' };
    if (Date.now() - this._lastCtxAt < 400) return this._lastCtx;
    const scriptPath = this._ensureHelperScript('context-helper.ps1');
    return new Promise(resolve => {
      cp.execFile(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { timeout: 2500, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve(this._lastCtx);
          const line = String(stdout || '').trim().split(/\r?\n/).find(l => l.startsWith('{'));
          if (line) {
            try {
              const parsed = JSON.parse(line);
              this._lastCtx = {
                processName: String(parsed.processName || '').trim(),
                windowTitle: String(parsed.windowTitle || '').trim().slice(0, 180)
              };
              this._lastCtxAt = Date.now();
            } catch {}
          }
          resolve(this._lastCtx);
        }
      );
    });
  }

  async exportMarkdownText(id, mode = 'full') {
    const { meeting } = await this._getMutableMeeting(id);
    if (mode === 'summary') return exportSummaryMarkdown(meeting);
    if (mode === 'transcript') return exportTranscriptMarkdown(meeting);
    return exportFullMarkdown(meeting);
  }

  async exportMarkdownFile(id) {
    const { meeting } = await this._getMutableMeeting(id);
    const md = exportFullMarkdown(meeting);
    let safeName = (meeting.title || meeting.id)
      .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .replace(/[. ]+$/g, '') || meeting.id;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(safeName)) {
      safeName = `meeting-${safeName}`;
    }
    const win = this.getMainWindow();
    const res = await dialog.showSaveDialog(win || undefined, {
      title: 'Export Meeting Markdown',
      defaultPath: path.join(os.homedir(), 'Documents', `${safeName}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    await fs.promises.writeFile(res.filePath, md, 'utf8');
    return { canceled: false, filePath: res.filePath };
  }

  async listAudioDevices() {
    if (process.platform !== 'win32') return { mics: [], renders: [] };
    const scriptPath = this._ensureHelperScript('capture.ps1');
    return new Promise(resolve => {
      cp.execFile(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ListDevices'],
        { timeout: 15000, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve({ mics: [], renders: [], error: err.message });
          const line = String(stdout || '').trim().split(/\r?\n/).find(l => l.startsWith('{'));
          if (!line) return resolve({ mics: [], renders: [] });
          try {
            const parsed = JSON.parse(line);
            resolve({ mics: parsed.mics || [], renders: parsed.renders || [] });
          } catch {
            resolve({ mics: [], renders: [] });
          }
        }
      );
    });
  }

  syncConfig(cfg, dict) {
    const prevEngine = this.cfg.engine || 'groq';
    if (cfg && typeof cfg === 'object') {
      this.cfg = { ...this.cfg, ...cfg };
    }
    if (Array.isArray(dict)) {
      this.dict = dict;
    }
    const nextEngine = this.cfg.engine || 'groq';
    if (prevEngine === 'groq' && nextEngine !== 'groq') {
      this.groq.abortAll?.(`Cloud Groq AI is disabled while Speech engine is set to "${nextEngine}".`);
    }
    this.floating.setOptions({
      enabled: this.cfg.meetingFloat !== false,
      hideFromShare: this.cfg.meetingHideFromShare !== false
    });
    if (this.session) {
      this.session.chunker.setBleedSuppression(this.cfg.meetingBleedSuppress !== false);
      if (this.session.chunker.micVad) {
        this.session.chunker.micVad.baseThreshold = this.cfg.whisperMode ? 0.0045 : 0.012;
      }
      if (this.cfg.meetingMeName && !this.session.meeting.speakers.me.customName) {
        this.session.diarizer.renameSpeaker('me', this.cfg.meetingMeName, false);
        this.session.meeting.speakers = this.session.diarizer.getSpeakers();
      }
    }
    this._syncDetector();
    return true;
  }

  /* ---------- IPC Registration ---------- */

  _registerIpc() {
    if (this._ipcRegistered) return;
    this._ipcRegistered = true;

    ipcMain.handle('meetings.getState', () => this.getActiveState());
    ipcMain.handle('meetings.syncConfig', (_, cfg, dict) => this.syncConfig(cfg, dict));
    ipcMain.handle('meetings.listDevices', () => this.listAudioDevices());
    ipcMain.handle('meetings.start', (_, opts) => this.startMeeting(opts || {}));
    ipcMain.handle('meetings.pause', () => this.pauseMeeting());
    ipcMain.handle('meetings.resume', () => this.resumeMeeting());
    ipcMain.handle('meetings.stop', () => this.stopMeeting());
    ipcMain.handle('meetings.dismissPrompt', (_, key) => {
      this._handleFloatAction('dismiss_prompt', { sessionKey: key });
      return true;
    });
    ipcMain.handle('meetings.keepRecording', () => {
      this._handleFloatAction('keep_recording');
      return true;
    });
    ipcMain.handle('meetings.list', (_, q) => this.store.listMeetings(q || ''));
    ipcMain.handle('meetings.get', (_, id) => this._runMeetingOp(id, () => this._getMutableMeeting(id).then(r => r.meeting)));
    ipcMain.handle('meetings.delete', (_, id) => this.deleteMeeting(id));
    ipcMain.handle('meetings.updateMeta', (_, id, patch) => this.updateMeetingMeta(id, patch));
    ipcMain.handle('meetings.renameSpeaker', (_, id, spId, name) => this.renameSpeaker(id, spId, name));
    ipcMain.handle('meetings.reassignSegment', (_, id, segId, targetSpId) => this.reassignSegmentSpeaker(id, segId, targetSpId));
    ipcMain.handle('meetings.mergeSpeakers', (_, id, srcId, dstId) => this.mergeSpeakers(id, srcId, dstId));
    ipcMain.handle('meetings.identifySpeakers', (_, id) => this.identifySpeakers(id));
    ipcMain.handle('meetings.unifyLanguage', (_, id, lang) => this.unifyMeetingLanguage(id, lang));
    ipcMain.handle('meetings.summarize', (_, id, opts) => this.generateSummary(id, opts || {}));
    ipcMain.handle('meetings.toggleAction', (_, id, idx, done) => this.toggleActionItem(id, idx, done));
    ipcMain.handle('meetings.listActionItems', (_, opts) => this.store.listAllActionItems(opts || {}));
    ipcMain.handle('meetings.ask', (_, id, q) => this.askMeeting(id, q));
    ipcMain.handle('meetings.askAll', (_, q) => this.askAllMeetings(q));
    ipcMain.handle('meetings.catchUp', (_, id, winSec) => this.catchUpMeeting(id, winSec));
    ipcMain.handle('meetings.draftEmail', (_, id) => this.draftFollowUpEmail(id));
    ipcMain.handle('meetings.preBrief', (_, ev) => this.getPreMeetingBrief(ev));
    ipcMain.handle('meetings.importDialog', () => this.importMeetingFromDialog());
    ipcMain.handle('meetings.getAudioPath', (_, id) => this.getMeetingAudioPath(id));
    ipcMain.handle('meetings.listVoiceprints', () => this.voiceprints.listProfiles());
    ipcMain.handle('meetings.deleteVoiceprint', (_, vpId) => this.voiceprints.deleteProfile(vpId));
    ipcMain.handle('meetings.getMcpConfig', () => this.getMcpConfig());
    ipcMain.handle('meetings.getActiveContext', () => this.getActiveWindowContext());
    ipcMain.handle('meetings.scratchpad.list', (_, q) => this.listScratchpad(q || ''));
    ipcMain.handle('meetings.scratchpad.add', (_, p) => this.addScratchpadNote(p));
    ipcMain.handle('meetings.scratchpad.update', (_, id, p) => this.updateScratchpadNote(id, p));
    ipcMain.handle('meetings.scratchpad.delete', (_, id) => this.deleteScratchpadNote(id));
    ipcMain.handle('meetings.exportText', (_, id, mode) => this.exportMarkdownText(id, mode));
    ipcMain.handle('meetings.exportFile', (_, id) => this.exportMarkdownFile(id));

    // Multi-account calendar integrations
    ipcMain.handle('meetings.cal.listAccounts', () => this.calendars.listAccounts());
    ipcMain.handle('meetings.cal.addAccount', (_, payload) => this.calendars.addAccount(payload));
    ipcMain.handle('meetings.cal.updateAccount', (_, id, patch) => this.calendars.updateAccount(id, patch));
    ipcMain.handle('meetings.cal.removeAccount', (_, id) => this.calendars.removeAccount(id));
    ipcMain.handle('meetings.cal.syncAll', () => this.calendars.syncAll());
    ipcMain.handle('meetings.cal.syncAccount', (_, id) => this.calendars.syncAccount(id));
    ipcMain.handle('meetings.cal.getUpcoming', () => this.calendars.getUpcomingEvents());
    ipcMain.handle('meetings.cal.cancelOAuth', () => { this.calendars.cancelOAuth(); return true; });
    ipcMain.handle('meetings.cal.openJoinUrl', (_, url) => this.calendars.openJoinUrl(url));
  }

  cleanup() {
    clearInterval(this._tickTimer);
    clearInterval(this._saveTimer);
    this._stopDetector();
    this.calendars.stop();
    this.groq.abortAll?.('Voxa is quitting');
    if (this.session) {
      this.session.chunkQueue.length = 0;
      try { this.session.proc?.kill(); } catch {}
      try { this.session.socket?.destroy(); } catch {}
      try { this.session.tcpServer?.close(); } catch {}
      try {
        const savedWav = this.session.audioRecorder?.close();
        if (savedWav) this.session.meeting.audioFile = path.basename(savedWav);
      } catch {}
      // Best-effort synchronous save of in-progress meeting + index on app quit
      try {
        const { summarizeForIndex } = require('./store');
        this.session.meeting.status = 'ready';
        this.session.meeting.endedAt = Date.now();
        this.session.meeting.durationSec = Math.round(this._getElapsedSec());
        fs.mkdirSync(this.store.baseDir, { recursive: true });
        fs.writeFileSync(
          path.join(this.store.baseDir, `${this.session.meeting.id}.json`),
          JSON.stringify(this.session.meeting, null, 2),
          'utf8'
        );
        let idx = null;
        try {
          const parsed = JSON.parse(fs.readFileSync(this.store.indexPath, 'utf8'));
          if (Array.isArray(parsed)) idx = parsed;
        } catch {}
        if (!idx) {
          idx = [];
          try {
            for (const f of fs.readdirSync(this.store.baseDir)) {
              if (!f.endsWith('.json') || f === 'index.json') continue;
              try {
                idx.push(summarizeForIndex(JSON.parse(fs.readFileSync(path.join(this.store.baseDir, f), 'utf8'))));
              } catch {}
            }
          } catch {}
        }
        const entry = summarizeForIndex(this.session.meeting);
        const pos = idx.findIndex(x => x.id === entry.id);
        if (pos >= 0) idx[pos] = entry;
        else idx.unshift(entry);
        idx.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        const idxTmp = `${this.store.indexPath}.tmp.${process.pid}`;
        fs.writeFileSync(idxTmp, JSON.stringify(idx, null, 2), 'utf8');
        try { fs.renameSync(idxTmp, this.store.indexPath); }
        catch {
          fs.writeFileSync(this.store.indexPath, JSON.stringify(idx, null, 2), 'utf8');
          try { fs.unlinkSync(idxTmp); } catch {}
        }
      } catch {}
      this.session = null;
    }
    this.floating.destroy();
  }
}

module.exports = { MeetingCoordinator, trimOverlapPrefix };
