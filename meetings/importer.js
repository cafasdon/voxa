'use strict';

const fs = require('fs');
const path = require('path');

const SPEAKER_COLORS = ['#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#f97316', '#2dd4bf', '#60a5fa'];

function parseClockToSec(str) {
  const s = String(str || '').trim().replace(',', '.');
  const parts = s.split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(s) || 0;
}

function buildMeetingFromParsedTurns(turns, { title, meName = 'Me', sourceExt = '' } = {}) {
  const speakers = {
    me: { id: 'me', name: meName || 'Me', track: 'mic', color: '#58c4ff', segmentCount: 0 }
  };
  const nameToId = new Map();
  nameToId.set((meName || 'Me').toLowerCase(), 'me');
  nameToId.set('me', 'me');

  let remoteSeq = 0;
  const getSpeakerId = rawName => {
    const clean = String(rawName || '').trim() || 'Speaker 1';
    const key = clean.toLowerCase();
    if (nameToId.has(key)) return nameToId.get(key);
    const id = `remote_${++remoteSeq}`;
    speakers[id] = {
      id,
      name: clean.slice(0, 64),
      track: 'sys',
      color: SPEAKER_COLORS[(remoteSeq - 1) % SPEAKER_COLORS.length],
      customName: !/^speaker\s*\d+$/i.test(clean),
      segmentCount: 0
    };
    nameToId.set(key, id);
    return id;
  };

  const segments = [];
  let maxEnd = 0;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const text = String(t.text || '').trim();
    if (!text) continue;
    const spId = getSpeakerId(t.speaker);
    const startSec = Math.max(0, Number(t.startSec) || 0);
    const endSec = Math.max(startSec, Number(t.endSec) || startSec + 3);
    maxEnd = Math.max(maxEnd, endSec);
    speakers[spId].segmentCount++;
    segments.push({
      id: `seg_${segments.length + 1}`,
      speakerId: spId,
      track: spId === 'me' ? 'mic' : 'sys',
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      text,
      ts: Date.now()
    });
  }

  return {
    title: String(title || 'Imported Transcript').trim().slice(0, 120),
    app: sourceExt ? `Imported (${sourceExt.toUpperCase()})` : 'Imported',
    durationSec: Math.round(maxEnd),
    speakers,
    segments
  };
}

/**
 * Parse WebVTT (.vtt — Microsoft Teams, Zoom, YouTube) or SubRip (.srt) transcripts.
 */
function parseSubtitleTranscript(rawText) {
  const lines = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const timeRe = /^(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/;
  const turns = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trim().match(timeRe);
    if (!m) continue;
    const startSec = parseClockToSec(m[1]);
    const endSec = parseClockToSec(m[2]);
    const textLines = [];
    i++;
    while (i < lines.length && lines[i].trim() !== '') {
      textLines.push(lines[i].trim());
      i++;
    }
    const joined = textLines.join(' ').trim();
    if (!joined) continue;

    // Extract Teams/WebVTT <v Speaker Name> tag or "Speaker: text" prefix
    let speaker = 'Speaker 1';
    let text = joined;
    const vTag = text.match(/^<v(?:\.[^>\s]+)?\s+([^>]+)>([\s\S]*?)(?:<\/v>)?$/i);
    if (vTag) {
      speaker = vTag[1].trim();
      text = vTag[2].replace(/<[^>]+>/g, '').trim();
    } else {
      const stripped = text.replace(/<[^>]+>/g, '').trim();
      const colon = stripped.match(/^([A-Za-zÀ-ÿ0-9 ._-]{1,42}):\s+(.+)$/);
      if (colon && !/^https?$/i.test(colon[1])) {
        speaker = colon[1].trim();
        text = colon[2].trim();
      } else {
        text = stripped;
      }
    }
    if (!text) continue;

    // Merge consecutive cues from the exact same speaker within 1.5s
    const prev = turns[turns.length - 1];
    if (prev && prev.speaker === speaker && startSec - prev.endSec <= 1.5 && prev.text.length < 400) {
      prev.text = `${prev.text} ${text}`;
      prev.endSec = Math.max(prev.endSec, endSec);
    } else {
      turns.push({ speaker, startSec, endSec, text });
    }
  }
  return turns;
}

