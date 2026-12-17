'use strict';

/**
 * Pure zero-dependency RFC 5545 iCalendar (.ics) parser, timezone resolver,
 * RRULE/EXDATE/RECURRENCE-ID expander, and video-meeting join-link extractor.
 */

// Common Windows TZID -> IANA timezone mapping (Outlook/Exchange/M365 ICS exports use Windows TZIDs)
const WINDOWS_TO_IANA = {
  'utc': 'UTC',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Budapest',
  'romance standard time': 'Europe/Paris',
  'central european standard time': 'Europe/Warsaw',
  'gtb standard time': 'Europe/Bucharest',
  'e. europe standard time': 'Europe/Chisinau',
  'fle standard time': 'Europe/Kiev',
  'turkey standard time': 'Europe/Istanbul',
  'russian standard time': 'Europe/Moscow',
  'israel standard time': 'Asia/Jerusalem',
  'arabian standard time': 'Asia/Dubai',
  'india standard time': 'Asia/Kolkata',
  'singapore standard time': 'Asia/Singapore',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'korea standard time': 'Asia/Seoul',
  'aus eastern standard time': 'Australia/Sydney',
  'new zealand standard time': 'Pacific/Auckland',
  'e. south america standard time': 'America/Sao_Paulo',
  'sa eastern standard time': 'America/Cayenne',
  'argentina standard time': 'America/Buenos_Aires',
  'atlantic standard time': 'America/Halifax',
  'eastern standard time': 'America/New_York',
  'us eastern standard time': 'America/Indianapolis',
  'central standard time': 'America/Chicago',
  'central standard time (mexico)': 'America/Mexico_City',
  'mountain standard time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix',
  'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu'
};

const WEEKDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

