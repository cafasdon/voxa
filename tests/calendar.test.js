'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { parseIcsEvents, extractMeetingJoinInfo, resolveIanaTimeZone } = require('../meetings/ics-parser');
const {
  validateRemoteUrl,
  sanitizeJoinUrl,
  redactCalendarError,
  startLoopbackOAuth
} = require('../meetings/calendar-providers');
const { CalendarManager } = require('../meetings/calendar-manager');

/* ---------- 1. RFC 5545 ICS Parser, Timezones, RRULE, EXDATE, RECURRENCE-ID, Join URLs ---------- */

test('ICS parser unfolds lines, resolves Windows/IANA TZIDs, expands RRULE with EXDATE/RECURRENCE-ID, and extracts join links & attendees', () => {
  assert.equal(resolveIanaTimeZone('GMT Standard Time'), 'Europe/London');
  assert.equal(resolveIanaTimeZone('E. South America Standard Time'), 'America/Sao_Paulo');
  assert.equal(resolveIanaTimeZone('America/New_York'), 'America/New_York');

  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup-weekly@bdrgroup.co.uk',
    'SUMMARY:Engineering Standup\\, Q4',
    'DTSTART;TZID="GMT Standard Time":20261214T093000',
    'DTEND;TZID="GMT Standard Time":20261214T100000',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5',
    'EXDATE;TZID="GMT Standard Time":20261216T093000',
    'X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc123',
    'ORGANIZER;CN="Owen Smith":mailto:owen@bdrgroup.co.uk',
    'ATTENDEE;CN="Don Quintian";PARTSTAT=ACCEPTED:mailto:r.quintian@bdrgroup.co.uk',
    'ATTENDEE;CN="Sarah Jones";PARTSTAT=ACCEPTED:mailto:sarah@bdrgroup.co.uk',
    'ATTENDEE;CN="Boardroom 1";CUTYPE=ROOM:mailto:room1@bdrgroup.co.uk',
    'ATTENDEE;CN="Declined Guest";PARTSTAT=DECLINED:mailto:no@bdrgroup.co.uk',
    'DESCRIPTION:Weekly sync line 1\\n',
    ' continued link info',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:standup-weekly@bdrgroup.co.uk',
    'RECURRENCE-ID;TZID="GMT Standard Time":20261218T093000',
    'SUMMARY:Engineering Standup (Rescheduled)',
    'DTSTART;TZID="GMT Standard Time":20261218T110000',
    'DTEND;TZID="GMT Standard Time":20261218T113000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:declined-by-me@bdrgroup.co.uk',
    'SUMMARY:Optional Lunch',
    'DTSTART:20261217T120000Z',
    'DTEND:20261217T130000Z',
    'ATTENDEE;CN="Don Quintian";PARTSTAT=DECLINED:mailto:r.quintian@bdrgroup.co.uk',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:google-meet-1@gmail.com',
    'SUMMARY:Client Demo',
    'DTSTART:20261217T150000Z',
    'DTEND:20261217T154500Z',
    'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const events = parseIcsEvents(ics, {
    windowStartMs: Date.UTC(2026, 11, 14, 0, 0, 0),
    windowEndMs: Date.UTC(2026, 11, 20, 23, 59, 59),
    userEmail: 'r.quintian@bdrgroup.co.uk'
  });

  // Expect: Mon Dec 14 09:30 (standup), Thu Dec 17 15:00 (Client Demo), Fri Dec 18 11:00 (rescheduled override)
  // Wed Dec 16 is excluded via EXDATE; Thu Dec 17 12:00 is declined by user; Fri Dec 18 09:30 is suppressed by RECURRENCE-ID
  assert.equal(events.length, 3);
  assert.equal(events[0].title, 'Engineering Standup, Q4');
  assert.equal(events[0].startMs, Date.UTC(2026, 11, 14, 9, 30, 0));
  assert.equal(events[0].appHint, 'Microsoft Teams');
  assert.match(events[0].joinUrl, /^https:\/\/teams\.microsoft\.com\/l\/meetup-join\//);
  const attNames = events[0].attendees.map(a => a.name);
  assert.ok(attNames.includes('Owen Smith'));
  assert.ok(attNames.includes('Sarah Jones'));
  assert.ok(!attNames.includes('Boardroom 1'), 'Room resources must be excluded');
  assert.ok(!attNames.includes('Declined Guest'), 'Declined guests must be excluded');

  assert.equal(events[1].title, 'Client Demo');
  assert.equal(events[1].appHint, 'Google Meet');
  assert.equal(events[1].joinUrl, 'https://meet.google.com/abc-defg-hij');

  assert.equal(events[2].title, 'Engineering Standup (Rescheduled)');
  assert.equal(events[2].startMs, Date.UTC(2026, 11, 18, 11, 0, 0));

  // Join URL extraction helper
  assert.equal(extractMeetingJoinInfo('Join https://company.zoom.us/j/123456789?pwd=xyz.').appHint, 'Zoom');
  assert.equal(extractMeetingJoinInfo('https://acme.webex.com/meet/jdoe').appHint, 'Webex');
});

