'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { formatTimestamp } = require('./groq-client');

const ID_RE = /^mtg_[a-zA-Z0-9_-]{4,64}$/;

function createMeetingId(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '_',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex');
  return `mtg_${stamp}_${rand}`;
}

function countWords(text) {
  const m = String(text || '').trim().match(/\S+/g);
  return m ? m.length : 0;
}

function summarizeForIndex(meeting) {
  const wordCount = (meeting.segments || []).reduce((acc, s) => acc + countWords(s.text), 0);
  const speakerNames = Object.values(meeting.speakers || {})
    .filter(s => (s.segmentCount || 0) > 0 || s.id === 'me')
    .map(s => s.name);
  const overview = meeting.summary?.overview || '';
  const firstLine = meeting.segments?.[0]?.text || meeting.notes || '';
  const preview = (overview || firstLine).replace(/\s+/g, ' ').trim().slice(0, 160);
  return {
    id: meeting.id,
    title: meeting.title || 'Untitled Meeting',
    app: meeting.app || '',
    createdAt: meeting.createdAt || Date.now(),
    endedAt: meeting.endedAt || null,
    durationSec: Math.round(meeting.durationSec || 0),
    status: meeting.status || 'ready',
    segmentCount: (meeting.segments || []).length,
    wordCount,
    speakerNames,
    summaryPreview: preview
  };
}