/**
 * Parse plain-text or Markdown transcripts (e.g. "[01:15] Alice: hello" or "Alice: hello").
 */
function parsePlainTranscript(rawText) {
  const lines = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const turns = [];
  let syntheticSec = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^#+\s/.test(line) || /^---+$/.test(line)) continue;
    let startSec = syntheticSec;
    let speaker = 'Speaker 1';
    let text = line;

    // Pattern: [01:23] **Alice**: Hello  OR  [01:23] Alice: Hello
    const tsSp = line.match(/^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+\*{0,2}([^:*]{1,48}?)\*{0,2}:\s+(.+)$/);
    if (tsSp) {
      startSec = parseClockToSec(tsSp[1]);
      speaker = tsSp[2].trim();
      text = tsSp[3].trim();
    } else {
      const spOnly = line.match(/^\*{0,2}([A-Za-zÀ-ÿ0-9 ._-]{1,42})\*{0,2}:\s+(.+)$/);
      if (spOnly && !/^https?$/i.test(spOnly[1])) {
        speaker = spOnly[1].trim();
        text = spOnly[2].trim();
      }
    }
    const wordDur = Math.max(2, Math.round((text.split(/\s+/).length / 2.5)));
    turns.push({ speaker, startSec, endSec: startSec + wordDur, text });
    syntheticSec = Math.max(syntheticSec + wordDur, startSec + wordDur);
  }
  return turns;
}

/**
 * Extract mono 16-bit PCM chunks from a standard RIFF WAVE file (supports 8/16-bit PCM mono/stereo)
 * so large WAV files (>20 MB) can be chunked cleanly for Groq Whisper without hitting the 25 MB limit.
 */
function parsePcmWavTo16kMono(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;

  let offset = 12;
  let audioFormat = 0, channels = 0, sampleRate = 0, bitsPerSample = 0;
  let dataStart = -1, dataLen = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataLen = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate < 8000 || dataStart < 0 || dataLen <= 0) {
    return null;
  }

  const frameCount = Math.floor(dataLen / (channels * 2));
  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(dataStart + (i * channels + c) * 2) / 32768;
    }
    mono[i] = sum / channels;
  }

  if (sampleRate === 16000) {
    const out = new Int16Array(frameCount);
    for (let i = 0; i < frameCount; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(mono[i] * 32767)));
    return out;
  }

  const outLen = Math.max(1, Math.round((frameCount * 16000) / sampleRate));
  const out = new Int16Array(outLen);
  const ratio = sampleRate / 16000;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[Math.min(frameCount - 1, idx)];
    const s1 = mono[Math.min(frameCount - 1, idx + 1)];
    const v = s0 + (s1 - s0) * frac;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}

const TRANSCRIPT_EXTS = new Set(['.vtt', '.srt', '.txt', '.md']);
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.webm', '.mp4', '.mpeg']);

async function importTranscriptFile(filePath, { meName = 'Me' } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const baseTitle = path.basename(filePath, ext).replace(/[_-]+/g, ' ').trim() || 'Imported Transcript';
  const raw = await fs.promises.readFile(filePath, 'utf8');
  const turns = (ext === '.vtt' || ext === '.srt') ? parseSubtitleTranscript(raw) : parsePlainTranscript(raw);
  if (!turns.length) {
    throw new Error(`No transcript lines found in ${path.basename(filePath)}.`);
  }
  return buildMeetingFromParsedTurns(turns, { title: baseTitle, meName, sourceExt: ext.slice(1) });
}

module.exports = {
  TRANSCRIPT_EXTS,
  AUDIO_EXTS,
  parseClockToSec,
  parseSubtitleTranscript,
  parsePlainTranscript,
  parsePcmWavTo16kMono,
  importTranscriptFile,
  buildMeetingFromParsedTurns
};
