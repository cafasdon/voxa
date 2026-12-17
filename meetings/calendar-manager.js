'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  redactCalendarError,
  validateRemoteUrl,
  maskUrlForDisplay,
  sanitizeJoinUrl,
  startLoopbackOAuth,
  syncIcsAccount,
  buildGoogleAuthUrl,
  exchangeGoogleToken,
  fetchGoogleProfileAndCalendars,
  syncGoogleAccount,
  buildMicrosoftAuthUrl,
  exchangeMicrosoftToken,
  fetchMicrosoftProfileAndCalendars,
  syncMicrosoftAccount,
  discoverCalDavCalendars,
  syncCalDavAccount,
  discoverOutlookCalendars,
  syncOutlookAccount
} = require('./calendar-providers');

const ACCOUNT_COLORS = ['#58c4ff', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#f97316', '#2dd4bf'];
const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const PROMPT_CHECK_MS = 30 * 1000;      // 30 seconds
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function loadSafeStorage() {
  try {
    const { safeStorage } = require('electron');
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return safeStorage;
    }
  } catch {}
  return null;
}

function loadShell() {
  try {
    const { shell } = require('electron');
    return shell || null;
  } catch {
    return null;
  }
}

async function renameWithRetry(src, dst, retries = 6) {
  for (let i = 0; i < retries; i++) {
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || i === retries - 1) throw err;
      await new Promise(r => setTimeout(r, 40 * (i + 1)));
    }
  }
}

function normalizeAppFamily(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('teams')) return 'teams';
  if (s.includes('zoom')) return 'zoom';
  if (s.includes('google meet') || s === 'meet') return 'meet';
  if (s.includes('webex')) return 'webex';
  if (s.includes('slack')) return 'slack';
  if (s.includes('discord')) return 'discord';
  if (s.includes('whereby')) return 'whereby';
  if (s.includes('jitsi')) return 'jitsi';
  if (s.includes('chime')) return 'chime';
  return '';
}

class CalendarManager {
  constructor(opts = {}) {
    this.voxaDir = opts.voxaDir || path.join(os.homedir(), '.voxa');
    this.storePath = opts.storePath || path.join(this.voxaDir, 'calendars.json');
    this.fetchImpl = opts.fetchImpl || global.fetch;
    this.execFileImpl = opts.execFileImpl;
    this.ensureHelperScript = opts.ensureHelperScript || null;
    this.safeStorage = opts.safeStorage !== undefined ? opts.safeStorage : loadSafeStorage();
    this.openExternal = opts.openExternal || (url => {
      const sh = loadShell();
      if (sh && typeof sh.openExternal === 'function') return sh.openExternal(url);
      throw new Error('Cannot open browser URL outside Electron');
    });
    this.onUpdated = opts.onUpdated || (() => {});
    this.onCalendarPrompt = opts.onCalendarPrompt || (() => {});
    this.getMeName = opts.getMeName || (() => 'Me');

    this.accounts = [];
    this.eventsByAccount = new Map();
    this._writeQueue = Promise.resolve();
    this._syncTimer = null;
    this._promptTimer = null;
    this._activeOAuth = null;
    this._promptedKeys = new Set();
    this._syncingAccounts = new Set();
  }

  /* ---------- Encrypted Persistence ---------- */

  _encryptSecrets(secrets) {
    if (!secrets || typeof secrets !== 'object') return null;
    const raw = JSON.stringify(secrets);
    if (this.safeStorage && typeof this.safeStorage.encryptString === 'function') {
      try {
        const buf = this.safeStorage.encryptString(raw);
        return { enc: 'dpapi', value: buf.toString('base64') };
      } catch {}
    }
    return { enc: 'plain', value: raw };
  }

  _decryptSecrets(blob) {
    if (!blob) return {};
    if (typeof blob === 'object' && blob.enc === 'dpapi' && typeof blob.value === 'string') {
      if (this.safeStorage && typeof this.safeStorage.decryptString === 'function') {
        try {
          const dec = this.safeStorage.decryptString(Buffer.from(blob.value, 'base64'));
          return JSON.parse(dec || '{}');
        } catch {
          return {};
        }
      }
      return {};
    }
    if (typeof blob === 'object' && blob.enc === 'plain' && typeof blob.value === 'string') {
      try { return JSON.parse(blob.value); } catch { return {}; }
    }
    if (typeof blob === 'object') return { ...blob };
    return {};
  }