function formatDateHeading(ts) {
  const d = new Date(ts || Date.now());
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatDurationHuman(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function exportSummaryMarkdown(meeting) {
  const lines = [];
  lines.push(`# ${meeting.title || 'Untitled Meeting'}`);
  lines.push('');
  const meta = [
    `**Date:** ${formatDateHeading(meeting.createdAt)}`,
    `**Duration:** ${formatDurationHuman(meeting.durationSec)}`
  ];
  if (meeting.app) meta.push(`**App:** ${meeting.app}`);
  const speakerList = Object.values(meeting.speakers || {}).map(s => s.name).filter(Boolean);
  const people = [...new Set([...(meeting.participants || []), ...speakerList])];
  if (people.length) meta.push(`**Participants:** ${people.join(', ')}`);
  lines.push(meta.join(' · '));
  lines.push('');

  const sum = meeting.summary;
  if (sum) {
    if (sum.overview) {
      lines.push('## Overview');
      lines.push('');
      lines.push(sum.overview);
      lines.push('');
    }
    if (sum.keyPoints?.length) {
      lines.push('## Key Points');
      lines.push('');
      for (const kp of sum.keyPoints) lines.push(`- ${kp}`);
      lines.push('');
    }
    if (sum.decisions?.length) {
      lines.push('## Decisions');
      lines.push('');
      for (const dec of sum.decisions) lines.push(`- ${dec}`);
      lines.push('');
    }
    if (sum.actionItems?.length) {
      lines.push('## Action Items');
      lines.push('');
      for (const item of sum.actionItems) {
        const box = item.done ? 'x' : ' ';
        const owner = item.owner && item.owner !== 'Unassigned' ? `**${item.owner}:** ` : '';
        const due = item.due ? ` _(${item.due})_` : '';
        lines.push(`- [${box}] ${owner}${item.task}${due}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').trim() + '\n';
}

function exportTranscriptMarkdown(meeting) {
  const lines = [];
  for (const seg of meeting.segments || []) {
    const sp = meeting.speakers?.[seg.speakerId];
    const name = sp ? sp.name : seg.speakerId;
    lines.push(`**[${formatTimestamp(seg.startSec)}] ${name}:** ${seg.text}`);
  }
  return lines.join('\n\n') + (lines.length ? '\n' : '');
}

function exportFullMarkdown(meeting) {
  const parts = [exportSummaryMarkdown(meeting).trim()];
  if ((meeting.notes || '').trim()) {
    parts.push('## Notes\n\n' + meeting.notes.trim());
  }
  if ((meeting.segments || []).length) {
    parts.push('## Transcript\n\n' + exportTranscriptMarkdown(meeting).trim());
  }
  return parts.join('\n\n') + '\n';
}

class MeetingStore {
  constructor(baseDir) {
    this.baseDir = baseDir || path.join(os.homedir(), '.voxa', 'meetings');
    this.indexPath = path.join(this.baseDir, 'index.json');
    this._writeChains = new Map();
  }

  async ensureDir() {
    await fs.promises.mkdir(this.baseDir, { recursive: true });
  }

  _meetingPath(id) {
    if (!ID_RE.test(String(id || ''))) {
      throw new Error(`Invalid meeting ID: ${id}`);
    }
    return path.join(this.baseDir, `${id}.json`);
  }

  _enqueueWrite(key, task) {
    const prev = this._writeChains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this._writeChains.set(key, next);
    const clear = () => {
      if (this._writeChains.get(key) === next) this._writeChains.delete(key);
    };
    next.then(clear, clear);
    return next;
  }

  async _atomicWriteJson(filePath, data) {
    await this.ensureDir();
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    const payload = JSON.stringify(data, null, 2);
    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      let lastErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await fs.promises.rename(tmp, filePath);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 5 && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
            await new Promise(r => setTimeout(r, 20 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async _scanMeetingsFromDisk() {
    await this.ensureDir();
    let files = [];
    try {
      files = await fs.promises.readdir(this.baseDir);
    } catch {
      return [];
    }
    const items = [];
    for (const f of files) {
      if (!f.endsWith('.json') || f === 'index.json') continue;
      const id = f.slice(0, -5);
      if (!ID_RE.test(id)) continue;
      try {
        const raw = await fs.promises.readFile(path.join(this.baseDir, f), 'utf8');
        const m = JSON.parse(raw);
        items.push(summarizeForIndex(m));
      } catch {}
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
  }

  async _loadIndexOrScan() {
    try {
      const raw = await fs.promises.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return this._scanMeetingsFromDisk();
  }

  async readIndex() {
    try {
      const raw = await fs.promises.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return this.rebuildIndex();
  }

  async rebuildIndex() {
    return this._enqueueWrite('__index__', async () => {
      const items = await this._scanMeetingsFromDisk();
      await this._atomicWriteJson(this.indexPath, items);
      return items;
    });
  }

  async getMeeting(id) {
    const fp = this._meetingPath(id);
    const raw = await fs.promises.readFile(fp, 'utf8');
    return JSON.parse(raw);
  }

  async saveMeeting(meeting) {
    const fp = this._meetingPath(meeting.id);
    const summaryEntry = summarizeForIndex(meeting);
    await this._enqueueWrite(meeting.id, () => this._atomicWriteJson(fp, meeting));
    await this._enqueueWrite('__index__', async () => {
      const idx = await this._loadIndexOrScan();
      const pos = idx.findIndex(x => x.id === meeting.id);
      if (pos >= 0) idx[pos] = summaryEntry;
      else idx.unshift(summaryEntry);
      idx.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      await this._atomicWriteJson(this.indexPath, idx);
    });
    return summaryEntry;
  }

  async deleteMeeting(id) {
    const fp = this._meetingPath(id);
    const wavPath = path.join(this.baseDir, `${id}.wav`);
    await this._enqueueWrite(id, async () => {
      await fs.promises.rm(fp, { force: true });
      await fs.promises.rm(wavPath, { force: true }).catch(() => {});
    });
    await this._enqueueWrite('__index__', async () => {
      const idx = await this._loadIndexOrScan();
      const filtered = idx.filter(x => x.id !== id);
      await this._atomicWriteJson(this.indexPath, filtered);
    });
    return true;
  }

  async loadAllMeetings(limit = 120) {
    const idx = await this.readIndex();
    const out = [];
    for (const entry of idx.slice(0, limit)) {
      try {
        out.push(await this.getMeeting(entry.id));
      } catch {}
    }
    return out;
  }

  async listAllActionItems({ onlyOpen = false } = {}) {
    const meetings = await this.loadAllMeetings(200);
    const items = [];
    for (const m of meetings) {
      const acts = m.summary?.actionItems || [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (onlyOpen && a.done) continue;
        items.push({
          meetingId: m.id,
          meetingTitle: m.title || 'Untitled Meeting',
          createdAt: m.createdAt || 0,
          index: i,
          owner: a.owner || 'Unassigned',
          task: a.task || '',
          due: a.due || '',
          done: Boolean(a.done)
        });
      }
    }
    items.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    return items;
  }

  async findRelatedMeetings({ title = '', participants = [], limit = 5 } = {}) {
    const meetings = await this.loadAllMeetings(120);
    const partTokens = (participants || [])
      .map(p => String(p || '').trim().toLowerCase())
      .filter(p => p.length >= 2);
    const titleWords = String(title || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3 && !['meeting', 'sync', 'call', 'weekly', 'daily', 'check', 'chat', 'with'].includes(w));

    const scored = [];
    for (const m of meetings) {
      let score = 0;
      const mParts = [
        ...(m.participants || []),
        ...Object.values(m.speakers || {}).map(s => s.name)
      ].map(s => String(s || '').toLowerCase());
      for (const pt of partTokens) {
        if (mParts.some(mp => mp === pt || mp.includes(pt) || pt.includes(mp))) score += 5;
      }
      const mTitle = String(m.title || '').toLowerCase();
      for (const tw of titleWords) {
        if (mTitle.includes(tw)) score += 3;
      }
      if (score > 0) scored.push({ meeting: m, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.meeting.createdAt || 0) - (a.meeting.createdAt || 0));
    return scored.slice(0, limit).map(x => x.meeting);
  }

  async listMeetings(query = '') {
    const idx = await this.readIndex();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return idx;

    const matched = [];
    for (const entry of idx) {
      const quickHay = [
        entry.title,
        entry.app,
        entry.summaryPreview,
        ...(entry.speakerNames || [])
      ].join(' ').toLowerCase();

      if (quickHay.includes(q)) {
        matched.push(entry);
        continue;
      }

      // Deep search inside notes, full summary, and transcript segments
      try {
        const full = await this.getMeeting(entry.id);
        const notesHit = (full.notes || '').toLowerCase().includes(q);
        const sumHit = full.summary && JSON.stringify(full.summary).toLowerCase().includes(q);
        const segHit = (full.segments || []).find(s => (s.text || '').toLowerCase().includes(q));
        if (notesHit || sumHit || segHit) {
          matched.push({
            ...entry,
            matchSnippet: segHit ? segHit.text.slice(0, 140) : entry.summaryPreview
          });
        }
      } catch {}
    }
    return matched;
  }
}

module.exports = {
  MeetingStore,
  createMeetingId,
  summarizeForIndex,
  exportFullMarkdown,
  exportSummaryMarkdown,
  exportTranscriptMarkdown,
  formatDurationHuman
};
