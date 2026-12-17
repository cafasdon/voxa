'use strict';

const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');
const { parseIcsEvents, extractMeetingJoinInfo, cleanAttendeeName } = require('./ics-parser');

const MAX_ICS_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap

function redactCalendarError(msg) {
  return String(msg || 'Calendar error')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+\S+/gi, 'Basic [REDACTED]')
    .replace(/(access_token|refresh_token|client_secret|password)["']?\s*[:=]\s*["']?[^"'\s,&}]+/gi, '$1=[REDACTED]')
    .replace(/private-[a-zA-Z0-9_-]{8,}/g, 'private-[REDACTED]');
}

function validateRemoteUrl(raw, { allowWebcal = false } = {}) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Calendar URL is required.');
  if (allowWebcal && /^webcal:\/\//i.test(s)) {
    s = 'https://' + s.slice('webcal://'.length);
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('Invalid calendar URL.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`Unsupported URL scheme "${u.protocol}". Use https:// or webcal://.`);
  }
  return u.toString();
}

function maskUrlForDisplay(raw) {
  try {
    const u = new URL(validateRemoteUrl(raw, { allowWebcal: true }));
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs.length ? segs[segs.length - 1] : '';
    const safeTail = tail.length > 24 ? tail.slice(0, 12) + '…' : tail;
    return `${u.origin}/${segs.length > 1 ? '…/' : ''}${safeTail}`;
  } catch {
    return 'Configured URL';
  }
}

function sanitizeJoinUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'msteams:' || u.protocol === 'zoommtg:') {
      return u.toString();
    }
  } catch {}
  return '';
}

async function fetchTextWithCap(fetchImpl, url, opts = {}, maxBytes = MAX_ICS_BYTES) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 25000);
  try {
    const res = await fetchImpl(url, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      redirect: 'follow',
      signal: ac.signal
    });
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Calendar response exceeded 10 MB size limit.');
    }
    return { ok: res.ok, status: res.status, headers: res.headers, text };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Shared OAuth 2.0 PKCE Local Loopback Flow ---------- */

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createPkcePair() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function timingSafeStrEq(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Start a single-use 127.0.0.1 loopback HTTP server for OAuth 2.0 authorization code flow.
 */
function startLoopbackOAuth({ buildAuthUrl, openExternal, timeoutMs = 180000 }) {
  const { verifier, challenge } = createPkcePair();
  const expectedState = base64Url(crypto.randomBytes(24));
  let server = null;
  let timer = null;
  let settled = false;
  let rejectFn = null;

  const finish = (err, res, resolve, reject) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { server?.close(); } catch {}
    if (err) reject(err);
    else resolve(res);
  };

  const promise = new Promise((resolve, reject) => {
    rejectFn = reject;
    server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }
        const errCode = u.searchParams.get('error');
        const errDesc = u.searchParams.get('error_description');
        const code = u.searchParams.get('code');
        const state = u.searchParams.get('state');

        if (errCode) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body style="font-family:system-ui;background:#0b0a0b;color:#f7f2f5;padding:40px;text-align:center"><h2>Sign-in cancelled</h2><p>You can close this tab and return to Voxa.</p></body></html>');
          finish(new Error(redactCalendarError(errDesc || errCode)), null, resolve, reject);
          return;
        }
        if (!code || !timingSafeStrEq(state, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body style="font-family:system-ui;background:#0b0a0b;color:#f7f2f5;padding:40px;text-align:center"><h2>Invalid callback state</h2><p>Please try connecting again from Voxa.</p></body></html>');
          finish(new Error('OAuth state mismatch or missing authorization code.'), null, resolve, reject);
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:system-ui;background:#0b0a0b;color:#f7f2f5;padding:40px;text-align:center"><h2 style="color:#ff2e93">Connected to Voxa</h2><p>Your calendar is linked. You can close this browser tab.</p></body></html>');
        finish(null, { code, verifier, redirectUri: `http://127.0.0.1:${server.address().port}/callback` }, resolve, reject);
      } catch (e) {
        finish(e, null, resolve, reject);
      }
    });

    server.on('error', err => finish(err, null, resolve, reject));
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const authUrl = buildAuthUrl({ redirectUri, state: expectedState, codeChallenge: challenge });
      try {
        const parsed = new URL(authUrl);
        if (parsed.protocol !== 'https:') throw new Error('OAuth URL must use https://');
        openExternal(authUrl);
      } catch (err) {
        finish(err, null, resolve, reject);
        return;
      }
      timer = setTimeout(() => {
        finish(new Error('Calendar sign-in timed out after 3 minutes.'), null, resolve, reject);
      }, timeoutMs);
    });
  });

  return {
    promise,
    cancel: () => {
      if (!settled && rejectFn) {
        settled = true;
        clearTimeout(timer);
        try { server?.close(); } catch {}
        rejectFn(new Error('Calendar sign-in cancelled.'));
      }
    }
  };
}