  load() {
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.accounts)) {
        this.accounts = parsed.accounts.map((a, idx) => ({
          id: String(a.id || `cal_${idx}_${Date.now()}`),
          provider: String(a.provider || 'ics'),
          label: String(a.label || 'Calendar').slice(0, 80),
          color: /^#[0-9a-fA-F]{3,8}$/.test(String(a.color || '')) ? a.color : ACCOUNT_COLORS[idx % ACCOUNT_COLORS.length],
          email: String(a.email || '').trim(),
          enabled: a.enabled !== false,
          autoMatch: a.autoMatch !== false,
          promptAtStart: Boolean(a.promptAtStart),
          includeDeclined: Boolean(a.includeDeclined),
          clientId: String(a.clientId || '').trim(),
          tenant: String(a.tenant || 'common').trim(),
          serverUrl: String(a.serverUrl || '').trim(),
          username: String(a.username || '').trim(),
          calendars: Array.isArray(a.calendars) ? a.calendars.map(c => ({
            id: String(c.id || ''),
            name: String(c.name || 'Calendar'),
            storeName: c.storeName ? String(c.storeName) : undefined,
            primary: Boolean(c.primary),
            selected: c.selected !== false
          })).filter(c => c.id) : [],
          secrets: this._decryptSecrets(a.secretsEnc || a.secrets),
          lastSyncAt: Number(a.lastSyncAt) || 0,
          lastError: String(a.lastError || '')
        }));
      }
    } catch {
      this.accounts = [];
    }
  }

  _save() {
    const serialized = JSON.stringify({
      version: 1,
      accounts: this.accounts.map(a => ({
        id: a.id,
        provider: a.provider,
        label: a.label,
        color: a.color,
        email: a.email,
        enabled: a.enabled,
        autoMatch: a.autoMatch,
        promptAtStart: a.promptAtStart,
        includeDeclined: a.includeDeclined,
        clientId: a.clientId,
        tenant: a.tenant,
        serverUrl: a.serverUrl,
        username: a.username,
        calendars: a.calendars,
        secretsEnc: this._encryptSecrets(a.secrets),
        lastSyncAt: a.lastSyncAt,
        lastError: a.lastError
      }))
    }, null, 2);

    const run = async () => {
      await fs.promises.mkdir(path.dirname(this.storePath), { recursive: true });
      const tmp = `${this.storePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      try {
        await fs.promises.writeFile(tmp, serialized, 'utf8');
        await renameWithRetry(tmp, this.storePath);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw err;
      }
    };

    const next = this._writeQueue.then(run, run);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  start() {
    this.load();
    this.stop();
    if (this.accounts.some(a => a.enabled)) {
      this.syncAll().catch(() => {});
    }
    this._syncTimer = setInterval(() => {
      if (this.accounts.some(a => a.enabled)) {
        this.syncAll().catch(() => {});
      }
    }, SYNC_INTERVAL_MS);
    this._promptTimer = setInterval(() => this._checkStartPrompts(), PROMPT_CHECK_MS);
  }

  stop() {
    if (this._syncTimer) { clearInterval(this._syncTimer); this._syncTimer = null; }
    if (this._promptTimer) { clearInterval(this._promptTimer); this._promptTimer = null; }
    this.cancelOAuth();
  }

  /* ---------- Redacted Public DTOs ---------- */

  toPublicAccount(acc) {
    const sec = acc.secrets || {};
    let connected = false;
    if (acc.provider === 'ics') connected = Boolean(sec.icsUrl);
    else if (acc.provider === 'google' || acc.provider === 'microsoft') connected = Boolean(sec.accessToken || sec.refreshToken);
    else if (acc.provider === 'caldav') connected = Boolean(acc.serverUrl && acc.username && sec.password);
    else if (acc.provider === 'outlook_local') connected = true;

    return {
      id: acc.id,
      provider: acc.provider,
      label: acc.label,
      color: acc.color,
      email: acc.email || '',
      enabled: acc.enabled !== false,
      autoMatch: acc.autoMatch !== false,
      promptAtStart: Boolean(acc.promptAtStart),
      includeDeclined: Boolean(acc.includeDeclined),
      clientId: acc.clientId || '',
      tenant: acc.tenant || 'common',
      serverUrl: acc.serverUrl || '',
      username: acc.username || '',
      maskedUrl: acc.provider === 'ics' && sec.icsUrl ? maskUrlForDisplay(sec.icsUrl) : '',
      calendars: (acc.calendars || []).map(c => ({ id: c.id, name: c.name, primary: Boolean(c.primary), selected: c.selected !== false })),
      connected,
      eventCount: (this.eventsByAccount.get(acc.id) || []).length,
      lastSyncAt: acc.lastSyncAt || 0,
      lastError: acc.lastError || ''
    };
  }

  listAccounts() {
    return this.accounts.map(a => this.toPublicAccount(a));
  }

  _nextColor() {
    return ACCOUNT_COLORS[this.accounts.length % ACCOUNT_COLORS.length];
  }

  _createId() {
    return `cal_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  }

  /* ---------- Add / Connect / Update / Remove Accounts ---------- */

  async addAccount(payload = {}) {
    const provider = String(payload.provider || '').trim().toLowerCase();
    if (provider === 'ics') return this._addIcsAccount(payload);
    if (provider === 'caldav') return this._addCalDavAccount(payload);
    if (provider === 'outlook_local') return this._addOutlookLocalAccount(payload);
    if (provider === 'google' || provider === 'microsoft') return this.connectOAuthAccount(payload);
    throw new Error(`Unsupported calendar provider: ${provider}`);
  }

  async _addIcsAccount(payload) {
    const icsUrl = validateRemoteUrl(payload.icsUrl, { allowWebcal: true });
    const label = String(payload.label || '').trim().slice(0, 80) || 'ICS Calendar';
    const acc = {
      id: this._createId(),
      provider: 'ics',
      label,
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.color || '')) ? payload.color : this._nextColor(),
      email: String(payload.email || '').trim(),
      enabled: true,
      autoMatch: payload.autoMatch !== false,
      promptAtStart: Boolean(payload.promptAtStart),
      includeDeclined: Boolean(payload.includeDeclined),
      clientId: '',
      tenant: '',
      serverUrl: '',
      username: '',
      calendars: [],
      secrets: { icsUrl },
      lastSyncAt: 0,
      lastError: ''
    };

    // Validate live fetch immediately before persisting
    const now = Date.now();
    const res = await syncIcsAccount(acc, {
      fetchImpl: this.fetchImpl,
      windowStartMs: now - 2 * 3600 * 1000,
      windowEndMs: now + 7 * 86400 * 1000
    });
    acc.lastSyncAt = Date.now();
    this.accounts.push(acc);
    this._storeAccountEvents(acc, res.events);
    await this._save();
    this._emitUpdate();
    return this.toPublicAccount(acc);
  }

  async _addCalDavAccount(payload) {
    const serverUrl = validateRemoteUrl(payload.serverUrl);
    const username = String(payload.username || '').trim();
    const password = String(payload.password || '');
    if (!username || !password) {
      throw new Error('CalDAV username and password (or app-specific password) are required.');
    }
    const discovered = await discoverCalDavCalendars({
      serverUrl,
      username,
      password,
      fetchImpl: this.fetchImpl
    });
    const label = String(payload.label || '').trim().slice(0, 80) || `${username} (CalDAV)`;
    const acc = {
      id: this._createId(),
      provider: 'caldav',
      label,
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.color || '')) ? payload.color : this._nextColor(),
      email: username.includes('@') ? username : '',
      enabled: true,
      autoMatch: payload.autoMatch !== false,
      promptAtStart: Boolean(payload.promptAtStart),
      includeDeclined: Boolean(payload.includeDeclined),
      clientId: '',
      tenant: '',
      serverUrl,
      username,
      calendars: discovered.calendars,
      secrets: { password },
      lastSyncAt: 0,
      lastError: ''
    };
    this.accounts.push(acc);
    await this._save();
    await this.syncAccount(acc.id).catch(() => {});
    return this.toPublicAccount(acc);
  }

  async _addOutlookLocalAccount(payload) {
    const scriptPath = this.ensureHelperScript ? this.ensureHelperScript('outlook-cal.ps1') : path.join(__dirname, 'outlook-cal.ps1');
    const discovered = await discoverOutlookCalendars({
      scriptPath,
      execFileImpl: this.execFileImpl
    });
    const label = String(payload.label || '').trim().slice(0, 80) || 'Outlook Desktop';
    const acc = {
      id: this._createId(),
      provider: 'outlook_local',
      label,
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.color || '')) ? payload.color : this._nextColor(),
      email: '',
      enabled: true,
      autoMatch: payload.autoMatch !== false,
      promptAtStart: Boolean(payload.promptAtStart),
      includeDeclined: Boolean(payload.includeDeclined),
      clientId: '',
      tenant: '',
      serverUrl: '',
      username: '',
      calendars: discovered.calendars,
      secrets: {},
      lastSyncAt: 0,
      lastError: ''
    };
    this.accounts.push(acc);
    await this._save();
    await this.syncAccount(acc.id).catch(() => {});
    return this.toPublicAccount(acc);
  }

  cancelOAuth() {
    if (this._activeOAuth) {
      try { this._activeOAuth.cancel(); } catch {}
      this._activeOAuth = null;
    }
  }

  async connectOAuthAccount(payload = {}) {
    const provider = String(payload.provider || '').trim().toLowerCase();
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new Error('OAuth is supported for Google and Microsoft 365 accounts.');
    }
    const existing = payload.existingAccountId ? this.accounts.find(a => a.id === payload.existingAccountId) : null;
    const clientId = String(payload.clientId || existing?.clientId || '').trim();
    const clientSecret = String(payload.clientSecret ?? existing?.secrets?.clientSecret ?? '').trim();
    const tenant = String(payload.tenant || existing?.tenant || 'common').trim() || 'common';
    if (!clientId) {
      throw new Error(provider === 'google'
        ? 'Enter a Google Desktop OAuth Client ID (free in Google Cloud Console).'
        : 'Enter a Microsoft Entra / Azure App Client ID (Mobile & Desktop public client).');
    }

    this.cancelOAuth();
    const flow = startLoopbackOAuth({
      openExternal: this.openExternal,
      buildAuthUrl: ({ redirectUri, state, codeChallenge }) => (
        provider === 'google'
          ? buildGoogleAuthUrl({ clientId, redirectUri, state, codeChallenge })
          : buildMicrosoftAuthUrl({ clientId, tenant, redirectUri, state, codeChallenge })
      )
    });
    this._activeOAuth = flow;

    let authResult;
    try {
      authResult = await flow.promise;
    } finally {
      if (this._activeOAuth === flow) this._activeOAuth = null;
    }

    const tokens = provider === 'google'
      ? await exchangeGoogleToken({
          fetchImpl: this.fetchImpl,
          clientId,
          clientSecret,
          code: authResult.code,
          verifier: authResult.verifier,
          redirectUri: authResult.redirectUri
        })
      : await exchangeMicrosoftToken({
          fetchImpl: this.fetchImpl,
          clientId,
          tenant,
          code: authResult.code,
          verifier: authResult.verifier,
          redirectUri: authResult.redirectUri
        });

    const meta = provider === 'google'
      ? await fetchGoogleProfileAndCalendars(tokens.accessToken, this.fetchImpl)
      : await fetchMicrosoftProfileAndCalendars(tokens.accessToken, this.fetchImpl);

    let acc = payload.existingAccountId ? this.accounts.find(a => a.id === payload.existingAccountId) : null;
    if (payload.existingAccountId && !acc) {
      throw new Error('Calendar account was removed during sign-in.');
    }
    if (acc) {
      acc.clientId = clientId;
      acc.tenant = tenant;
      if (meta.email) acc.email = meta.email;
      // Preserve prior calendar selections when reconnecting
      const prevSel = new Map((acc.calendars || []).map(c => [c.id, c.selected]));
      acc.calendars = meta.calendars.map(c => ({
        ...c,
        selected: prevSel.has(c.id) ? prevSel.get(c.id) : c.selected
      }));
      acc.secrets = {
        ...tokens,
        ...(clientSecret ? { clientSecret } : {})
      };
      acc.lastError = '';
    } else {
      const defaultLabel = meta.email
        ? `${meta.email}`
        : (provider === 'google' ? 'Google Calendar' : 'Microsoft 365');
      acc = {
        id: this._createId(),
        provider,
        label: String(payload.label || '').trim().slice(0, 80) || defaultLabel,
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.color || '')) ? payload.color : this._nextColor(),
        email: meta.email || '',
        enabled: true,
        autoMatch: payload.autoMatch !== false,
        promptAtStart: Boolean(payload.promptAtStart),
        includeDeclined: Boolean(payload.includeDeclined),
        clientId,
        tenant,
        serverUrl: '',
        username: '',
        calendars: meta.calendars,
        secrets: {
          ...tokens,
          ...(clientSecret ? { clientSecret } : {})
        },
        lastSyncAt: 0,
        lastError: ''
      };
      this.accounts.push(acc);
    }

    await this._save();
    await this.syncAccount(acc.id).catch(() => {});
    return this.toPublicAccount(acc);
  }

  async updateAccount(id, patch = {}) {
    const acc = this.accounts.find(a => a.id === id);
    if (!acc) throw new Error('Calendar account not found.');
    let needsSync = false;

    if (typeof patch.label === 'string' && patch.label.trim()) {
      acc.label = patch.label.trim().slice(0, 80);
    }
    if (typeof patch.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(patch.color)) {
      acc.color = patch.color;
    }
    if (typeof patch.enabled === 'boolean') {
      if (acc.enabled !== patch.enabled) {
        acc.enabled = patch.enabled;
        if (!acc.enabled) this.eventsByAccount.delete(acc.id);
        else needsSync = true;
      }
    }
    if (typeof patch.autoMatch === 'boolean') acc.autoMatch = patch.autoMatch;
    if (typeof patch.promptAtStart === 'boolean') acc.promptAtStart = patch.promptAtStart;
    if (typeof patch.includeDeclined === 'boolean' && acc.includeDeclined !== patch.includeDeclined) {
      acc.includeDeclined = patch.includeDeclined;
      needsSync = true;
    }
    if (Array.isArray(patch.selectedCalendarIds)) {
      const selSet = new Set(patch.selectedCalendarIds.map(String));
      for (const c of acc.calendars || []) {
        c.selected = selSet.has(c.id);
      }
      needsSync = true;
    }
    if (acc.provider === 'ics' && typeof patch.icsUrl === 'string' && patch.icsUrl.trim()) {
      acc.secrets = { ...acc.secrets, icsUrl: validateRemoteUrl(patch.icsUrl, { allowWebcal: true }) };
      needsSync = true;
    }
    if (acc.provider === 'caldav' && typeof patch.password === 'string' && patch.password) {
      acc.secrets = { ...acc.secrets, password: patch.password };
      needsSync = true;
    }

    await this._save();
    if (needsSync && acc.enabled) {
      await this.syncAccount(acc.id).catch(() => {});
    } else {
      this._emitUpdate();
    }
    return this.toPublicAccount(acc);
  }

  async removeAccount(id) {
    const idx = this.accounts.findIndex(a => a.id === id);
    if (idx < 0) return false;
    this.accounts.splice(idx, 1);
    this.eventsByAccount.delete(id);
    await this._save();
    this._emitUpdate();
    return true;
  }

  /* ---------- Syncing & Upcoming Queries ---------- */

  _storeAccountEvents(acc, rawEvents) {
    const dedup = new Map();
    const myEmail = String(acc.email || '').toLowerCase();
    const meName = String(this.getMeName() || '').trim().toLowerCase();

    for (const ev of rawEvents || []) {
      const key = `${ev.uid || ev.id}::${ev.startMs}`;
      if (dedup.has(key)) continue;
      // Filter out self from participant list for speaker identification
      const participants = [];
      const seenNames = new Set();
      for (const att of ev.attendees || []) {
        const em = String(att.email || '').toLowerCase();
        const nm = String(att.name || '').trim();
        if (!nm) continue;
        if (myEmail && em && em === myEmail) continue;
        if (meName && meName !== 'me' && nm.toLowerCase() === meName) continue;
        const nk = nm.toLowerCase();
        if (seenNames.has(nk)) continue;
        seenNames.add(nk);
        participants.push(nm);
      }
      dedup.set(key, {
        id: `${acc.id}::${key}`,
        uid: ev.uid || ev.id,
        accountId: acc.id,
        accountLabel: acc.label,
        accountColor: acc.color,
        provider: acc.provider,
        title: ev.title || 'Untitled Event',
        startMs: Number(ev.startMs),
        endMs: Number(ev.endMs),
        allDay: Boolean(ev.allDay),
        location: ev.location || '',
        joinUrl: sanitizeJoinUrl(ev.joinUrl),
        appHint: ev.appHint || '',
        participants
      });
    }
    const list = [...dedup.values()].sort((a, b) => a.startMs - b.startMs);
    this.eventsByAccount.set(acc.id, list);
  }

  async syncAccount(id) {
    const acc = this.accounts.find(a => a.id === id);
    if (!acc) throw new Error('Calendar account not found.');
    if (!acc.enabled) {
      this.eventsByAccount.delete(acc.id);
      this._emitUpdate();
      return this.toPublicAccount(acc);
    }
    if (this._syncingAccounts.has(acc.id)) return this.toPublicAccount(acc);
    this._syncingAccounts.add(acc.id);

    const now = Date.now();
    const windowStartMs = now - 2 * 3600 * 1000;
    const windowEndMs = now + 7 * 86400 * 1000;

    try {
      let res;
      if (acc.provider === 'ics') {
        res = await syncIcsAccount(acc, { fetchImpl: this.fetchImpl, windowStartMs, windowEndMs });
      } else if (acc.provider === 'google') {
        res = await syncGoogleAccount(acc, { fetchImpl: this.fetchImpl, windowStartMs, windowEndMs });
      } else if (acc.provider === 'microsoft') {
        res = await syncMicrosoftAccount(acc, { fetchImpl: this.fetchImpl, windowStartMs, windowEndMs });
      } else if (acc.provider === 'caldav') {
        res = await syncCalDavAccount(acc, { fetchImpl: this.fetchImpl, windowStartMs, windowEndMs });
      } else if (acc.provider === 'outlook_local') {
        const scriptPath = this.ensureHelperScript ? this.ensureHelperScript('outlook-cal.ps1') : path.join(__dirname, 'outlook-cal.ps1');
        res = await syncOutlookAccount(acc, {
          scriptPath,
          execFileImpl: this.execFileImpl,
          windowStartMs,
          windowEndMs
        });
      } else {
        throw new Error(`Unknown provider: ${acc.provider}`);
      }

      if (res.updatedSecrets) {
        acc.secrets = res.updatedSecrets;
      }
      acc.lastSyncAt = Date.now();
      acc.lastError = '';
      this._storeAccountEvents(acc, res.events);
      await this._save();
      this._emitUpdate();
      return this.toPublicAccount(acc);
    } catch (err) {
      acc.lastError = redactCalendarError(err?.message || err);
      await this._save().catch(() => {});
      this._emitUpdate();
      throw new Error(acc.lastError);
    } finally {
      this._syncingAccounts.delete(acc.id);
    }
  }

  async syncAll() {
    const enabled = this.accounts.filter(a => a.enabled);
    await Promise.allSettled(enabled.map(a => this.syncAccount(a.id)));
    this._checkStartPrompts();
    return {
      accounts: this.listAccounts(),
      upcoming: this.getUpcomingEvents()
    };
  }

  getUpcomingEvents(opts = {}) {
    const now = opts.nowMs ?? Date.now();
    const hoursAhead = opts.hoursAhead ?? 48;
    const cutoffEnd = now + hoursAhead * 3600 * 1000;
    const all = [];
    for (const acc of this.accounts) {
      if (!acc.enabled) continue;
      for (const ev of this.eventsByAccount.get(acc.id) || []) {
        if (ev.endMs < now - 5 * 60 * 1000) continue; // finished >5m ago
        if (ev.startMs > cutoffEnd) continue;
        all.push({
          ...ev,
          isLive: !ev.allDay && now >= ev.startMs - 2 * 60 * 1000 && now <= ev.endMs
        });
      }
    }
    all.sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? 1 : -1;
      return a.startMs - b.startMs;
    });
    return all.slice(0, 40);
  }

  /**
   * Find the best matching scheduled calendar event for a meeting starting or detected right now.
   */
  findMatchingEvent({ app = '', windowTitle = '', nowMs = Date.now() } = {}) {
    const appFam = normalizeAppFamily(app);
    const winWords = new Set(
      String(windowTitle || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !['microsoft', 'teams', 'zoom', 'meeting', 'google', 'meet', 'webex', 'slack', 'discord', 'call'].includes(w))
    );

    let best = null;
    let bestScore = 0;

    for (const acc of this.accounts) {
      if (!acc.enabled || acc.autoMatch === false) continue;
      for (const ev of this.eventsByAccount.get(acc.id) || []) {
        if (ev.allDay) continue;
        // Event must be happening now, starting within 15 min, or ended <=10 min ago
        if (nowMs < ev.startMs - 15 * 60 * 1000 || nowMs > ev.endMs + 10 * 60 * 1000) continue;

        let score = 0;
        const inProgress = nowMs >= ev.startMs - 5 * 60 * 1000 && nowMs <= ev.endMs;
        score += inProgress ? 50 : 20;

        if (appFam && ev.appHint && normalizeAppFamily(ev.appHint) === appFam) {
          score += 40;
        }
        if (winWords.size > 0) {
          const evLower = ev.title.toLowerCase();
          let overlap = 0;
          for (const w of winWords) {
            if (evLower.includes(w)) overlap++;
          }
          if (overlap > 0) score += Math.min(35, overlap * 15);
        }
        if (ev.joinUrl) score += 12;
        if (ev.participants.length > 0) score += 8;

        // Slight tie-break toward event whose start is closest to now
        const startDistMin = Math.abs(nowMs - ev.startMs) / 60000;
        score -= Math.min(10, startDistMin * 0.2);

        if (score > bestScore) {
          bestScore = score;
          best = ev;
        }
      }
    }

    return best;
  }

  _checkStartPrompts(nowMs = Date.now()) {
    for (const acc of this.accounts) {
      if (!acc.enabled || !acc.promptAtStart) continue;
      for (const ev of this.eventsByAccount.get(acc.id) || []) {
        if (ev.allDay) continue;
        if (!ev.joinUrl && ev.participants.length === 0) continue;
        if (nowMs < ev.startMs - 60 * 1000 || nowMs > ev.startMs + 2 * 60 * 1000) continue;
        if (this._promptedKeys.has(ev.id)) continue;
        this._promptedKeys.add(ev.id);
        this.onCalendarPrompt(ev);
        return; // At most one prompt at a time
      }
    }
    if (this._promptedKeys.size > 400) {
      const keep = [...this._promptedKeys].slice(-200);
      this._promptedKeys = new Set(keep);
    }
  }

  dismissCalendarEvent(eventId) {
    if (eventId) this._promptedKeys.add(String(eventId));
  }

  openJoinUrl(url) {
    const safe = sanitizeJoinUrl(url);
    if (!safe) throw new Error('Invalid or unsupported meeting join URL.');
    return this.openExternal(safe);
  }

  _emitUpdate() {
    const upcoming = this.getUpcomingEvents();
    // Write a non-secret public upcoming cache for the read-only Local MCP server
    const cachePath = path.join(this.voxaDir, 'upcoming-cache.json');
    const safeCache = JSON.stringify({
      updatedAt: new Date().toISOString(),
      events: upcoming.map(ev => ({
        title: ev.title,
        start: new Date(ev.startMs).toISOString(),
        end: new Date(ev.endMs).toISOString(),
        allDay: Boolean(ev.allDay),
        app: ev.appHint || '',
        account: ev.accountLabel || '',
        participants: ev.participants || []
      }))
    }, null, 2);
    fs.promises.mkdir(this.voxaDir, { recursive: true })
      .then(() => fs.promises.writeFile(cachePath, safeCache, 'utf8'))
      .catch(() => {});
    this.onUpdated({
      accounts: this.listAccounts(),
      upcoming
    });
  }
}

module.exports = { CalendarManager };