/* ---------- 2. Security Validation & Redaction ---------- */

test('Calendar URL validation, join URL sanitization, and secret redaction reject unsafe inputs', () => {
  assert.equal(validateRemoteUrl('webcal://cal.example.com/feed.ics', { allowWebcal: true }), 'https://cal.example.com/feed.ics');
  assert.throws(() => validateRemoteUrl('file:///C:/Windows/win.ini', { allowWebcal: true }), /Unsupported URL scheme/);
  assert.throws(() => validateRemoteUrl('javascript:alert(1)', { allowWebcal: true }), /Unsupported URL scheme/);

  assert.equal(sanitizeJoinUrl('https://meet.google.com/abc-defg-hij'), 'https://meet.google.com/abc-defg-hij');
  assert.equal(sanitizeJoinUrl('msteams://teams.microsoft.com/l/meetup-join/123'), 'msteams://teams.microsoft.com/l/meetup-join/123');
  assert.equal(sanitizeJoinUrl('file:///C:/evil.exe'), '');
  assert.equal(sanitizeJoinUrl('javascript:alert(1)'), '');

  const redacted = redactCalendarError('Bearer ya29.secret_tok Basic dXNlcjpwYXNz private-abcdef123456789 refresh_token=1//xyz');
  assert.ok(!redacted.includes('ya29.secret_tok'));
  assert.ok(!redacted.includes('dXNlcjpwYXNz'));
  assert.ok(!redacted.includes('abcdef123456789'));
  assert.ok(!redacted.includes('1//xyz'));
});

/* ---------- 3. Loopback OAuth PKCE Server (state check + valid code) ---------- */