/* ---------- 1. ICS / iCal URL Provider ---------- */

async function syncIcsAccount(account, { fetchImpl = global.fetch, windowStartMs, windowEndMs }) {
  const url = validateRemoteUrl(account.secrets?.icsUrl, { allowWebcal: true });
  const res = await fetchTextWithCap(fetchImpl, url, {
    headers: { Accept: 'text/calendar, text/plain, */*', 'User-Agent': 'Voxa/1.1' }
  });
  if (!res.ok) {
    throw new Error(`ICS feed HTTP ${res.status}`);
  }
  if (!/BEGIN:VCALENDAR/i.test(res.text)) {
    throw new Error('URL did not return a valid iCalendar (.ics) feed.');
  }
  const events = parseIcsEvents(res.text, {
    windowStartMs,
    windowEndMs,
    includeDeclined: account.includeDeclined,
    userEmail: account.email
  });
  return { events };
}

/* ---------- 2. Google Calendar Provider (OAuth 2.0 PKCE + REST v3) ---------- */

function buildGoogleAuthUrl({ clientId, redirectUri, state, codeChallenge }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function exchangeGoogleToken({ fetchImpl = global.fetch, clientId, clientSecret, code, verifier, redirectUri, refreshToken }) {
  const form = new URLSearchParams({ client_id: clientId });
  if (clientSecret) form.set('client_secret', clientSecret);
  if (refreshToken) {
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', refreshToken);
  } else {
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('code_verifier', verifier);
    form.set('redirect_uri', redirectUri);
  }
  const res = await fetchTextWithCap(fetchImpl, 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  const data = JSON.parse(res.text || '{}');
  if (!res.ok || !data.access_token) {
    throw new Error(`Google OAuth error (${res.status}): ${redactCalendarError(data.error_description || data.error || res.text.slice(0, 140))}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken || '',
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3500) * 1000
  };
}

async function ensureGoogleAccessToken(account, fetchImpl) {
  const sec = account.secrets || {};
  if (sec.accessToken && sec.expiresAt && Date.now() < sec.expiresAt - 90000) {
    return { accessToken: sec.accessToken, updatedSecrets: null };
  }
  if (!sec.refreshToken) {
    throw new Error('Google Calendar session expired. Reconnect this account in Settings.');
  }
  const refreshed = await exchangeGoogleToken({
    fetchImpl,
    clientId: account.clientId,
    clientSecret: sec.clientSecret,
    refreshToken: sec.refreshToken
  });
  return {
    accessToken: refreshed.accessToken,
    updatedSecrets: {
      ...sec,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt
    }
  };
}

async function fetchGoogleProfileAndCalendars(accessToken, fetchImpl = global.fetch) {
  let email = '';
  try {
    const uRes = await fetchTextWithCap(fetchImpl, 'https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (uRes.ok) email = JSON.parse(uRes.text || '{}').email || '';
  } catch {}

  const cRes = await fetchTextWithCap(fetchImpl, 'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!cRes.ok) {
    throw new Error(`Google Calendar list HTTP ${cRes.status}`);
  }
  const json = JSON.parse(cRes.text || '{}');
  const calendars = (json.items || []).map(c => ({
    id: c.id,
    name: c.summaryOverride || c.summary || c.id,
    primary: Boolean(c.primary),
    selected: Boolean(c.primary)
  }));
  return { email, calendars };
}

async function syncGoogleAccount(account, { fetchImpl = global.fetch, windowStartMs, windowEndMs }) {
  const { accessToken, updatedSecrets } = await ensureGoogleAccessToken(account, fetchImpl);
  const selectedIds = (account.calendars || []).filter(c => c.selected).map(c => c.id);
  if (account.calendars?.length && selectedIds.length === 0) return { events: [], updatedSecrets };
  const targetCals = selectedIds.length ? selectedIds : ['primary'];
  const timeMin = new Date(windowStartMs).toISOString();
  const timeMax = new Date(windowEndMs).toISOString();
  const userEmail = String(account.email || '').toLowerCase();

  const events = [];
  for (const calId of targetCals) {
    const qs = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      timeMin,
      timeMax,
      maxResults: '120'
    });
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?${qs.toString()}`;
    const res = await fetchTextWithCap(fetchImpl, url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) {
      throw new Error(`Google Calendar events HTTP ${res.status}`);
    }
    const json = JSON.parse(res.text || '{}');
    for (const item of json.items || []) {
      if (item.status === 'cancelled') continue;
      const startRaw = item.start?.dateTime || item.start?.date;
      const endRaw = item.end?.dateTime || item.end?.date;
      if (!startRaw) continue;
      const allDay = Boolean(item.start?.date && !item.start?.dateTime);
      const startMs = allDay ? new Date(`${startRaw}T00:00:00`).getTime() : new Date(startRaw).getTime();
      const endMs = endRaw
        ? (allDay ? new Date(`${endRaw}T00:00:00`).getTime() : new Date(endRaw).getTime())
        : startMs + (allDay ? 86400000 : 1800000);
      if (Number.isNaN(startMs)) continue;

      let userDeclined = false;
      const attendees = [];
      const seen = new Set();
      for (const att of item.attendees || []) {
        if (att.resource) continue;
        const em = String(att.email || '').toLowerCase();
        if (att.responseStatus === 'declined') {
          if (att.self || (userEmail && em === userEmail)) userDeclined = true;
          continue;
        }
        const name = cleanAttendeeName(att.displayName, att.email);
        if (!name || seen.has(em || name.toLowerCase())) continue;
        seen.add(em || name.toLowerCase());
        attendees.push({ name, email: em });
      }
      if (userDeclined && !account.includeDeclined) continue;

      const confUri = (item.conferenceData?.entryPoints || []).find(ep => ep.entryPointType === 'video')?.uri || '';
      const { joinUrl, appHint } = extractMeetingJoinInfo(item.hangoutLink, confUri, item.location, item.description);

      events.push({
        id: `${item.id || startMs}::${startMs}`,
        uid: item.iCalUID || item.id || String(startMs),
        title: String(item.summary || 'Untitled Event').trim(),
        startMs,
        endMs,
        allDay,
        location: String(item.location || '').trim(),
        joinUrl,
        appHint,
        attendees
      });
    }
  }
  events.sort((a, b) => a.startMs - b.startMs);
  return { events, updatedSecrets };
}

/* ---------- 3. Microsoft 365 / Outlook.com Provider (Graph OAuth 2.0 PKCE) ---------- */

function buildMicrosoftAuthUrl({ clientId, tenant = 'common', redirectUri, state, codeChallenge }) {
  const cleanTenant = String(tenant || 'common').trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'common';
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    response_mode: 'query',
    scope: 'offline_access Calendars.Read User.Read',
    prompt: 'select_account',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });
  return `https://login.microsoftonline.com/${encodeURIComponent(cleanTenant)}/oauth2/v2.0/authorize?${params.toString()}`;
}

async function exchangeMicrosoftToken({ fetchImpl = global.fetch, clientId, tenant = 'common', code, verifier, redirectUri, refreshToken }) {
  const cleanTenant = String(tenant || 'common').trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'common';
  const form = new URLSearchParams({
    client_id: clientId,
    scope: 'offline_access Calendars.Read User.Read'
  });
  if (refreshToken) {
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', refreshToken);
  } else {
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('code_verifier', verifier);
    form.set('redirect_uri', redirectUri);
  }
  const res = await fetchTextWithCap(fetchImpl, `https://login.microsoftonline.com/${encodeURIComponent(cleanTenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  const data = JSON.parse(res.text || '{}');
  if (!res.ok || !data.access_token) {
    throw new Error(`Microsoft OAuth error (${res.status}): ${redactCalendarError(data.error_description || data.error || res.text.slice(0, 140))}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken || '',
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3500) * 1000
  };
}