const JOIN_URL_RULES = [
  { app: 'Microsoft Teams', re: /https:\/\/teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet)\/[^\s<>"')]+/i },
  { app: 'Zoom', re: /https:\/\/(?:[a-z0-9-]+\.)?zoom\.(?:us|gov)\/(?:j|w|my)\/[^\s<>"')]+/i },
  { app: 'Google Meet', re: /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:\?[^\s<>"')]+)?/i },
  { app: 'Webex', re: /https:\/\/[a-z0-9-]+\.webex\.com\/(?:meet|join|[a-z0-9-]+\/j\.php)[^\s<>"')]+/i },
  { app: 'Slack Huddle', re: /https:\/\/app\.slack\.com\/huddle\/[^\s<>"')]+/i },
  { app: 'Whereby', re: /https:\/\/whereby\.com\/[a-z0-9_-]+/i },
  { app: 'Jitsi Meet', re: /https:\/\/meet\.jit\.si\/[^\s<>"')]+/i },
  { app: 'Amazon Chime', re: /https:\/\/chime\.aws\/[0-9]+/i }
];

function extractMeetingJoinInfo(...texts) {
  const blob = texts.filter(Boolean).join('\n');
  if (!blob) return { joinUrl: '', appHint: '' };
  for (const rule of JOIN_URL_RULES) {
    const m = blob.match(rule.re);
    if (m) {
      const cleanUrl = m[0].replace(/[.,;>)\]]+$/, '');
      return { joinUrl: cleanUrl, appHint: rule.app };
    }
  }
  return { joinUrl: '', appHint: '' };
}

function resolveIanaTimeZone(rawTz) {
  const s = String(rawTz || '').replace(/^["']|["']$/g, '').trim();
  if (!s) return '';
  const win = WINDOWS_TO_IANA[s.toLowerCase()];
  if (win) return win;
  // Strip Microsoft prefix like "(UTC+00:00) Dublin, Edinburgh, Lisbon, London"
  const lower = s.toLowerCase();
  if (lower === 'gmt' || lower === 'z' || lower === 'etc/utc' || lower === 'etc/gmt') return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: s });
    return s;
  } catch {
    return '';
  }
}

/**
 * Convert wall-clock Y/M/D H:m:s in a named IANA timezone to UTC milliseconds.
 */
function zonedWallClockToUtcMs(year, month, day, hour, min, sec, ianaTz) {
  const guessUtc = Date.UTC(year, month - 1, day, hour, min, sec);
  if (!ianaTz || ianaTz === 'UTC') return guessUtc;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: ianaTz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    const partsToUtc = ms => {
      const p = {};
      for (const item of fmt.formatToParts(new Date(ms))) {
        if (item.type !== 'literal') p[item.type] = Number(item.value);
      }
      const h = p.hour === 24 ? 0 : p.hour;
      return Date.UTC(p.year, p.month - 1, p.day, h, p.minute, p.second);
    };
    const offset1 = partsToUtc(guessUtc) - guessUtc;
    const candidate = guessUtc - offset1;
    const offset2 = partsToUtc(candidate) - candidate;
    return guessUtc - offset2;
  } catch {
    return new Date(year, month - 1, day, hour, min, sec).getTime();
  }
}

function parseIcsDateValue(val, params = {}) {
  const s = String(val || '').trim();
  if (!s) return null;

  // All-day DATE format: YYYYMMDD
  const dateOnly = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    const y = Number(dateOnly[1]), m = Number(dateOnly[2]), d = Number(dateOnly[3]);
    return {
      ms: new Date(y, m - 1, d, 0, 0, 0).getTime(),
      allDay: true,
      tz: '',
      parts: { y, m, d, H: 0, M: 0, S: 0 }
    };
  }

  // DATE-TIME format: YYYYMMDDTHHMMSS[Z]
  const dt = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i);
  if (!dt) return null;
  const y = Number(dt[1]), m = Number(dt[2]), d = Number(dt[3]);
  const H = Number(dt[4]), M = Number(dt[5]), S = Number(dt[6]);
  const isUtc = Boolean(dt[7]);
  const tz = isUtc ? 'UTC' : resolveIanaTimeZone(params.TZID);

  let ms;
  if (isUtc) {
    ms = Date.UTC(y, m - 1, d, H, M, S);
  } else if (tz) {
    ms = zonedWallClockToUtcMs(y, m - 1 + 1, d, H, M, S, tz);
  } else {
    ms = new Date(y, m - 1, d, H, M, S).getTime();
  }
  return { ms, allDay: false, tz, parts: { y, m, d, H, M, S } };
}

function parseIcsDurationMs(dur) {
  const s = String(dur || '').trim();
  const m = s.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = Number(m[2] || 0);
  const days = Number(m[3] || 0);
  const hours = Number(m[4] || 0);
  const mins = Number(m[5] || 0);
  const secs = Number(m[6] || 0);
  return sign * (((weeks * 7 + days) * 86400 + hours * 3600 + mins * 60 + secs) * 1000);
}

function unescapeIcsText(s) {
  return String(s || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function unfoldIcsLines(rawText) {
  const normalized = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const out = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      out.push(line);
    }
  }
  return out;
}

function parseContentLine(line) {
  // Split first unquoted ':'
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;

  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  // Split left on unquoted ';'
  const parts = [];
  let cur = '';
  inQuotes = false;
  for (let i = 0; i < left.length; i++) {
    const ch = left[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (ch === ';' && !inQuotes) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);

  const name = parts[0].trim().toUpperCase();
  const params = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) {
      const k = parts[i].slice(0, eq).trim().toUpperCase();
      const v = parts[i].slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
      params[k] = v;
    }
  }
  return { name, params, value };
}

function parseRrule(str) {
  const out = {};
  for (const part of String(str || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
  }
  return out;
}

function parseByDayToken(tok) {
  const m = String(tok || '').trim().toUpperCase().match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
  if (!m) return null;
  return { nth: m[1] ? Number(m[1]) : 0, dow: WEEKDAY_MAP[m[2]] };
}

function makeOccurrenceMs(startInfo, y, m, d) {
  const { H, M, S } = startInfo.parts;
  if (startInfo.allDay) return new Date(y, m - 1, d, 0, 0, 0).getTime();
  if (startInfo.tz === 'UTC') return Date.UTC(y, m - 1, d, H, M, S);
  if (startInfo.tz) return zonedWallClockToUtcMs(y, m, d, H, M, S, startInfo.tz);
  return new Date(y, m - 1, d, H, M, S).getTime();
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Expand an RFC 5545 RRULE within [windowStartMs, windowEndMs].
 * Supports DAILY, WEEKLY, MONTHLY (including BYDAY / BYMONTHDAY), YEARLY, INTERVAL, COUNT, UNTIL.
 */
function expandRrule(startInfo, rruleStr, durationMs, windowStartMs, windowEndMs, exdateSet) {
  const rule = parseRrule(rruleStr);
  const freq = (rule.FREQ || '').toUpperCase();
  if (!freq) return [startInfo.ms];

  const interval = Math.max(1, Number(rule.INTERVAL || 1) || 1);
  const maxCount = rule.COUNT ? Math.max(1, Number(rule.COUNT) || 1) : Infinity;
  let untilMs = Infinity;
  if (rule.UNTIL) {
    const u = parseIcsDateValue(rule.UNTIL, {});
    if (u) {
      untilMs = u.allDay ? u.ms + 86400000 - 1 : u.ms;
    }
  }
  const hardEndMs = Math.min(windowEndMs, untilMs);
  if (startInfo.ms > hardEndMs) return [];

  const byDays = rule.BYDAY ? rule.BYDAY.split(',').map(parseByDayToken).filter(Boolean) : [];
  const byMonthDays = rule.BYMONTHDAY ? rule.BYMONTHDAY.split(',').map(Number).filter(n => Number.isFinite(n) && n !== 0) : [];

  const results = [];
  let emittedCount = 0;
  let safetySteps = 0;
  const MAX_STEPS = 4000;

  const consider = occMs => {
    if (occMs < startInfo.ms) return true;
    if (occMs > untilMs) return false;
    emittedCount++;
    if (emittedCount > maxCount) return false;
    if (occMs > windowEndMs) return false;
    if (occMs + durationMs >= windowStartMs && !exdateSet.has(occMs)) {
      results.push(occMs);
    }
    return emittedCount < maxCount;
  };

  const base = startInfo.parts;

  if (freq === 'DAILY') {
    const baseDayUtc = Date.UTC(base.y, base.m - 1, base.d);
    let step = 0;
    // Fast-forward near windowStartMs when no COUNT limit
    if (!Number.isFinite(maxCount) && baseDayUtc < windowStartMs - durationMs - 86400000 * 2) {
      const diffDays = Math.floor((windowStartMs - durationMs - baseDayUtc) / 86400000);
      step = Math.max(0, Math.floor(diffDays / interval) - 1);
    }
    while (safetySteps++ < MAX_STEPS) {
      const dt = new Date(baseDayUtc + step * interval * 86400000);
      const occMs = makeOccurrenceMs(startInfo, dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
      if (byDays.length && !byDays.some(b => b.dow === dt.getUTCDay())) {
        step++;
        if (occMs > hardEndMs) break;
        continue;
      }
      if (!consider(occMs)) break;
      step++;
    }
  } else if (freq === 'WEEKLY') {
    const baseDate = new Date(Date.UTC(base.y, base.m - 1, base.d));
    const baseDow = baseDate.getUTCDay();
    const weekStartUtc = baseDate.getTime() - baseDow * 86400000;
    const targetDows = byDays.length
      ? [...new Set(byDays.map(b => b.dow))].sort((a, b) => a - b)
      : [baseDow];
    let weekStep = 0;
    if (!Number.isFinite(maxCount) && weekStartUtc < windowStartMs - durationMs - 86400000 * 14) {
      const diffWeeks = Math.floor((windowStartMs - durationMs - weekStartUtc) / (7 * 86400000));
      weekStep = Math.max(0, Math.floor(diffWeeks / interval) - 1);
    }
    let done = false;
    while (!done && safetySteps++ < MAX_STEPS) {
      const curWeekStart = weekStartUtc + weekStep * interval * 7 * 86400000;
      for (const dow of targetDows) {
        const dt = new Date(curWeekStart + dow * 86400000);
        const occMs = makeOccurrenceMs(startInfo, dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
        if (occMs < startInfo.ms) continue;
        if (!consider(occMs)) { done = true; break; }
      }
      weekStep++;
    }
  } else if (freq === 'MONTHLY') {
    let monthIdx = 0;
    if (!Number.isFinite(maxCount) && startInfo.ms < windowStartMs - durationMs - 86400000 * 40) {
      const wStart = new Date(windowStartMs - durationMs);
      const approxMonths = (wStart.getUTCFullYear() - base.y) * 12 + (wStart.getUTCMonth() + 1 - base.m);
      monthIdx = Math.max(0, Math.floor(approxMonths / interval) - 1);
    }
    let done = false;
    while (!done && safetySteps++ < MAX_STEPS) {
      const totalM = (base.y * 12 + (base.m - 1)) + monthIdx * interval;
      const y = Math.floor(totalM / 12);
      const m = (totalM % 12) + 1;
      const dim = daysInMonth(y, m);
      const candidateDays = [];
      if (byDays.length) {
        for (const bd of byDays) {
          const matching = [];
          for (let d = 1; d <= dim; d++) {
            if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === bd.dow) matching.push(d);
          }
          if (bd.nth > 0 && matching[bd.nth - 1]) candidateDays.push(matching[bd.nth - 1]);
          else if (bd.nth < 0 && matching[matching.length + bd.nth]) candidateDays.push(matching[matching.length + bd.nth]);
          else if (bd.nth === 0) candidateDays.push(...matching);
        }
      } else if (byMonthDays.length) {
        for (const md of byMonthDays) {
          const d = md > 0 ? md : dim + 1 + md;
          if (d >= 1 && d <= dim) candidateDays.push(d);
        }
      } else if (base.d <= dim) {
        candidateDays.push(base.d);
      }
      const uniqueDays = [...new Set(candidateDays)].sort((a, b) => a - b);
      for (const d of uniqueDays) {
        const occMs = makeOccurrenceMs(startInfo, y, m, d);
        if (occMs < startInfo.ms) continue;
        if (!consider(occMs)) { done = true; break; }
      }
      if (Date.UTC(y, m - 1, 1) > hardEndMs) break;
      monthIdx++;
    }
  } else if (freq === 'YEARLY') {
    let yearStep = 0;
    if (!Number.isFinite(maxCount)) {
      const wStart = new Date(windowStartMs - durationMs);
      const diffYears = wStart.getUTCFullYear() - base.y;
      yearStep = Math.max(0, Math.floor(diffYears / interval) - 1);
    }
    while (safetySteps++ < MAX_STEPS) {
      const y = base.y + yearStep * interval;
      const dim = daysInMonth(y, base.m);
      if (base.d <= dim) {
        const occMs = makeOccurrenceMs(startInfo, y, base.m, base.d);
        if (!consider(occMs)) break;
      }
      if (Date.UTC(y, 0, 1) > hardEndMs) break;
      yearStep++;
    }
  } else {
    if (startInfo.ms + durationMs >= windowStartMs && startInfo.ms <= windowEndMs && !exdateSet.has(startInfo.ms)) {
      results.push(startInfo.ms);
    }
  }

  return results;
}

function cleanAttendeeName(rawCn, rawVal) {
  const email = String(rawVal || '').replace(/^mailto:/i, '').trim();
  const cn = String(rawCn || '').replace(/^["']|["']$/g, '').trim();
  if (cn && !/@/.test(cn)) return cn;
  const src = cn || email;
  if (!src) return '';
  if (src.includes('@')) {
    const local = src.split('@')[0];
    return local
      .replace(/[._-]+/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim();
  }
  return src;
}

/**
 * Parse an ICS document and return normalized calendar events intersecting [windowStartMs, windowEndMs].
 */
function parseIcsEvents(icsText, opts = {}) {
  const now = Date.now();
  const windowStartMs = opts.windowStartMs ?? (now - 2 * 3600 * 1000);
  const windowEndMs = opts.windowEndMs ?? (now + 7 * 86400 * 1000);
  const includeDeclined = Boolean(opts.includeDeclined);
  const userEmail = String(opts.userEmail || '').trim().toLowerCase();

  const lines = unfoldIcsLines(icsText);
  const rawEvents = [];
  let inEvent = false;
  let inAlarm = false;
  let cur = null;

  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true;
      inAlarm = false;
      cur = { props: [], attendees: [], exdates: [] };
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur) rawEvents.push(cur);
      inEvent = false;
      inAlarm = false;
      cur = null;
      continue;
    }
    if (!inEvent || !cur) continue;
    if (upper === 'BEGIN:VALARM') { inAlarm = true; continue; }
    if (upper === 'END:VALARM') { inAlarm = false; continue; }
    if (inAlarm) continue;

    const parsed = parseContentLine(line);
    if (!parsed) continue;
    if (parsed.name === 'ATTENDEE') {
      cur.attendees.push(parsed);
    } else if (parsed.name === 'EXDATE') {
      for (const item of parsed.value.split(',')) {
        const d = parseIcsDateValue(item, parsed.params);
        if (d) cur.exdates.push(d.ms);
      }
    } else {
      cur.props.push(parsed);
    }
  }

  const getProp = (ev, name) => ev.props.find(p => p.name === name);

  // Track RECURRENCE-ID overrides so master RRULE occurrences at those timestamps are suppressed
  const overridesByUid = new Map();
  for (const ev of rawEvents) {
    const uid = getProp(ev, 'UID')?.value?.trim();
    const recIdProp = getProp(ev, 'RECURRENCE-ID');
    if (uid && recIdProp) {
      const recDate = parseIcsDateValue(recIdProp.value, recIdProp.params);
      if (recDate) {
        if (!overridesByUid.has(uid)) overridesByUid.set(uid, new Set());
        overridesByUid.get(uid).add(recDate.ms);
      }
    }
  }

  const normalized = [];

  for (const ev of rawEvents) {
    const status = (getProp(ev, 'STATUS')?.value || '').trim().toUpperCase();
    if (status === 'CANCELLED') continue;

    const startProp = getProp(ev, 'DTSTART');
    if (!startProp) continue;
    const startInfo = parseIcsDateValue(startProp.value, startProp.params);
    if (!startInfo) continue;

    const endProp = getProp(ev, 'DTEND');
    const durProp = getProp(ev, 'DURATION');
    let durationMs = startInfo.allDay ? 86400000 : 30 * 60 * 1000;
    if (endProp) {
      const endInfo = parseIcsDateValue(endProp.value, endProp.params);
      if (endInfo && endInfo.ms > startInfo.ms) durationMs = endInfo.ms - startInfo.ms;
    } else if (durProp) {
      const d = parseIcsDurationMs(durProp.value);
      if (d > 0) durationMs = d;
    }

    const uid = getProp(ev, 'UID')?.value?.trim() || `ics_${startInfo.ms}_${Math.random().toString(36).slice(2, 7)}`;
    const title = unescapeIcsText(getProp(ev, 'SUMMARY')?.value || '').trim() || 'Untitled Event';
    const location = unescapeIcsText(getProp(ev, 'LOCATION')?.value || '').trim();
    const description = unescapeIcsText(getProp(ev, 'DESCRIPTION')?.value || '').trim();
    const urlProp = getProp(ev, 'URL')?.value?.trim() || '';
    const teamsUrl = getProp(ev, 'X-MICROSOFT-SKYPETEAMSMEETINGURL')?.value?.trim() || '';
    const gMeetUrl = getProp(ev, 'X-GOOGLE-CONFERENCE')?.value?.trim() || '';
    const orgProp = getProp(ev, 'ORGANIZER');

    // Check if the user themselves declined
    let userDeclined = false;
    const attendees = [];
    const seenAtt = new Set();

    const pushPerson = (cn, val, cutype, partstat) => {
      const email = String(val || '').replace(/^mailto:/i, '').trim().toLowerCase();
      if (cutype && /^(ROOM|RESOURCE)$/i.test(cutype)) return;
      if (partstat && partstat.toUpperCase() === 'DECLINED') {
        if (userEmail && email === userEmail) userDeclined = true;
        return;
      }
      const name = cleanAttendeeName(cn, val);
      if (!name) return;
      const key = (email || name).toLowerCase();
      if (seenAtt.has(key)) return;
      seenAtt.add(key);
      attendees.push({ name, email });
    };

    if (orgProp) pushPerson(orgProp.params.CN, orgProp.value, '', '');
    for (const att of ev.attendees) {
      pushPerson(att.params.CN, att.value, att.params.CUTYPE, att.params.PARTSTAT);
    }
    if (userDeclined && !includeDeclined) continue;

    const { joinUrl, appHint } = extractMeetingJoinInfo(teamsUrl, gMeetUrl, urlProp, location, description);

    const rruleProp = getProp(ev, 'RRULE');
    const isOverride = Boolean(getProp(ev, 'RECURRENCE-ID'));
    let starts = [];
    if (rruleProp && !isOverride) {
      const exSet = new Set(ev.exdates);
      const ov = overridesByUid.get(uid);
      if (ov) for (const t of ov) exSet.add(t);
      starts = expandRrule(startInfo, rruleProp.value, durationMs, windowStartMs, windowEndMs, exSet);
    } else {
      if (startInfo.ms + durationMs >= windowStartMs && startInfo.ms <= windowEndMs) {
        starts = [startInfo.ms];
      }
    }

    for (const stMs of starts) {
      normalized.push({
        id: `${uid}::${stMs}`,
        uid,
        title,
        startMs: stMs,
        endMs: stMs + durationMs,
        allDay: startInfo.allDay,
        location,
        joinUrl,
        appHint,
        attendees
      });
    }
  }

  normalized.sort((a, b) => a.startMs - b.startMs);
  return normalized;
}

module.exports = {
  parseIcsEvents,
  extractMeetingJoinInfo,
  resolveIanaTimeZone,
  zonedWallClockToUtcMs,
  parseIcsDateValue,
  cleanAttendeeName
};
