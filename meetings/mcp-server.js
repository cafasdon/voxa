#!/usr/bin/env node
'use strict';

/**
 * Voxa Local MCP Server (read-only stdio JSON-RPC 2.0).
 * Exposes local meetings, transcripts, summaries, global action items, scratchpad notes,
 * and cached upcoming calendar events to Claude, Cursor, T3 Code, or any MCP client.
 * Never reads voxa-data.json API keys or encrypted calendar credentials.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const VOXA_DIR = process.env.VOXA_DIR || path.join(os.homedir(), '.voxa');
const MEETINGS_DIR = path.join(VOXA_DIR, 'meetings');
const SCRATCHPAD_FILE = path.join(VOXA_DIR, 'scratchpad.json');
const UPCOMING_CACHE_FILE = path.join(VOXA_DIR, 'upcoming-cache.json');

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function fmtTs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

function loadAllMeetings() {
  const idx = readJsonSafe(path.join(MEETINGS_DIR, 'index.json'), []);
  const ids = Array.isArray(idx) && idx.length
    ? idx.map(x => x.id).filter(id => SAFE_ID_RE.test(String(id || '')))
    : (() => {
        try {
          return fs.readdirSync(MEETINGS_DIR)
            .filter(f => f.endsWith('.json') && f !== 'index.json')
            .map(f => f.slice(0, -5))
            .filter(id => SAFE_ID_RE.test(id));
        } catch {
          return [];
        }
      })();

  const out = [];
  for (const id of ids) {
    const m = readJsonSafe(path.join(MEETINGS_DIR, `${id}.json`), null);
    if (m && m.id) out.push(m);
  }
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return out;
}

const TOOLS = [
  {
    name: 'voxa_list_meetings',
    description: 'List recorded Voxa meetings with title, date, duration, speakers, and summary preview. Optional keyword filter.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search text to filter meetings' },
        limit: { type: 'number', description: 'Max meetings to return (default 20, max 100)' }
      }
    }
  },
  {
    name: 'voxa_get_meeting',
    description: 'Read a specific Voxa meeting by ID, including notes, structured summary, action items, and optional full timestamped transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Meeting ID (e.g. mtg_20261217_125832_f3e5f7)' },
        includeTranscript: { type: 'boolean', description: 'Include full timestamped transcript lines (default true)' }
      },
      required: ['id']
    }
  },
  {
    name: 'voxa_search_meetings',
    description: 'Search across all Voxa meeting transcripts, summaries, and manual notes and return top matching passages with meeting IDs and timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or phrase to search across all meetings' },
        limit: { type: 'number', description: 'Max matching passages to return (default 15, max 50)' }
      },
      required: ['query']
    }
  },
  {
    name: 'voxa_list_action_items',
    description: 'List action items extracted across all Voxa meetings, with owner, due date, completion status, and source meeting.',
    inputSchema: {
      type: 'object',
      properties: {
        onlyOpen: { type: 'boolean', description: 'Return only unchecked action items (default true)' }
      }
    }
  },
  {
    name: 'voxa_list_scratchpad',
    description: 'Read saved Voxa voice scratchpad notes (quick voice thoughts captured without pasting).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter' },
        limit: { type: 'number', description: 'Max notes to return (default 20)' }
      }
    }
  },
  {
    name: 'voxa_list_upcoming_meetings',
    description: 'List upcoming scheduled meetings synced from connected Voxa calendars (read-only public cache).',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

function handleToolCall(name, args = {}) {
  if (name === 'voxa_list_meetings') {
    const q = String(args.query || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const idx = readJsonSafe(path.join(MEETINGS_DIR, 'index.json'), []);
    const list = (Array.isArray(idx) ? idx : []).filter(item => {
      if (!q) return true;
      return `${item.title || ''} ${item.app || ''} ${item.summaryPreview || ''}`.toLowerCase().includes(q);
    }).slice(0, limit);
    return { meetings: list };
  }

  if (name === 'voxa_get_meeting') {
    const id = String(args.id || '').trim();
    if (!SAFE_ID_RE.test(id)) throw new Error('Invalid meeting ID');
    const m = readJsonSafe(path.join(MEETINGS_DIR, `${id}.json`), null);
    if (!m) throw new Error(`Meeting not found: ${id}`);
    const includeTr = args.includeTranscript !== false;
    const speakers = m.speakers || {};
    const out = {
      id: m.id,
      title: m.title,
      app: m.app || '',
      createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : '',
      durationSec: m.durationSec || 0,
      participants: m.participants || [],
      speakers: Object.values(speakers).map(s => ({ id: s.id, name: s.name, segmentCount: s.segmentCount || 0 })),
      notes: m.notes || '',
      summary: m.summary || null
    };
    if (includeTr) {
      out.transcript = (m.segments || []).map(s => {
        const spName = speakers[s.speakerId]?.name || s.speakerId;
        return `[${fmtTs(s.startSec)}] ${spName}: ${s.text}`;
      }).join('\n');
    }
    return out;
  }

  if (name === 'voxa_search_meetings') {
    const q = String(args.query || '').trim().toLowerCase();
    if (!q) throw new Error('query is required');
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
    const terms = q.split(/\s+/).filter(w => w.length >= 2);
    const hits = [];

    for (const m of loadAllMeetings()) {
      const speakers = m.speakers || {};
      const checkText = (text, kind, startSec = null, spName = '') => {
        const low = String(text || '').toLowerCase();
        let score = low.includes(q) ? 5 : 0;
        for (const t of terms) if (low.includes(t)) score += 1;
        if (score > 0) {
          hits.push({
            score,
            meetingId: m.id,
            meetingTitle: m.title,
            date: m.createdAt ? new Date(m.createdAt).toISOString() : '',
            source: kind,
            timestamp: startSec !== null ? fmtTs(startSec) : '',
            speaker: spName,
            excerpt: String(text).slice(0, 320)
          });
        }
      };

      if (m.notes) checkText(m.notes, 'notes');
      if (m.summary?.overview) checkText(m.summary.overview, 'summary');
      for (const kp of m.summary?.keyPoints || []) checkText(kp, 'keyPoint');
      for (const d of m.summary?.decisions || []) checkText(d, 'decision');
      for (const seg of m.segments || []) {
        const spName = speakers[seg.speakerId]?.name || seg.speakerId;
        checkText(seg.text, 'transcript', seg.startSec, spName);
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return { query: args.query, matches: hits.slice(0, limit) };
  }

  if (name === 'voxa_list_action_items') {
    const onlyOpen = args.onlyOpen !== false;
    const items = [];
    for (const m of loadAllMeetings()) {
      const acts = m.summary?.actionItems || [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (onlyOpen && a.done) continue;
        items.push({
          meetingId: m.id,
          meetingTitle: m.title,
          date: m.createdAt ? new Date(m.createdAt).toISOString() : '',
          index: i,
          owner: a.owner || 'Unassigned',
          task: a.task,
          due: a.due || '',
          done: Boolean(a.done)
        });
      }
    }
    return { actionItems: items };
  }

  if (name === 'voxa_list_scratchpad') {
    const q = String(args.query || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const notes = readJsonSafe(SCRATCHPAD_FILE, []);
    const list = (Array.isArray(notes) ? notes : []).filter(n => {
      if (!q) return true;
      return `${n.title || ''} ${n.text || ''}`.toLowerCase().includes(q);
    }).slice(0, limit);
    return { notes: list };
  }

  if (name === 'voxa_list_upcoming_meetings') {
    const cache = readJsonSafe(UPCOMING_CACHE_FILE, { events: [] });
    return { updatedAt: cache.updatedAt || null, events: Array.isArray(cache.events) ? cache.events : [] };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'voxa-local', version: '1.1.0' }
      }
    };
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return null; // notification
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (method === 'tools/call') {
    try {
      const data = handleToolCall(params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
        }
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err?.message || err) }]
        }
      };
    }
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

function startStdioServer() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const reply = handleRpcMessage(msg);
        if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
      } catch (err) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: ' + err.message }
        }) + '\n');
      }
    }
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { handleRpcMessage, handleToolCall, TOOLS };