async function ensureMicrosoftAccessToken(account, fetchImpl) {
  const sec = account.secrets || {};
  if (sec.accessToken && sec.expiresAt && Date.now() < sec.expiresAt - 90000) {
    return { accessToken: sec.accessToken, updatedSecrets: null };
  }
  if (!sec.refreshToken) {
    throw new Error('Microsoft 365 session expired. Reconnect this account in Settings.');
  }
  const refreshed = await exchangeMicrosoftToken({
    fetchImpl,
    clientId: account.clientId,
    tenant: account.tenant || 'common',
    refreshToken: sec.refreshToken
  });
  return {
    accessToken: refreshed.accessToken,
    updatedSecrets: {
      ...sec,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt
    }
  };
}

async function fetchMicrosoftProfileAndCalendars(accessToken, fetchImpl = global.fetch) {
  let email = '';
  try {
    const uRes = await fetchTextWithCap(fetchImpl, 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (uRes.ok) {
      const me = JSON.parse(uRes.text || '{}');
      email = me.mail || me.userPrincipalName || '';
    }
  } catch {}

  const cRes = await fetchTextWithCap(fetchImpl, 'https://graph.microsoft.com/v1.0/me/calendars?$select=id,name,isDefaultCalendar&$top=50', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!cRes.ok) {
    throw new Error(`Microsoft Graph calendars HTTP ${cRes.status}`);
  }
  const json = JSON.parse(cRes.text || '{}');
  const calendars = (json.value || []).map(c => ({
    id: c.id,
    name: c.name || 'Calendar',
    primary: Boolean(c.isDefaultCalendar),
    selected: Boolean(c.isDefaultCalendar)
  }));
  return { email, calendars };
}

async function syncMicrosoftAccount(account, { fetchImpl = global.fetch, windowStartMs, windowEndMs }) {
  const { accessToken, updatedSecrets } = await ensureMicrosoftAccessToken(account, fetchImpl);
  const selectedIds = (account.calendars || []).filter(c => c.selected).map(c => c.id);
  if (account.calendars?.length && selectedIds.length === 0) return { events: [], updatedSecrets };
  const targets = selectedIds.length ? selectedIds : ['__default__'];
  const startDateTime = new Date(windowStartMs).toISOString();
  const endDateTime = new Date(windowEndMs).toISOString();

  const events = [];
  for (const calId of targets) {
    const qs = new URLSearchParams({
      startDateTime,
      endDateTime,
      $orderby: 'start/dateTime',
      $top: '120',
      $select: 'id,iCalUId,subject,start,end,isAllDay,isCancelled,location,onlineMeeting,onlineMeetingUrl,bodyPreview,attendees,organizer,responseStatus'
    });
    const basePath = calId === '__default__'
      ? 'https://graph.microsoft.com/v1.0/me/calendarView'
      : `https://graph.microsoft.com/v1.0/me/calendars/${encodeURIComponent(calId)}/calendarView`;
    const res = await fetchTextWithCap(fetchImpl, `${basePath}?${qs.toString()}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Prefer: 'outlook.timezone="UTC"'
      }
    });
    if (!res.ok) {
      throw new Error(`Microsoft Graph calendarView HTTP ${res.status}`);
    }
    const json = JSON.parse(res.text || '{}');
    for (const item of json.value || []) {
      if (item.isCancelled) continue;
      if (!account.includeDeclined && item.responseStatus?.response === 'declined') continue;
      const startIso = item.start?.dateTime ? (item.start.dateTime.endsWith('Z') ? item.start.dateTime : `${item.start.dateTime}Z`) : '';
      const endIso = item.end?.dateTime ? (item.end.dateTime.endsWith('Z') ? item.end.dateTime : `${item.end.dateTime}Z`) : '';
      if (!startIso) continue;
      const startMs = new Date(startIso).getTime();
      const endMs = endIso ? new Date(endIso).getTime() : startMs + 1800000;
      if (Number.isNaN(startMs)) continue;

      const attendees = [];
      const seen = new Set();
      const pushGraphPerson = (ea, status) => {
        if (!ea) return;
        if (status === 'declined') return;
        const em = String(ea.address || '').toLowerCase();
        const name = cleanAttendeeName(ea.name, ea.address);
        if (!name || seen.has(em || name.toLowerCase())) return;
        seen.add(em || name.toLowerCase());
        attendees.push({ name, email: em });
      };
      if (item.organizer?.emailAddress) pushGraphPerson(item.organizer.emailAddress, '');
      for (const att of item.attendees || []) {
        if (att.type === 'resource') continue;
        pushGraphPerson(att.emailAddress, att.status?.response);
      }

      const loc = String(item.location?.displayName || '').trim();
      const { joinUrl, appHint } = extractMeetingJoinInfo(
        item.onlineMeeting?.joinUrl,
        item.onlineMeetingUrl,
        loc,
        item.bodyPreview
      );

      events.push({
        id: `${item.id || startMs}::${startMs}`,
        uid: item.iCalUId || item.id || String(startMs),
        title: String(item.subject || 'Untitled Event').trim(),
        startMs,
        endMs,
        allDay: Boolean(item.isAllDay),
        location: loc,
        joinUrl,
        appHint,
        attendees
      });
    }
  }
  events.sort((a, b) => a.startMs - b.startMs);
  return { events, updatedSecrets };
}

/* ---------- 4. CalDAV Provider (Apple iCloud, Fastmail, Nextcloud, Generic RFC 4791) ---------- */

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractXmlTagTexts(xml, localTag) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localTag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localTag}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    out.push(decodeXmlEntities(m[1]).trim());
  }
  return out;
}

function parseDavResponses(xml) {
  const blocks = [];
  const re = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    blocks.push(m[1]);
  }
  return blocks;
}

function resolveDavUrl(baseUrl, href) {
  try {
    return new URL(String(href || '').trim(), baseUrl).toString();
  } catch {
    return '';
  }
}

function makeBasicAuthHeader(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}

async function discoverCalDavCalendars({ serverUrl, username, password, fetchImpl = global.fetch }) {
  const baseUrl = validateRemoteUrl(serverUrl);
  const auth = makeBasicAuthHeader(username, password);
  const davReq = (url, method, depth, body) => fetchTextWithCap(fetchImpl, url, {
    method,
    headers: {
      Authorization: auth,
      Depth: String(depth),
      'Content-Type': 'application/xml; charset=utf-8'
    },
    body
  });

  // Step 1: Discover current-user-principal (or fall back directly to baseUrl)
  let principalUrl = baseUrl;
  try {
    const pRes = await davReq(
      baseUrl,
      'PROPFIND',
      0,
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>'
    );
    if (pRes.status === 401 || pRes.status === 403) {
      throw new Error('CalDAV authentication failed. Check username and app-specific password.');
    }
    if (pRes.ok || pRes.status === 207) {
      const cupBlock = extractXmlTagTexts(pRes.text, 'current-user-principal')[0] || '';
      const href = extractXmlTagTexts(cupBlock, 'href')[0];
      if (href) principalUrl = resolveDavUrl(baseUrl, href) || baseUrl;
    }
  } catch (err) {
    if (/authentication failed/i.test(err.message)) throw err;
  }

  // Step 2: Discover calendar-home-set
  let homeUrl = principalUrl;
  try {
    const hRes = await davReq(
      principalUrl,
      'PROPFIND',
      0,
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>'
    );
    if (hRes.ok || hRes.status === 207) {
      const homeBlock = extractXmlTagTexts(hRes.text, 'calendar-home-set')[0] || '';
      const href = extractXmlTagTexts(homeBlock, 'href')[0];
      if (href) homeUrl = resolveDavUrl(principalUrl, href) || principalUrl;
    }
  } catch {}

  // Step 3: List calendar collections at Depth: 1
  const listRes = await davReq(
    homeUrl,
    'PROPFIND',
    1,
    '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/><c:supported-calendar-component-set/></d:prop></d:propfind>'
  );
  if (listRes.status === 401 || listRes.status === 403) {
    throw new Error('CalDAV authentication failed. Check username and app-specific password.');
  }
  if (!listRes.ok && listRes.status !== 207) {
    throw new Error(`CalDAV discovery failed (HTTP ${listRes.status}).`);
  }

  const calendars = [];
  const seenUrls = new Set();
  for (const block of parseDavResponses(listRes.text)) {
    const isCal = /<(?:[a-zA-Z0-9_-]+:)?calendar\b/i.test(block);
    if (!isCal) continue;
    // Skip reminder/task-only calendars (VTODO only)
    const compBlock = extractXmlTagTexts(block, 'supported-calendar-component-set')[0] || '';
    if (compBlock && !/name\s*=\s*["']VEVENT["']/i.test(compBlock)) continue;
    const href = extractXmlTagTexts(block, 'href')[0];
    const calUrl = resolveDavUrl(homeUrl, href);
    if (!calUrl || seenUrls.has(calUrl)) continue;
    seenUrls.add(calUrl);
    const name = extractXmlTagTexts(block, 'displayname')[0] || calUrl.split('/').filter(Boolean).pop() || 'Calendar';
    calendars.push({
      id: calUrl,
      name,
      primary: calendars.length === 0,
      selected: true
    });
  }

  if (calendars.length === 0) {
    // Allow direct single-calendar URL fallback
    calendars.push({ id: homeUrl, name: 'Calendar', primary: true, selected: true });
  }
  return { calendars };
}

function toCalDavUtcStamp(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

async function syncCalDavAccount(account, { fetchImpl = global.fetch, windowStartMs, windowEndMs }) {
  const sec = account.secrets || {};
  const auth = makeBasicAuthHeader(account.username || '', sec.password || '');
  const selected = (account.calendars || []).filter(c => c.selected).map(c => c.id);
  if (account.calendars?.length && selected.length === 0) return { events: [] };
  const targets = selected.length ? selected : [validateRemoteUrl(account.serverUrl)];

  const startStamp = toCalDavUtcStamp(windowStartMs);
  const endStamp = toCalDavUtcStamp(windowEndMs);
  const reportBody = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">',
    '  <d:prop><d:getetag/><c:calendar-data/></d:prop>',
    '  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">',
    `    <c:time-range start="${startStamp}" end="${endStamp}"/>`,
    '  </c:comp-filter></c:comp-filter></c:filter>',
    '</c:calendar-query>'
  ].join('\n');

  const events = [];
  for (const calUrl of targets) {
    const safeUrl = validateRemoteUrl(calUrl);
    const res = await fetchTextWithCap(fetchImpl, safeUrl, {
      method: 'REPORT',
      headers: {
        Authorization: auth,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8'
      },
      body: reportBody
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error('CalDAV authentication failed. Check username and password.');
    }
    if (!res.ok && res.status !== 207) {
      throw new Error(`CalDAV REPORT HTTP ${res.status}`);
    }
    const icsPayloads = extractXmlTagTexts(res.text, 'calendar-data');
    for (const ics of icsPayloads) {
      if (!/BEGIN:VCALENDAR/i.test(ics)) continue;
      const parsed = parseIcsEvents(ics, {
        windowStartMs,
        windowEndMs,
        includeDeclined: account.includeDeclined,
        userEmail: account.email || account.username
      });
      events.push(...parsed);
    }
  }
  events.sort((a, b) => a.startMs - b.startMs);
  return { events };
}

/* ---------- 5. Windows Classic Outlook Local COM Provider ---------- */

function runOutlookScript(scriptPath, args, execFileImpl = cp.execFile) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'Local Outlook integration is only available on Windows.' });
  }
  return new Promise(resolve => {
    execFileImpl(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { timeout: 25000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const line = String(stdout || '').trim().split(/\r?\n/).reverse().find(l => l.startsWith('{'));
        if (line) {
          try {
            return resolve(JSON.parse(line));
          } catch {}
        }
        resolve({ ok: false, error: redactCalendarError(stderr || err?.message || 'Outlook helper failed') });
      }
    );
  });
}

async function discoverOutlookCalendars({ scriptPath, execFileImpl }) {
  const res = await runOutlookScript(scriptPath, ['-ListCalendars'], execFileImpl);
  if (!res.ok) throw new Error(res.error || 'Could not read Classic Outlook calendars.');
  const calendars = (res.calendars || []).map((c, idx) => ({
    id: c.id,
    name: c.name,
    storeName: c.storeName || '',
    primary: Boolean(c.primary || idx === 0),
    selected: Boolean(c.primary || idx === 0)
  }));
  return { calendars };
}

async function syncOutlookAccount(account, { scriptPath, execFileImpl, windowStartMs, windowEndMs }) {
  const selected = (account.calendars || []).filter(c => c.selected);
  if (account.calendars?.length && selected.length === 0) return { events: [] };
  const targets = selected.length ? selected : [{ id: '' }];
  const startIso = new Date(windowStartMs).toISOString();
  const endIso = new Date(windowEndMs).toISOString();

  const events = [];
  for (const cal of targets) {
    const args = [`-StartIso:${startIso}`, `-EndIso:${endIso}`];
    if (cal.id && cal.id.includes('|')) {
      const sep = cal.id.indexOf('|');
      args.push(`-StoreName:${cal.id.slice(0, sep)}`, `-FolderName:${cal.id.slice(sep + 1)}`);
    }
    const res = await runOutlookScript(scriptPath, args, execFileImpl);
    if (!res.ok) throw new Error(res.error || 'Could not read Classic Outlook events.');
    for (const item of res.events || []) {
      const { joinUrl, appHint } = extractMeetingJoinInfo(item.location, item.description);
      events.push({
        id: `${item.uid || item.startMs}::${item.startMs}`,
        uid: item.uid || String(item.startMs),
        title: String(item.title || 'Untitled Event').trim(),
        startMs: Number(item.startMs),
        endMs: Number(item.endMs),
        allDay: Boolean(item.allDay),
        location: String(item.location || '').trim(),
        joinUrl,
        appHint,
        attendees: Array.isArray(item.attendees) ? item.attendees : []
      });
    }
  }
  events.sort((a, b) => a.startMs - b.startMs);
  return { events };
}

module.exports = {
  redactCalendarError,
  validateRemoteUrl,
  maskUrlForDisplay,
  sanitizeJoinUrl,
  createPkcePair,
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
};
