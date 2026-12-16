'use strict';

const EXCLUDED_PROCS = new Set([
  'voxa', 'electron', 'powershell', 'pwsh', 'cmd', 'conhost',
  'svchost', 'audiodg', 'obs64', 'obs32', 'audacity', 'nvidia broadcast',
  'nvidia container', 'rtkuwp', 'voicemeeter', 'krisp'
]);

const BROWSER_PROCS = new Set([
  'chrome', 'msedge', 'brave', 'firefox', 'opera', 'vivaldi', 'arc', 'waterfox', 'zen'
]);

function stripNotifPrefix(t) {
  return String(t || '').replace(/^\(\d+\+?\)\s*/, '').trim();
}

const DESKTOP_RULES = [
  {
    app: 'Microsoft Teams',
    procs: ['ms-teams', 'teams', 'msteams'],
    requireCapture: false,
    // Render-only (user muted mic): strip unread badge "(1) " and exclude idle main/chat/calendar tabs
    titleMatch: raw => {
      const t = stripNotifPrefix(raw);
      return /\bMicrosoft Teams\b/i.test(t) && !/^(Microsoft Teams|(Chat|Activity|Calendar|Teams|Calls|Files|People|Apps)\s*\|)/i.test(t);
    }
  },
  {
    app: 'Zoom',
    procs: ['zoom', 'cpthost'],
    requireCapture: false,
    titleMatch: raw => /^Zoom (Meeting|Webinar)\b/i.test(stripNotifPrefix(raw))
  },
  {
    app: 'Discord',
    procs: ['discord', 'discordptb', 'discordcanary'],
    requireCapture: true
  },
  {
    app: 'Slack Huddle',
    procs: ['slack'],
    requireCapture: false,
    titleMatch: raw => /\bHuddle\b/i.test(stripNotifPrefix(raw))
  },
  {
    app: 'Webex',
    procs: ['ciscocollabhost', 'webexmta', 'atmgr', 'webex', 'ptoneclk'],
    requireCapture: false,
    titleMatch: raw => {
      const t = stripNotifPrefix(raw);
      return /\bWebex\b.*\b(Meeting|Call|Webinar)\b|\b(Meeting|Call)\b.*\bWebex\b/i.test(t);
    }
  },
  {
    app: 'WhatsApp Call',
    procs: ['whatsapp'],
    requireCapture: true
  },
  {
    app: 'Skype',
    procs: ['skype', 'lync'],
    requireCapture: true
  }
];

const BROWSER_TITLE_RULES = [
  { app: 'Google Meet', re: /\bMeet\s*[-–—]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i, strongRoom: true },
  { app: 'Google Meet', re: /\bGoogle Meet\b/i, strongRoom: false },
  { app: 'Microsoft Teams (Web)', re: /\bMicrosoft Teams\b/i, strongRoom: false },
  { app: 'Zoom (Web)', re: /\bZoom (Meeting|Webinar)\b/i, strongRoom: true },
  { app: 'Slack Huddle', re: /\bHuddle\b.*\bSlack\b|\bSlack\b.*\bHuddle\b/i, strongRoom: false },
  { app: 'Webex (Web)', re: /\bWebex\b/i, strongRoom: false },
  { app: 'Whereby', re: /\bWhereby\b/i, strongRoom: false },
  { app: 'Jitsi Meet', re: /\bJitsi Meet\b/i, strongRoom: false },
  { app: 'Gather', re: /\bGather\b/i, strongRoom: false },
  { app: 'Amazon Chime', re: /\bAmazon Chime\b/i, strongRoom: false }
];

function cleanMeetingTitle(rawTitle, appName) {
  if (!rawTitle) return appName;
  let t = String(rawTitle)
    .replace(/\s*[-–—|]\s*(Google Chrome|Microsoft Edge|Brave|Mozilla Firefox|Opera|Vivaldi|Arc)$/i, '')
    .replace(/^\(\d+\)\s*/, '')
    .trim();
  if (!t || t.length < 2) return appName;
  if (t.length > 90) t = t.slice(0, 87) + '…';
  return t;
}

/**
 * Classify a single snapshot from detector.ps1 into a detected meeting candidate or null.
 */
function classifySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const capture = Array.isArray(snap.capture) ? snap.capture : [];
  const render = Array.isArray(snap.render) ? snap.render : [];
  const windows = Array.isArray(snap.windows) ? snap.windows : [];

  const captureNames = new Set(capture.map(p => String(p.name || '').toLowerCase()).filter(n => n && !EXCLUDED_PROCS.has(n)));
  const renderNames = new Set(render.map(p => String(p.name || '').toLowerCase()).filter(n => n && !EXCLUDED_PROCS.has(n)));

  // 1. Check dedicated desktop meeting apps
  for (const rule of DESKTOP_RULES) {
    const hasCap = rule.procs.some(p => captureNames.has(p));
    const hasRen = rule.procs.some(p => renderNames.has(p));
    const matchingWins = windows.filter(w => rule.procs.includes(String(w.name || '').toLowerCase()));
    const callWin = rule.titleMatch ? matchingWins.find(w => rule.titleMatch(w.title || '')) : matchingWins[0];

    if (hasCap) {
      const title = cleanMeetingTitle(callWin?.title || matchingWins[0]?.title, rule.app);
      return {
        app: rule.app,
        title,
        // Key by app (not mutable window title) so switching chat channels mid-call stays one session
        sessionKey: `app::${rule.app.toLowerCase()}`,
        reason: 'active_mic_session'
      };
    }
    // Render-only (user muted mic in Teams/Zoom/Slack Huddle/Webex): require an explicit call window
    if (!rule.requireCapture && hasRen && callWin) {
      const title = cleanMeetingTitle(callWin.title, rule.app);
      return {
        app: rule.app,
        title,
        sessionKey: `app::${rule.app.toLowerCase()}`,
        reason: 'active_call_window_audio'
      };
    }
  }

  // 2. Check browser-hosted meetings (Google Meet, Teams web, Zoom web, etc.)
  const browserWindows = windows.filter(w => BROWSER_PROCS.has(String(w.name || '').toLowerCase()));
  for (const win of browserWindows) {
    const proc = String(win.name || '').toLowerCase();
    const hasCap = captureNames.has(proc);
    const hasRen = renderNames.has(proc);
    if (!hasCap && !hasRen) continue;

    for (const rule of BROWSER_TITLE_RULES) {
      if (!rule.re.test(win.title || '')) continue;
      if (hasCap || (hasRen && rule.strongRoom)) {
        const title = cleanMeetingTitle(win.title, rule.app);
        const roomMatch = title.match(/\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i);
        return {
          app: rule.app,
          title,
          sessionKey: roomMatch ? `browser::${rule.app.toLowerCase()}::${roomMatch[0].toLowerCase()}` : `browser::${rule.app.toLowerCase()}`,
          reason: hasCap ? 'browser_mic_meeting' : 'browser_room_audio'
        };
      }
    }
  }

  return null;
}

/**
 * Stateful debouncer for meeting detection & call-end detection.
 */
class MeetingDetectionTracker {
  constructor(opts = {}) {
    this.confirmScans = opts.confirmScans ?? 2; // 2 consecutive scans (~4-8s) to avoid false positives
    this.endScans = opts.endScans ?? 10;        // ~40s of no call audio before reporting ended
    this.pendingKey = null;
    this.pendingCount = 0;
    this.activeMeeting = null;
    this.missedScans = 0;
    this.dismissedKeys = new Set();
  }

  dismiss(sessionKey) {
    if (sessionKey) this.dismissedKeys.add(sessionKey);
  }

  reset() {
    this.pendingKey = null;
    this.pendingCount = 0;
    this.activeMeeting = null;
    this.missedScans = 0;
  }

  /**
   * Feed a raw snapshot; returns an event object or null:
   *  - { type: 'detected', meeting }
   *  - { type: 'ended', meeting }
   */
  update(snap) {
    const cand = classifySnapshot(snap);
    if (cand) {
      this.missedScans = 0;
      if (this.activeMeeting && this.activeMeeting.sessionKey === cand.sessionKey) {
        return null;
      }
      if (this.pendingKey === cand.sessionKey) {
        this.pendingCount++;
      } else {
        this.pendingKey = cand.sessionKey;
        this.pendingCount = 1;
      }
      if (this.pendingCount >= this.confirmScans) {
        this.activeMeeting = cand;
        if (this.dismissedKeys.has(cand.sessionKey)) {
          return null;
        }
        return { type: 'detected', meeting: cand };
      }
      return null;
    }

    // No meeting detected in this scan
    this.pendingKey = null;
    this.pendingCount = 0;
    if (this.activeMeeting) {
      this.missedScans++;
      if (this.missedScans >= this.endScans) {
        const ended = this.activeMeeting;
        this.activeMeeting = null;
        this.missedScans = 0;
        // Clear dismissal once the call actually ended so a future meeting with the same app prompts again
        this.dismissedKeys.delete(ended.sessionKey);
        return { type: 'ended', meeting: ended };
      }
    }
    return null;
  }
}

module.exports = {
  classifySnapshot,
  MeetingDetectionTracker,
  cleanMeetingTitle
};