test('Loopback OAuth server rejects state mismatch and accepts matching code + PKCE verifier', async () => {
  // 1. State mismatch rejects cleanly
  let openedUrl = '';
  const badFlow = startLoopbackOAuth({
    buildAuthUrl: ({ redirectUri, state, codeChallenge }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&code_challenge=${codeChallenge}`,
    openExternal: url => {
      openedUrl = url;
      const u = new URL(url);
      const cb = new URL(u.searchParams.get('redirect_uri'));
      cb.searchParams.set('code', 'auth_code_1');
      cb.searchParams.set('state', 'wrong_state');
      http.get(cb.toString());
    }
  });
  await assert.rejects(() => badFlow.promise, /state mismatch/i);
  assert.ok(openedUrl.includes('code_challenge='));

  // 2. Valid callback resolves code + verifier
  const goodFlow = startLoopbackOAuth({
    buildAuthUrl: ({ redirectUri, state, codeChallenge }) =>
      `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&code_challenge=${codeChallenge}`,
    openExternal: url => {
      const u = new URL(url);
      const cb = new URL(u.searchParams.get('redirect_uri'));
      cb.searchParams.set('code', 'valid_code_42');
      cb.searchParams.set('state', u.searchParams.get('state'));
      http.get(cb.toString());
    }
  });
  const res = await goodFlow.promise;
  assert.equal(res.code, 'valid_code_42');
  assert.ok(res.verifier.length >= 40);
});

/* ---------- 4. CalendarManager: DPAPI Encryption, Multi-Account Sync (ICS + Google + M365 + CalDAV + Outlook), Matching & Prompts ---------- */

test('CalendarManager encrypts credentials at rest, syncs all 5 providers, matches active meetings, and fires start prompts', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-cal-mgr-'));
  const now = Date.now();
  const in5m = new Date(now + 5 * 60 * 1000).toISOString();
  const in35m = new Date(now + 35 * 60 * 1000).toISOString();
  const in10s = new Date(now + 10 * 1000).toISOString();
  const in30m = new Date(now + 30 * 60 * 1000).toISOString();
  const fmtIcsUtc = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

  // Mock Windows DPAPI safeStorage (simple reversible XOR/base64 tag so we prove plaintext never hits disk)
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from('ENC::' + Buffer.from(s, 'utf8').toString('base64'), 'utf8'),
    decryptString: buf => {
      const str = buf.toString('utf8');
      assert.ok(str.startsWith('ENC::'));
      return Buffer.from(str.slice(5), 'base64').toString('utf8');
    }
  };

  let googleRefreshCount = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    // 1. ICS feed
    if (u.includes('feed.example.com/private-secret999999/basic.ics')) {
      const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:ics-ev-1',
        'SUMMARY:Dentist Appointment',
        `DTSTART:${fmtIcsUtc(now + 2 * 3600 * 1000)}`,
        `DTEND:${fmtIcsUtc(now + 3 * 3600 * 1000)}`,
        'END:VEVENT',
        'END:VCALENDAR'
      ].join('\r\n');
      return { ok: true, status: 200, headers: new Headers(), text: async () => ics };
    }

    // 2. Google OAuth + API
    if (u === 'https://oauth2.googleapis.com/token') {
      const body = String(init.body || '');
      if (body.includes('grant_type=refresh_token')) googleRefreshCount++;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ access_token: 'ya29.goog_secret_tok', refresh_token: '1//goog_refresh_tok', expires_in: 3600 })
      };
    }
    if (u.includes('googleapis.com/oauth2/v2/userinfo')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ email: 'don@gmail.com' }) };
    }
    if (u.includes('calendar/v3/users/me/calendarList')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          items: [
            { id: 'primary', summary: 'Personal', primary: true },
            { id: 'family@group.calendar.google.com', summary: 'Family', primary: false }
          ]
        })
      };
    }
    if (u.includes('calendar/v3/calendars/primary/events')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          items: [{
            id: 'g_ev_1',
            summary: 'Product Roadmap Sync',
            start: { dateTime: in10s },
            end: { dateTime: in30m },
            hangoutLink: 'https://meet.google.com/xyz-abcd-efg',
            attendees: [
              { email: 'don@gmail.com', displayName: 'Don', self: true, responseStatus: 'accepted' },
              { email: 'alex@acme.com', displayName: 'Alex Rivera', responseStatus: 'accepted' }
            ]
          }]
        })
      };
    }

    // 3. Microsoft Graph OAuth + API
    if (u.includes('login.microsoftonline.com/') && u.includes('/oauth2/v2.0/token')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ access_token: 'eyJ.ms_secret_tok', refresh_token: '0.ms_refresh_tok', expires_in: 3600 })
      };
    }
    if (u.startsWith('https://graph.microsoft.com/v1.0/me?')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ mail: 'r.quintian@bdrgroup.co.uk' }) };
    }
    if (u.includes('graph.microsoft.com/v1.0/me/calendars?')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          value: [{ id: 'ms-primary', name: 'Calendar', isDefaultCalendar: true }]
        })
      };
    }
    if (u.includes('/calendarView?')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          value: [{
            id: 'ms_ev_1',
            subject: 'BDR Architecture Review',
            start: { dateTime: in5m.replace('Z', '') },
            end: { dateTime: in35m.replace('Z', '') },
            isAllDay: false,
            isCancelled: false,
            onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3abdr' },
            attendees: [
              { emailAddress: { name: 'Don', address: 'r.quintian@bdrgroup.co.uk' }, status: { response: 'accepted' } },
              { emailAddress: { name: 'Owen Brooks', address: 'owen@bdrgroup.co.uk' }, status: { response: 'accepted' } }
            ]
          }]
        })
      };
    }

    // 4. CalDAV (PROPFIND + REPORT)
    if (u.startsWith('https://caldav.icloud.com')) {
      if (method === 'PROPFIND' && u === 'https://caldav.icloud.com/') {
        return {
          ok: true,
          status: 207,
          headers: new Headers(),
          text: async () => '<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/12345/principal/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>'
        };
      }
      if (method === 'PROPFIND' && u.includes('/principal/')) {
        return {
          ok: true,
          status: 207,
          headers: new Headers(),
          text: async () => '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-home-set><d:href>/12345/calendars/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>'
        };
      }
      if (method === 'PROPFIND' && u.includes('/calendars/')) {
        return {
          ok: true,
          status: 207,
          headers: new Headers(),
          text: async () => `
            <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
              <d:response><d:href>/12345/calendars/home/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Home</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:propstat></d:response>
              <d:response><d:href>/12345/calendars/tasks/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Reminders</d:displayname><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:propstat></d:response>
            </d:multistatus>`
        };
      }
      if (method === 'REPORT' && u.includes('/calendars/home/')) {
        const ics = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:icloud-ev-1',
          'SUMMARY:Family Call',
          `DTSTART:${fmtIcsUtc(now + 4 * 3600 * 1000)}`,
          `DTEND:${fmtIcsUtc(now + 5 * 3600 * 1000)}`,
          'END:VEVENT',
          'END:VCALENDAR'
        ].join('\r\n');
        return {
          ok: true,
          status: 207,
          headers: new Headers(),
          text: async () => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-data>${ics}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`
        };
      }
    }

    throw new Error(`Unexpected mockFetch call: ${method} ${u}`);
  };

  const mockExecFile = (exe, args, opts, cb) => {
    if (args.includes('-ListCalendars')) {
      return cb(null, JSON.stringify({ ok: true, calendars: [{ id: 'WorkBox|Calendar', storeName: 'WorkBox', name: 'WorkBox — Calendar', primary: true }] }), '');
    }
    return cb(null, JSON.stringify({
      ok: true,
      events: [{
        uid: 'outlook-local-1',
        title: 'Local Exchange Sync',
        startMs: now + 6 * 3600 * 1000,
        endMs: now + 7 * 3600 * 1000,
        allDay: false,
        location: 'https://company.zoom.us/j/99887766',
        description: '',
        attendees: [{ name: 'Dan Taylor', email: '' }]
      }]
    }), '');
  };

  const autoCompleteOAuth = url => {
    const u = new URL(url);
    const cb = new URL(u.searchParams.get('redirect_uri'));
    cb.searchParams.set('code', 'oauth_test_code');
    cb.searchParams.set('state', u.searchParams.get('state'));
    http.get(cb.toString());
  };

  const prompts = [];
  const mgr = new CalendarManager({
    voxaDir: tmpDir,
    fetchImpl: mockFetch,
    execFileImpl: mockExecFile,
    safeStorage: mockSafeStorage,
    openExternal: autoCompleteOAuth,
    onCalendarPrompt: ev => prompts.push(ev),
    getMeName: () => 'Don'
  });

  try {
    // Add ALL 5 calendar integrations
    const icsAcc = await mgr.addAccount({ provider: 'ics', label: 'Personal ICS', icsUrl: 'https://feed.example.com/private-secret999999/basic.ics' });
    const gAcc = await mgr.addAccount({ provider: 'google', label: 'Personal Gmail', clientId: 'google-cid', promptAtStart: true });
    const msAcc = await mgr.addAccount({ provider: 'microsoft', label: 'BDR Work', clientId: 'ms-cid', tenant: 'common' });
    const davAcc = await mgr.addAccount({ provider: 'caldav', label: 'Apple iCloud', serverUrl: 'https://caldav.icloud.com', username: 'don@icloud.com', password: 'app-specific-secret-pass' });
    let outlookCount = 0;
    if (process.platform === 'win32') {
      await mgr.addAccount({ provider: 'outlook_local', label: 'Classic Outlook' });
      outlookCount = 1;
    }

    assert.equal(mgr.listAccounts().length, 4 + outlookCount);
    assert.equal(davAcc.calendars.length, 1, 'CalDAV discovery must skip VTODO-only Reminders calendar');

    // Verify DPAPI encryption on disk: ZERO plaintext secrets in calendars.json!
    const diskRaw = await fs.promises.readFile(path.join(tmpDir, 'calendars.json'), 'utf8');
    assert.ok(!diskRaw.includes('private-secret999999'), 'ICS secret URL must be encrypted on disk');
    assert.ok(!diskRaw.includes('ya29.goog_secret_tok'), 'Google access token must be encrypted on disk');
    assert.ok(!diskRaw.includes('eyJ.ms_secret_tok'), 'Microsoft access token must be encrypted on disk');
    assert.ok(!diskRaw.includes('app-specific-secret-pass'), 'CalDAV password must be encrypted on disk');

    // Verify public DTOs never expose raw secrets
    const pubJson = JSON.stringify(mgr.listAccounts());
    assert.ok(!pubJson.includes('private-secret999999'));
    assert.ok(!pubJson.includes('ya29.goog_secret_tok'));
    assert.ok(!pubJson.includes('app-specific-secret-pass'));
    assert.ok(icsAcc.maskedUrl.includes('feed.example.com'));

    // Active-event matching prefers app-matched event & excludes self from participants
    const teamsMatch = mgr.findMatchingEvent({ app: 'Microsoft Teams', windowTitle: 'BDR Architecture', nowMs: now });
    assert.ok(teamsMatch, 'Must match active BDR Teams meeting');
    assert.equal(teamsMatch.title, 'BDR Architecture Review');
    assert.deepEqual(teamsMatch.participants, ['Owen Brooks']);

    const meetMatch = mgr.findMatchingEvent({ app: 'Google Meet', windowTitle: 'Meet - xyz-abcd-efg', nowMs: now });
    assert.ok(meetMatch, 'Must match active Google Meet event');
    assert.equal(meetMatch.title, 'Product Roadmap Sync');
    assert.deepEqual(meetMatch.participants, ['Alex Rivera']);

    // Start-time prompt fires once for promptAtStart Google account, then stays suppressed
    mgr._checkStartPrompts(now);
    mgr._checkStartPrompts(now);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].title, 'Product Roadmap Sync');

    // Reload from disk and verify decrypted refresh-token flow works seamlessly
    const mgr2 = new CalendarManager({
      voxaDir: tmpDir,
      fetchImpl: mockFetch,
      execFileImpl: mockExecFile,
      safeStorage: mockSafeStorage,
      getMeName: () => 'Don'
    });
    mgr2.load();
    assert.equal(mgr2.accounts.length, 4 + outlookCount);
    const reloadedG = mgr2.accounts.find(a => a.id === gAcc.id);
    reloadedG.secrets.expiresAt = Date.now() - 5000; // force token refresh
    await mgr2.syncAccount(gAcc.id);
    assert.equal(googleRefreshCount, 1, 'Expired Google access token must refresh automatically after reload');

    // Unchecking all sub-calendars returns 0 events
    await mgr2.updateAccount(msAcc.id, { selectedCalendarIds: [] });
    assert.equal((mgr2.eventsByAccount.get(msAcc.id) || []).length, 0);

    // Verify openJoinUrl blocks unsafe schemes
    assert.throws(() => mgr2.openJoinUrl('file:///C:/Windows/notepad.exe'), /Invalid or unsupported/);
  } finally {
    mgr.stop();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
