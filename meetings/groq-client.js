'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { pcm16ToWav } = require('./audio-dsp');

const GROQ_BASE = 'https://api.groq.com/openai/v1';
const WHISPER_MODEL = 'whisper-large-v3-turbo';
const SUMMARY_MODEL = 'openai/gpt-oss-120b';
const FAST_MODEL = 'openai/gpt-oss-20b';

// Common Whisper phantom hallucinations on near-silent clips
const SUMMARY_TEMPLATES = {
  executive: {
    label: 'Executive Summary',
    guidance: 'Focus on high-level outcomes, key metrics/facts, firm decisions, and clear next steps with owners.'
  },
  one_on_one: {
    label: '1:1 Check-in',
    guidance: 'Highlight progress updates, feedback/coaching points, blockers or concerns raised, career/growth items, and mutual follow-ups.'
  },
  sales: {
    label: 'Sales / Discovery',
    guidance: 'Extract customer pain points, requirements, budget/timeline/stakeholders, objections raised, competitive mentions, and concrete next steps.'
  },
  standup: {
    label: 'Standup / Daily Sync',
    guidance: 'Organize keyPoints by speaker/workstream covering completed work, current priorities, and blockers/dependencies.'
  },
  technical: {
    label: 'Technical / Architecture',
    guidance: 'Capture system architecture choices, tradeoffs discussed, bugs/risks identified, technical specifications, and engineering follow-ups.'
  },
  interview: {
    label: 'Candidate Interview',
    guidance: 'Summarize candidate background highlights, technical/role strengths, concerns or gaps observed, candidate questions, and hiring next steps.'
  },
  custom: {
    label: 'Custom Template',
    guidance: ''
  }
};

const HALLUCINATION_PATTERNS = [
  /^thank(s| you)( very much)?[.!]*$/i,
  /^thanks for watching[.!]*$/i,
  /^please subscribe[.!]*$/i,
  /^subtitles? by\b/i,
  /^amara\.org/i,
  /^\s*\.+\s*$/,
  /^you[.!]*$/i,
  /^bye[.!]*$/i,
  /^obrigado[.!]*$/i,
  /^legendas?\b/i
];

const LANG_NAMES = {
  en: 'English',
  pt: 'Portuguese',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  nl: 'Dutch',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  ru: 'Russian',
  pl: 'Polish',
  ar: 'Arabic',
  hi: 'Hindi',
  tr: 'Turkish',
  sv: 'Swedish'
};

const LANG_ALIASES = {
  english: 'en', en: 'en', 'en-us': 'en', 'en-gb': 'en',
  portuguese: 'pt', portugues: 'pt', pt: 'pt', 'pt-br': 'pt', 'pt-pt': 'pt',
  spanish: 'es', espanol: 'es', es: 'es',
  french: 'fr', francais: 'fr', fr: 'fr',
  german: 'de', deutsch: 'de', de: 'de',
  italian: 'it', italiano: 'it', it: 'it',
  dutch: 'nl', nederlands: 'nl', nl: 'nl',
  japanese: 'ja', ja: 'ja',
  korean: 'ko', ko: 'ko',
  chinese: 'zh', mandarin: 'zh', zh: 'zh',
  russian: 'ru', ru: 'ru',
  polish: 'pl', pl: 'pl',
  arabic: 'ar', ar: 'ar',
  hindi: 'hi', hi: 'hi',
  turkish: 'tr', tr: 'tr',
  swedish: 'sv', sv: 'sv'
};

// High-precision function-word signatures for lexical language detection & mixed-language checks
const LANG_STOPWORDS = {
  en: new Set(['the', 'and', 'that', 'with', 'this', 'from', 'have', 'they', 'would', 'should', 'could', 'which', 'their', 'about', 'because', 'there', 'where', 'what', 'when', 'your', 'just', 'into']),
  pt: new Set(['você', 'voce', 'não', 'nao', 'também', 'tambem', 'então', 'entao', 'isso', 'aqui', 'porque', 'quando', 'muito', 'mais', 'para', 'pelo', 'pela', 'esse', 'essa', 'estou', 'gente', 'vídeo', 'video', 'sempre', 'hoje', 'agora', 'sobre', 'ainda', 'depois']),
  de: new Set(['nicht', 'während', 'wahrend', 'konnte', 'seiner', 'seine', 'wird', 'worden', 'zusätzlich', 'sofern', 'dadurch', 'dieses', 'warum', 'etwas', 'möglich', 'sicher', 'aber', 'oder', 'auch', 'noch', 'schon', 'durch', 'gegen', 'lassen', 'haben', 'sind']),
  es: new Set(['también', 'tambien', 'entonces', 'están', 'estan', 'pero', 'porque', 'cuando', 'donde', 'como', 'este', 'esta', 'nosotros', 'ustedes', 'ahora', 'siempre', 'muy', 'todo', 'todos', 'hace', 'puede']),
  fr: new Set(['mais', 'avec', 'dans', 'cette', 'aussi', 'pourquoi', 'quand', 'très', 'tres', 'nous', 'vous', 'sont', 'être', 'etre', 'avoir', 'pour', 'tout', 'tous', 'comme', 'donc', 'alors']),
  it: new Set(['anche', 'perché', 'perche', 'quando', 'questo', 'questa', 'sono', 'essere', 'molto', 'sempre', 'tutto', 'tutti', 'dopo', 'prima', 'quindi', 'allora', 'nella', 'della'])
};

function normalizeLangCode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'original') return '';
  if (LANG_ALIASES[s]) return LANG_ALIASES[s];
  const base = s.split(/[-_]/)[0];
  if (LANG_ALIASES[base]) return LANG_ALIASES[base];
  return /^[a-z]{2}$/.test(base) ? base : '';
}

function getLangName(code) {
  const norm = normalizeLangCode(code);
  return LANG_NAMES[norm] || (norm ? norm.toUpperCase() : 'English');
}

function guessTextLanguage(text) {
  const words = String(text || '').toLowerCase().match(/[\p{L}]+/gu) || [];
  if (words.length < 3) return '';
  let bestLang = '';
  let bestScore = 0;
  for (const [lang, set] of Object.entries(LANG_STOPWORDS)) {
    let score = 0;
    for (const w of words) {
      if (set.has(w)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }
  return bestScore >= 2 ? bestLang : '';
}

function hasMixedLanguageMarkers(text, targetLang) {
  const target = normalizeLangCode(targetLang);
  if (!target) return false;
  const words = String(text || '').toLowerCase().match(/[\p{L}]+/gu) || [];
  if (words.length < 3) return false;
  const targetSet = LANG_STOPWORDS[target] || new Set();
  for (const [lang, set] of Object.entries(LANG_STOPWORDS)) {
    if (lang === target) continue;
    let foreignHits = 0;
    for (const w of words) {
      if (set.has(w) && !targetSet.has(w)) foreignHits++;
    }
    if (foreignHits >= 2) return true;
  }
  return false;
}

function detectDominantLanguage(segments, fallbackLang = 'en') {
  const counts = {};
  for (const seg of segments || []) {
    const text = String(seg.originalText || seg.text || '');
    const wordCount = (text.trim().match(/\S+/g) || []).length;
    if (!wordCount) continue;
    const lang = normalizeLangCode(seg.sourceLanguage || seg.language) || guessTextLanguage(text);
    if (!lang) continue;
    counts[lang] = (counts[lang] || 0) + wordCount;
  }
  let best = '';
  let bestCount = 0;
  for (const [lang, cnt] of Object.entries(counts)) {
    if (cnt > bestCount) {
      bestCount = cnt;
      best = lang;
    }
  }
  return best || normalizeLangCode(fallbackLang) || 'en';
}

/**
 * Collapse degenerate Whisper repetition loops (e.g. "of the sound of the sound of the sound...")
 * without deleting genuine surrounding speech.
 */
function cleanWhisperRepetitions(text) {
  let out = String(text || '').trim();
  if (!out) return '';
  // Collapse 2-6 word phrases repeated 3+ times consecutively
  const phraseRe = /([\p{L}\p{N}']+(?:[\s,]+[\p{L}\p{N}']+){1,5})(?:[\s,.;:!?]+\1){2,}/giu;
  // Collapse single word repeated 4+ times consecutively
  const wordRe = /\b([\p{L}\p{N}']{2,})(?:[\s,.;:!?]+\1){3,}\b/giu;
  for (let pass = 0; pass < 2; pass++) {
    const next = out.replace(phraseRe, '$1').replace(wordRe, '$1');
    if (next === out) break;
    out = next;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function redactSecrets(s) {
  return String(s || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/gsk_[A-Za-z0-9_\-]+/g, 'gsk_[REDACTED]');
}

function parseCommandArgs(cmdStr) {
  const s = String(cmdStr || '');
  const args = [];
  let cur = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') {
        let j = i;
        while (j < s.length && s[j] === '\\') j++;
        if (j < s.length && s[j] === quote) {
          const bsCount = j - i;
          cur += '\\'.repeat(Math.floor(bsCount / 2));
          if (bsCount % 2 === 1) {
            cur += quote;
          } else {
            quote = null;
          }
          i = j;
          continue;
        }
        cur += s.slice(i, j);
        i = j - 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    cur += ch;
    hasToken = true;
  }

  if (hasToken) args.push(cur);
  return args;
}

function expandEnvVars(str) {
  return String(str).replace(/%([A-Za-z_][A-Za-z0-9_()-]*)%/g, (full, name) => {
    if (process.env[name] !== undefined) return process.env[name];
    const upper = name.toUpperCase();
    for (const k of Object.keys(process.env)) {
      if (k.toUpperCase() === upper && process.env[k] !== undefined) {
        return process.env[k];
      }
    }
    return full;
  });
}

function formatMeetingDate(ts) {
  const d = new Date(ts || Date.now());
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  const pad = n => String(n).padStart(2, '0');
  const ymd = `${valid.getFullYear()}-${pad(valid.getMonth() + 1)}-${pad(valid.getDate())}`;
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return `${ymd} (${weekdays[valid.getDay()]})`;
}

function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function isLikelyHallucination(seg, chunkRms) {
  const text = String(seg.text || '').trim();
  if (!text) return true;
  const noSpeech = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
  const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
  const compression = typeof seg.compression_ratio === 'number' ? seg.compression_ratio : 1;

  if (noSpeech > 0.78 && avgLogprob < -0.85) return true;
  if (noSpeech > 0.90) return true;
  if (compression > 2.8 && text.length > 30) return true; // repetitive loop hallucination

  if (chunkRms < 0.022 || noSpeech > 0.45) {
    if (HALLUCINATION_PATTERNS.some(re => re.test(text))) return true;
  }
  return false;
}

function extractJsonObject(raw) {
  const txt = String(raw || '').trim();
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {}
    }
    return null;
  }
}

/**
 * Format transcript lines as "[MM:SS] SpeakerName: text"
 */
function formatTranscriptText(segments, speakers) {
  const lines = [];
  for (const s of segments || []) {
    const sp = speakers?.[s.speakerId];
    const name = sp ? sp.name : (s.speakerId === 'me' ? 'Me' : s.speakerId);
    lines.push(`[${formatTimestamp(s.startSec)}] ${name}: ${s.text}`);
  }
  return lines.join('\n');
}

/**
 * Simple lexical scorer for selecting the most relevant excerpts of very long transcripts
 * when answering "Ask this meeting" questions.
 */
function retrieveRelevantExcerpts(question, segments, speakers, maxChars = 36000) {
  const full = formatTranscriptText(segments, speakers);
  if (full.length <= maxChars) return full;

  const qTerms = String(question || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3);

  const termSet = new Set(qTerms);
  const scored = segments.map((seg, idx) => {
    const words = `${speakers?.[seg.speakerId]?.name || ''} ${seg.text}`.toLowerCase();
    let score = 0;
    for (const t of termSet) {
      if (words.includes(t)) score += 2;
    }
    // Small recency & length bonus
    if (seg.text.length > 40) score += 0.3;
    return { idx, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const lineOf = i => {
    const seg = segments[i];
    const sp = speakers?.[seg.speakerId];
    const name = sp ? sp.name : seg.speakerId;
    return `[${formatTimestamp(seg.startSec)}] ${name}: ${seg.text}`;
  };

  // Fill character budget in descending relevance order so top matches are never truncated
  const picked = new Set();
  let budget = 0;
  for (const item of scored) {
    for (const d of [0, -1, 1]) {
      const k = item.idx + d;
      if (k < 0 || k >= segments.length || picked.has(k)) continue;
      const cost = lineOf(k).length + 6;
      if (budget + cost > maxChars) continue;
      picked.add(k);
      budget += cost;
    }
    if (budget >= maxChars - 80) break;
  }

  const ordered = [...picked].sort((a, b) => a - b);
  const out = [];
  let lastIdx = -2;
  for (const i of ordered) {
    const line = lineOf(i);
    const gap = i > lastIdx + 1 && out.length > 0 ? '...\n' : '';
    out.push(gap + line);
    lastIdx = i;
  }
  return out.join('\n');
}

class GroqMeetingClient {
  constructor(opts = {}) {
    this.getConfig = opts.getConfig || (() => ({}));
    this.fetchImpl = opts.fetchImpl || global.fetch;
    this.onUsage = opts.onUsage || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.maxRpm = opts.maxRpm || 18;
    this.maxConcurrency = opts.maxConcurrency || 2;
    this._requestTimes = [];
    this._inFlight = 0;
    this._queue = [];
    this._drainTimer = null;
    this._localInFlight = 0;
    this._localQueue = [];
    this._activeControllers = new Set();
    this._activeSleeps = new Set();
    this._abortGeneration = 0;
    this._lastAbortReason = '';
  }

  _sleep(ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._activeSleeps.delete(cancel);
        resolve();
      }, ms);
      const cancel = err => {
        clearTimeout(timer);
        this._activeSleeps.delete(cancel);
        reject(err);
      };
      this._activeSleeps.add(cancel);
    });
  }

  abortAll(reason = 'Cloud Groq AI disabled') {
    this._abortGeneration++;
    this._lastAbortReason = reason;
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    const err = new Error(reason);
    err._abortedAll = true;
    const pending = this._queue.splice(0);
    for (const item of pending) {
      item.reject(err);
    }
    for (const ac of [...this._activeControllers]) {
      try { ac.abort(err); } catch {}
    }
    for (const cancel of [...this._activeSleeps]) {
      try { cancel(err); } catch {}
    }
  }

  _requireKey() {
    const cfg = this.getConfig() || {};
    if (cfg.engine && cfg.engine !== 'groq') {
      throw new Error(`Cloud Groq AI is disabled while Speech engine is set to "${cfg.engine}". Switch to Groq in Settings to use cloud AI.`);
    }
    const key = String(cfg.groqKey || '').trim();
    if (!/^[A-Za-z0-9_\-]{20,}$/.test(key)) {
      throw new Error('Groq API key is missing or invalid. Add your free key in Settings.');
    }
    return key;
  }

  async _scheduleLocal(fn) {
    return new Promise((resolve, reject) => {
      this._localQueue.push({ fn, resolve, reject });
      this._drainLocal();
    });
  }

  _drainLocal() {
    while (this._localInFlight < 1 && this._localQueue.length > 0) {
      const item = this._localQueue.shift();
      this._localInFlight++;
      Promise.resolve()
        .then(() => item.fn())
        .then(res => item.resolve(res), err => item.reject(err))
        .finally(() => {
          this._localInFlight--;
          this._drainLocal();
        });
    }
  }

  async _schedule(fn) {
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    while (this._inFlight < this.maxConcurrency && this._queue.length > 0) {
      const now = Date.now();
      this._requestTimes = this._requestTimes.filter(t => t > now - 60000);
      if (this._requestTimes.length >= this.maxRpm) {
        if (!this._drainTimer) {
          const waitMs = Math.max(250, this._requestTimes[0] + 60050 - now);
          this.onStatus(`Rate-limit pacing (${Math.ceil(waitMs / 1000)}s)…`);
          this._drainTimer = setTimeout(() => {
            this._drainTimer = null;
            this._drain();
          }, waitMs);
        }
        return;
      }
      const item = this._queue.shift();
      this._inFlight++;
      this._requestTimes.push(Date.now());
      Promise.resolve()
        .then(() => item.fn())
        .then(res => item.resolve(res), err => item.reject(err))
        .finally(() => {
          this._inFlight--;
          this._drain();
        });
    }
  }

  /**
   * Transcribe one audio chunk (Int16Array @ 16 kHz) via Groq whisper-large-v3-turbo (verbose_json)
   * or Local Whisper command if engine === 'local'. Fails closed if engine is local/builtin.
   */
  async transcribeChunk(chunk, opts = {}) {
    const cfg = this.getConfig() || {};
    const engine = cfg.engine || 'groq';
    if (engine === 'local') {
      if (!String(cfg.localCmd || '').trim()) {
        throw new Error('Local Whisper engine is selected, but Local command is empty. Configure it in Settings.');
      }
      return this._scheduleLocal(() => this._transcribeLocal(chunk, cfg.localCmd));
    }
    if (engine !== 'groq') {
      throw new Error(`Speech engine "${engine}" is not supported for meeting recording. Switch to Groq or Local Whisper in Settings.`);
    }

    this._requireKey(); // Fail fast synchronously before queuing
    const wavBuf = pcm16ToWav(chunk.pcm);
    const hint = String(opts.prompt || '').trim().slice(0, 500);
    const lang = cfg.lang && cfg.lang !== 'auto' ? cfg.lang : '';
    const gen = this._abortGeneration;

    return this._schedule(async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        // Re-verify privacy/engine mode right before EVERY network attempt & retry
        const apiKey = this._requireKey();
        if (gen !== this._abortGeneration) {
          throw new Error(this._lastAbortReason || 'Cloud Groq AI disabled');
        }
        try {
          const form = new FormData();
          form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), `${chunk.id || 'chunk'}.wav`);
          form.append('model', WHISPER_MODEL);
          form.append('response_format', 'verbose_json');
          form.append('timestamp_granularities[]', 'segment');
          form.append('temperature', '0');
          if (lang) form.append('language', lang);
          if (hint) form.append('prompt', hint);

          const ac = new AbortController();
          this._activeControllers.add(ac);
          const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 45000);
          let res;
          let bodyText = '';
          try {
            res = await this.fetchImpl(`${GROQ_BASE}/audio/transcriptions`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${apiKey}` },
              body: form,
              signal: ac.signal
            });
            if (res.status !== 429) {
              bodyText = await res.text();
            }
          } finally {
            clearTimeout(timer);
            this._activeControllers.delete(ac);
          }

          if (res.status === 429) {
            const ra = parseFloat(res.headers?.get?.('retry-after') || '0');
            const waitMs = Math.min(30000, Math.max(1500, (ra > 0 ? ra * 1000 : 2500 * Math.pow(2, attempt))));
            this.onStatus(`Groq rate limit — retrying in ${Math.ceil(waitMs / 1000)}s…`);
            await this._sleep(waitMs);
            continue;
          }

          if (!res.ok) {
            const msg = redactSecrets(bodyText).slice(0, 220) || `HTTP ${res.status}`;
            if (res.status >= 500 && attempt < 3) {
              await this._sleep(1200 * (attempt + 1));
              continue;
            }
            throw new Error(`Groq Whisper error (${res.status}): ${msg}`);
          }

          const data = JSON.parse(bodyText);
          const billedSecs = Number(data.duration) || chunk.durationSec || (chunk.pcm.length / 16000);
          this.onUsage(billedSecs);

          const rawSegs = Array.isArray(data.segments) && data.segments.length > 0
            ? data.segments
            : (data.text && data.text.trim()
              ? [{ start: 0, end: billedSecs, text: data.text.trim(), no_speech_prob: 0, avg_logprob: -0.2 }]
              : []);

          const cleanSegs = rawSegs
            .filter(s => !isLikelyHallucination(s, chunk.rms || 0.05))
            .map(s => ({
              start: Math.max(0, Number(s.start) || 0),
              end: Math.max(0, Number(s.end) || billedSecs),
              text: cleanWhisperRepetitions(s.text),
              no_speech_prob: s.no_speech_prob,
              avg_logprob: s.avg_logprob
            }))
            .filter(s => s.text.length > 0);

          return {
            language: normalizeLangCode(data.language) || normalizeLangCode(lang) || '',
            duration: billedSecs,
            segments: cleanSegs
          };
        } catch (err) {
          this._requireKey();
          if (gen !== this._abortGeneration) {
            throw err && err._abortedAll ? err : new Error(this._lastAbortReason || 'Cloud Groq AI disabled');
          }
          lastErr = err;
          if (attempt < 3 && (err.name === 'AbortError' || /fetch|network|ECONN|ETIMEDOUT/i.test(String(err.message)))) {
            try {
              await this._sleep(1200 * (attempt + 1));
            } catch (sleepErr) {
              this._requireKey();
              throw sleepErr;
            }
            continue;
          }
          break;
        }
      }
      throw lastErr || new Error('Transcription failed');
    });
  }

  async _transcribeLocal(chunk, localCmd) {
    const rawCmd = String(localCmd || '').trim();
    const rawTokens = parseCommandArgs(rawCmd);
    if (rawTokens.length === 0) {
      throw new Error('Local Whisper engine is selected, but Local command is empty. Configure it in Settings.');
    }
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-mtg-'));
    const tmpFile = path.join(tmpDir, `${crypto.randomBytes(8).toString('hex')}.wav`);
    try {
      const wavBuf = pcm16ToWav(chunk.pcm);
      await fs.promises.writeFile(tmpFile, wavBuf, { flag: 'wx' });
      const resolved = rawTokens.map(tok => tok.split('{file}').map(expandEnvVars).join(tmpFile));
      const [exe, ...args] = resolved;
      const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
      const hasShellOps = /[|&<>]/.test(rawCmd);

      const runViaShellEnv = () => new Promise((resolve, reject) => {
        // Pass tmpFile via env var so spaces, &, and %VAR% inside tmpFile are never re-expanded or split by cmd.exe
        const shellCmd = process.platform === 'win32'
          ? rawCmd.replace(/"\{file\}"|'\{file\}'|\{file\}/g, '"%VOXA_AUDIO_FILE%"')
          : rawCmd.replace(/"\{file\}"|'\{file\}'|\{file\}/g, '"$VOXA_AUDIO_FILE"');
        cp.exec(
          shellCmd,
          {
            timeout: 120000,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, VOXA_AUDIO_FILE: tmpFile }
          },
          (err, stdout, stderr) => {
            if (err && !String(stdout || '').trim()) {
              return reject(new Error(redactSecrets(stderr || err.message).slice(0, 200)));
            }
            resolve(stdout || '');
          }
        );
      });

      const out = (isWinBatch || hasShellOps)
        ? await runViaShellEnv()
        : await new Promise((resolve, reject) => {
            cp.execFile(
              exe,
              args,
              { timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, shell: false },
              (err, stdout, stderr) => {
                if (err && (err.code === 'EINVAL' || err.code === 'ENOENT') && process.platform === 'win32') {
                  runViaShellEnv().then(resolve, reject);
                  return;
                }
                if (err && !String(stdout || '').trim()) {
                  return reject(new Error(redactSecrets(stderr || err.message).slice(0, 200)));
                }
                resolve(stdout || '');
              }
            );
          });
      const text = out.replace(/\[[\d:.\s\->]+\]/g, '').replace(/\s+/g, ' ').trim();
      return {
        language: 'auto',
        duration: chunk.durationSec,
        segments: text ? [{ start: 0, end: chunk.durationSec, text }] : []
      };
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Call Groq chat completions with primary model + automatic fallback model.
   */
  async chatCompletion(messages, opts = {}) {
    this._requireKey(); // Fail fast before starting loop
    const models = opts.model
      ? [opts.model, opts.fallbackModel].filter(Boolean)
      : [SUMMARY_MODEL, FAST_MODEL];
    const gen = this._abortGeneration;

    let lastErr = null;
    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt++) {
        // Re-verify privacy/engine mode right before EVERY network attempt & retry
        const apiKey = this._requireKey();
        if (gen !== this._abortGeneration) {
          throw new Error(this._lastAbortReason || 'Cloud Groq AI disabled');
        }
        try {
          const payload = {
            model,
            temperature: opts.temperature ?? 0.2,
            reasoning_effort: opts.reasoningEffort || 'low',
            max_completion_tokens: opts.maxTokens || 2400,
            messages
          };
          const ac = new AbortController();
          this._activeControllers.add(ac);
          const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 60000);
          let res;
          let raw = '';
          try {
            res = await this.fetchImpl(`${GROQ_BASE}/chat/completions`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify(payload),
              signal: ac.signal
            });
            if (res.status !== 429) {
              raw = await res.text();
            }
          } finally {
            clearTimeout(timer);
            this._activeControllers.delete(ac);
          }

          if (res.status === 429) {
            const ra = parseFloat(res.headers?.get?.('retry-after') || '0');
            const waitMs = Math.min(35000, Math.max(1500, ra > 0 ? ra * 1000 : 2000 * (attempt + 1)));
            await this._sleep(waitMs);
            continue;
          }

          if (!res.ok) {
            lastErr = new Error(`Groq chat (${model}, ${res.status}): ${redactSecrets(raw).slice(0, 220)}`);
            if (res.status >= 500 && attempt < 2) {
              await this._sleep(1000 * (attempt + 1));
              continue;
            }
            break; // try fallback model
          }
          const json = JSON.parse(raw);
          const content = json.choices?.[0]?.message?.content;
          if (!content) {
            lastErr = new Error(`Empty response from ${model}`);
            break;
          }
          return { text: content.trim(), model };
        } catch (err) {
          this._requireKey();
          if (gen !== this._abortGeneration) {
            throw err && err._abortedAll ? err : new Error(this._lastAbortReason || 'Cloud Groq AI disabled');
          }
          lastErr = err;
          if (attempt < 2) {
            try {
              await this._sleep(1000 * (attempt + 1));
            } catch (sleepErr) {
              this._requireKey();
              throw sleepErr;
            }
            continue;
          }
        }
      }
    }
    throw lastErr || new Error('Groq chat completion failed');
  }

  /**
   * Translate transcript segments (including embedded foreign words / code-switching)
   * into a single target language using Groq fast model. Fails closed outside Groq engine.
   */
  async translateSegments({ segments, targetLang }) {
    this._requireKey();
    const targetCode = normalizeLangCode(targetLang);
    if (!targetCode || !Array.isArray(segments) || segments.length === 0) {
      return { translations: {}, targetLang: targetCode, model: FAST_MODEL };
    }
    const targetName = getLangName(targetCode);
    const translations = {};
    let usedModel = FAST_MODEL;

    // Batch up to 24 segments per request so long meetings never exceed token limits
    const BATCH = 24;
    for (let i = 0; i < segments.length; i += BATCH) {
      const slice = segments.slice(i, i + BATCH);
      const payload = {};
      for (const s of slice) {
        const src = String(s.originalText || s.text || '').trim();
        if (s.id && src) payload[s.id] = src;
      }
      if (Object.keys(payload).length === 0) continue;

      const systemPrompt = [
        `You are a precise real-time meeting translator inside Voxa.`,
        `Translate every value in the input JSON object cleanly and naturally into ${targetName}.`,
        `Rules:`,
        `- Translate BOTH full foreign sentences AND embedded foreign words/phrases (code-switching or mixed-language transcription errors) so the final text is 100% natural ${targetName}.`,
        `- Preserve proper nouns, brand/product names, people's names, numbers, and acronyms accurately.`,
        `- If a value is already completely in clean ${targetName}, return it unchanged without paraphrasing.`,
        `- Do not add commentary, speaker labels, or extra keys.`,
        `- Return ONLY a valid JSON object mapping each exact input ID to its ${targetName} string.`
      ].join('\n');

      const res = await this.chatCompletion([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(payload) }
      ], {
        model: FAST_MODEL,
        fallbackModel: SUMMARY_MODEL,
        temperature: 0.1,
        reasoningEffort: 'low',
        maxTokens: 2800
      });
      usedModel = res.model || usedModel;
      const parsed = extractJsonObject(res.text);
      if (parsed && typeof parsed === 'object') {
        for (const id of Object.keys(payload)) {
          if (typeof parsed[id] === 'string' && parsed[id].trim()) {
            translations[id] = parsed[id].trim();
          }
        }
      }
    }

    return { translations, targetLang: targetCode, model: usedModel };
  }

  /**
   * Transcribe an imported audio file buffer (MP3/M4A/WAV/OGG/FLAC/WEBM) via Groq Whisper.
   * Respects engine privacy mode (fails closed outside Groq).
   */
  async transcribeAudioFileBuffer(buf, filename = 'audio.wav', opts = {}) {
    const apiKey = this._requireKey();
    const cfg = this.getConfig() || {};
    const lang = cfg.lang && cfg.lang !== 'auto' ? cfg.lang : '';
    const ext = path.extname(filename).toLowerCase();
    const mimeMap = {
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.mp4': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.flac': 'audio/flac',
      '.webm': 'audio/webm'
    };
    const mime = mimeMap[ext] || 'application/octet-stream';
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mime }), path.basename(filename));
    form.append('model', WHISPER_MODEL);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    if (lang) form.append('language', lang);
    if (opts.prompt) form.append('prompt', String(opts.prompt).slice(0, 240));

    const ac = new AbortController();
    this._activeControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 120000);
    try {
      const res = await this.fetchImpl(`${GROQ_BASE}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: ac.signal
      });
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`Groq Whisper import error (${res.status}): ${redactSecrets(bodyText).slice(0, 220)}`);
      }
      const data = JSON.parse(bodyText);
      const billedSecs = Number(data.duration) || 0;
      if (billedSecs > 0) this.onUsage(billedSecs);
      const rawSegs = Array.isArray(data.segments) && data.segments.length > 0
        ? data.segments
        : (data.text && data.text.trim() ? [{ start: 0, end: billedSecs, text: data.text.trim() }] : []);
      const segments = rawSegs
        .filter(s => !isLikelyHallucination(s, 0.08))
        .map(s => ({
          start: Math.max(0, Number(s.start) || 0),
          end: Math.max(0, Number(s.end) || billedSecs),
          text: cleanWhisperRepetitions(s.text)
        }))
        .filter(s => s.text.length > 0);
      return {
        language: normalizeLangCode(data.language) || normalizeLangCode(lang) || '',
        duration: billedSecs,
        segments
      };
    } finally {
      clearTimeout(timer);
      this._activeControllers.delete(ac);
    }
  }

  /**
   * Generate structured meeting summary (Overview, Key Points, Decisions, Action Items).
   * Supports selectable summary templates and automatic map-reduce for 2+ hour transcripts.
   */
  async generateSummary({ title, app, createdAt, durationSec, participants, notes, segments, speakers, outputLanguage, template = 'executive', customTemplatePrompt = '' }) {
    const transcript = formatTranscriptText(segments, speakers);
    if (!transcript.trim() && !(notes || '').trim()) {
      return {
        overview: 'No transcript or notes captured for this meeting.',
        keyPoints: [],
        decisions: [],
        actionItems: [],
        generatedAt: Date.now(),
        model: SUMMARY_MODEL
      };
    }

    const meetingDate = formatMeetingDate(createdAt);
    const targetCode = normalizeLangCode(outputLanguage) || detectDominantLanguage(segments);
    const targetName = getLangName(targetCode);

    // Summarize all active speakers + time ranges so the LLM never drops later speakers or topic shifts
    const speakerStats = new Map();
    for (const seg of segments || []) {
      const sp = speakers?.[seg.speakerId];
      const name = sp ? sp.name : (seg.speakerId === 'me' ? 'Me' : seg.speakerId);
      const cur = speakerStats.get(name) || { count: 0, first: seg.startSec || 0, last: seg.endSec || seg.startSec || 0 };
      cur.count++;
      cur.first = Math.min(cur.first, seg.startSec || 0);
      cur.last = Math.max(cur.last, seg.endSec || seg.startSec || 0);
      speakerStats.set(name, cur);
    }
    const speakerRoster = [...speakerStats.entries()]
      .map(([name, st]) => `${name} (${st.count} turn${st.count === 1 ? '' : 's'}, ${formatTimestamp(st.first)}–${formatTimestamp(st.last)})`)
      .join('; ');
    const lastSegSec = (segments || []).reduce((mx, s) => Math.max(mx, Number(s.endSec) || Number(s.startSec) || 0), 0);
    const spanLabel = formatTimestamp(Math.max(Number(durationSec) || 0, lastSegSec));

    let sourceMaterial = transcript;
    if (transcript.length > 44000) {
      // Map-reduce for very long meetings (2+ hours)
      const blocks = [];
      const lines = transcript.split('\n');
      let cur = [];
      let len = 0;
      for (const line of lines) {
        if (len + line.length > 32000 && cur.length) {
          blocks.push(cur.join('\n'));
          cur = [];
          len = 0;
        }
        cur.push(line);
        len += line.length + 1;
      }
      if (cur.length) blocks.push(cur.join('\n'));

      const partSummaries = [];
      for (let i = 0; i < blocks.length; i++) {
        this.onStatus(`Summarizing part ${i + 1} of ${blocks.length}…`);
        const part = await this.chatCompletion([
          {
            role: 'system',
            content: `You are an expert executive meeting notetaker. Extract all key facts, speakers, topics, decisions, owners, dates, numbers, and action items from this meeting segment faithfully in ${targetName}. Cover EVERY speaker and EVERY topic in the segment. Do not invent anything. Keep spoken dates relative or anchored to the provided meeting date; never invent a past year.`
          },
          {
            role: 'user',
            content: `Part ${i + 1}/${blocks.length} of meeting "${title || 'Meeting'}" (Date: ${meetingDate}):\n\n${blocks[i]}`
          }
        ], { model: FAST_MODEL, fallbackModel: SUMMARY_MODEL, maxTokens: 1800 });
        partSummaries.push(`--- Part ${i + 1} ---\n${part.text}`);
      }
      sourceMaterial = partSummaries.join('\n\n');
    }

    const participantsLine = Array.isArray(participants) && participants.length
      ? `Participants: ${participants.join(', ')}`
      : '';
    const notesBlock = (notes || '').trim()
      ? `\nUser's live manual notes (incorporate emphasis & context without fabricating):\n"""\n${notes.trim()}\n"""\n`
      : '';

    const tplKey = SUMMARY_TEMPLATES[template] ? template : 'executive';
    const tplGuidance = tplKey === 'custom' && String(customTemplatePrompt || '').trim()
      ? `Custom template focus: ${String(customTemplatePrompt).trim().slice(0, 500)}`
      : `Template style (${SUMMARY_TEMPLATES[tplKey].label}): ${SUMMARY_TEMPLATES[tplKey].guidance}`;

    const systemPrompt = [
      'You are an executive meeting notetaker inside Voxa.',
      'Produce an accurate, structured summary grounded strictly in the transcript and user notes.',
      tplGuidance,
      'CRITICAL COVERAGE RULES:',
      '- Read and cover the ENTIRE transcript chronologically from the first timestamp to the very last timestamp.',
      '- Include ALL speakers and ALL distinct topics or segments discussed — NEVER stop after the first speaker or opening topic, even if the subject or spoken language changes partway through.',
      '- Your keyPoints MUST span the beginning, middle, and end of the recording with [MM:SS] timestamps.',
      `- Write the ENTIRE JSON output (title, overview, keyPoints, decisions, actionItems) in ${targetName}, cleanly translating any passages spoken in other languages.`,
      'Return ONLY valid JSON with this exact schema:',
      '{',
      '  "title": "Short descriptive meeting title (4-8 words)",',
      '  "overview": "2-4 sentence executive overview covering ALL major topics and speakers across the full recording.",',
      '  "keyPoints": ["Concrete bullet point with specific names, numbers, or timestamps [MM:SS]"],',
      '  "decisions": ["Clear decision made during the meeting (empty array if none)"],',
      '  "actionItems": [{"owner": "Name or Unassigned", "task": "Specific next step", "due": "Date/timeframe or empty string"}]',
      '}',
      'Keep spoken dates relative or anchored to the provided meeting date; never invent a past year.',
      'Never invent facts, names, or action items that were not stated.'
    ].join('\n');

    const userPrompt = [
      `Meeting title: ${title || 'Untitled Meeting'}`,
      `Date: ${meetingDate}`,
      `Duration: ${spanLabel}`,
      app ? `App: ${app}` : '',
      speakerRoster ? `Speakers across recording: ${speakerRoster}` : '',
      participantsLine,
      notesBlock,
      'Full Transcript (cover from start to end):',
      sourceMaterial
    ].filter(Boolean).join('\n');

    const res = await this.chatCompletion([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], { model: SUMMARY_MODEL, fallbackModel: FAST_MODEL, reasoningEffort: 'medium', maxTokens: 3200 });

    const parsed = extractJsonObject(res.text);
    if (parsed && typeof parsed === 'object') {
      return {
        suggestedTitle: typeof parsed.title === 'string' ? parsed.title.trim() : '',
        overview: String(parsed.overview || '').trim(),
        keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(x => String(x).trim()).filter(Boolean) : [],
        decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map(x => String(x).trim()).filter(Boolean) : [],
        actionItems: Array.isArray(parsed.actionItems)
          ? parsed.actionItems
            .map(a => typeof a === 'string'
              ? { owner: 'Unassigned', task: a.trim(), due: '', done: false }
              : {
                  owner: String(a?.owner || 'Unassigned').trim(),
                  task: String(a?.task || '').trim(),
                  due: String(a?.due || '').trim(),
                  done: false
                })
            .filter(a => a.task)
          : [],
        generatedAt: Date.now(),
        template: tplKey,
        model: res.model
      };
    }

    return {
      suggestedTitle: '',
      overview: res.text,
      keyPoints: [],
      decisions: [],
      actionItems: [],
      generatedAt: Date.now(),
      template: tplKey,
      model: res.model
    };
  }

  /**
   * Live "What Did I Miss?" quick catch-up during an ongoing meeting (last N seconds).
   */
  async catchUpMeeting({ title, segments, speakers, windowSec = 300, outputLanguage }) {
    this._requireKey();
    const allSegs = Array.isArray(segments) ? segments : [];
    if (!allSegs.length) {
      return { recap: 'No transcript lines captured yet — keep listening and try again in a moment.', model: FAST_MODEL };
    }
    const maxSec = allSegs.reduce((mx, s) => Math.max(mx, Number(s.endSec) || Number(s.startSec) || 0), 0);
    const cutoff = Math.max(0, maxSec - windowSec);
    const recent = allSegs.filter(s => (Number(s.endSec) || Number(s.startSec) || 0) >= cutoff);
    const chosen = recent.length >= 2 ? recent : allSegs.slice(-15);
    const transcript = formatTranscriptText(chosen, speakers).slice(-20000);
    const targetCode = normalizeLangCode(outputLanguage) || detectDominantLanguage(chosen);
    const targetName = getLangName(targetCode);

    const res = await this.chatCompletion([
      {
        role: 'system',
        content: [
          'You are a live meeting catch-up assistant inside Voxa.',
          `Give an ultra-concise 3-5 bullet "What you just missed" recap in ${targetName}.`,
          'Highlight: what is currently being discussed, any decision just made, and any direct question or open item.',
          'Cite timestamps like [04:12]. Be scannable in under 5 seconds. Never invent details.'
        ].join('\n')
      },
      {
        role: 'user',
        content: `Live meeting "${title || 'Meeting'}" (recent transcript):\n\n${transcript}`
      }
    ], { model: FAST_MODEL, fallbackModel: SUMMARY_MODEL, maxTokens: 600, temperature: 0.2 });

    return { recap: res.text, model: res.model };
  }

  /**
   * Draft a crisp follow-up email grounded strictly in the meeting summary, notes, and transcript.
   * Returned as text for the user to review/copy — NEVER sent automatically.
   */
  async draftFollowUpEmail({ title, createdAt, participants, summary, notes, segments, speakers, outputLanguage }) {
    this._requireKey();
    const targetCode = normalizeLangCode(outputLanguage) || detectDominantLanguage(segments || []);
    const targetName = getLangName(targetCode);
    const meetingDate = formatMeetingDate(createdAt);
    const sumBlock = summary
      ? [
          `Overview: ${summary.overview || ''}`,
          summary.keyPoints?.length ? `Key points:\n- ${summary.keyPoints.join('\n- ')}` : '',
          summary.decisions?.length ? `Decisions:\n- ${summary.decisions.join('\n- ')}` : '',
          summary.actionItems?.length
            ? `Action items:\n${summary.actionItems.map(a => `- ${a.owner || 'Unassigned'}: ${a.task}${a.due ? ` (${a.due})` : ''}`).join('\n')}`
            : ''
        ].filter(Boolean).join('\n\n')
      : formatTranscriptText((segments || []).slice(0, 80), speakers).slice(0, 16000);

    const res = await this.chatCompletion([
      {
        role: 'system',
        content: [
          'You draft concise, professional post-meeting follow-up emails.',
          `Write in ${targetName}.`,
          'Start with "Subject: ..." on the first line, then a blank line, then a brief friendly greeting, short summary of outcomes/decisions, bulleted next steps with owners, and a crisp sign-off.',
          'Ground every point strictly in the provided meeting record. Never invent dates, prices, or commitments.'
        ].join('\n')
      },
      {
        role: 'user',
        content: [
          `Meeting: ${title || 'Meeting'} (${meetingDate})`,
          participants?.length ? `Participants: ${participants.join(', ')}` : '',
          notes?.trim() ? `Manual notes:\n${notes.trim().slice(0, 2000)}` : '',
          `Meeting content:\n${sumBlock}`
        ].filter(Boolean).join('\n\n')
      }
    ], { model: SUMMARY_MODEL, fallbackModel: FAST_MODEL, maxTokens: 1200, temperature: 0.25 });

    return { email: res.text, model: res.model };
  }

  /**
   * Cross-meeting "Ask All Meetings" Q&A grounded across the user's entire meeting history.
   */
  async askAllMeetings({ question, meetings, outputLanguage }) {
    this._requireKey();
    const q = String(question || '').trim();
    if (!q) throw new Error('Ask a question first.');
    const list = Array.isArray(meetings) ? meetings : [];
    if (!list.length) {
      return { answer: 'No recorded meetings are available to search yet.', sources: [], model: SUMMARY_MODEL };
    }

    const qTerms = q.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length >= 2);
    const termSet = new Set(qTerms);
    const passages = [];

    for (const m of list) {
      const speakers = m.speakers || {};
      const dateStr = formatMeetingDate(m.createdAt);
      const pushPassage = (text, startSec, spName, boost = 0) => {
        const clean = String(text || '').trim();
        if (!clean) return;
        const low = `${m.title || ''} ${spName || ''} ${clean}`.toLowerCase();
        let score = boost;
        if (low.includes(q.toLowerCase())) score += 8;
        for (const t of termSet) {
          if (low.includes(t)) score += 2;
        }
        if (score > 0 || list.length <= 5) {
          passages.push({
            score: score + (m.createdAt ? Math.min(1, m.createdAt / 1e14) : 0),
            meetingId: m.id,
            meetingTitle: m.title || 'Untitled Meeting',
            dateStr,
            startSec,
            spName,
            text: clean.slice(0, 500)
          });
        }
      };

      if (m.summary?.overview) pushPassage(`Overview: ${m.summary.overview}`, null, '', 1.5);
      for (const kp of m.summary?.keyPoints || []) pushPassage(`Key point: ${kp}`, null, '', 1.2);
      for (const d of m.summary?.decisions || []) pushPassage(`Decision: ${d}`, null, '', 1.5);
      for (const a of m.summary?.actionItems || []) {
        pushPassage(`Action (${a.owner || 'Unassigned'}, ${a.done ? 'done' : 'open'}): ${a.task}${a.due ? ` [${a.due}]` : ''}`, null, '', 1.4);
      }
      if (m.notes?.trim()) pushPassage(`Notes: ${m.notes.trim()}`, null, '', 1.2);
      for (const seg of m.segments || []) {
        const spName = speakers[seg.speakerId]?.name || seg.speakerId;
        pushPassage(seg.text, seg.startSec, spName, 0);
      }
    }

    passages.sort((a, b) => b.score - a.score);
    const picked = [];
    let chars = 0;
    const usedMeetings = new Map();
    for (const p of passages) {
      const tsTag = p.startSec != null ? ` @ ${formatTimestamp(p.startSec)}` : '';
      const line = `[${p.meetingTitle} | ${p.dateStr}${tsTag}] ${p.spName ? p.spName + ': ' : ''}${p.text}`;
      if (chars + line.length + 2 > 34000) continue;
      picked.push(line);
      chars += line.length + 2;
      if (!usedMeetings.has(p.meetingId)) {
        usedMeetings.set(p.meetingId, { id: p.meetingId, title: p.meetingTitle, date: p.dateStr });
      }
      if (picked.length >= 90) break;
    }

    if (!picked.length) {
      return { answer: 'None of your recorded meetings appear to mention that topic.', sources: [], model: SUMMARY_MODEL };
    }

    const langHint = normalizeLangCode(outputLanguage)
      ? `Reply in ${getLangName(outputLanguage)} unless the user explicitly asks in another language.`
      : 'Reply in the same language as the user question.';

    const res = await this.chatCompletion([
      {
        role: 'system',
        content: [
          'You are Voxa\'s cross-meeting AI assistant answering questions across the user\'s meeting library.',
          'Ground every claim strictly in the provided meeting excerpts.',
          'Cite each fact with the exact meeting title and timestamp when available, e.g. [Q4 Roadmap | 04:18].',
          'If the excerpts do not contain the answer, say so plainly.',
          langHint
        ].join('\n')
      },
      {
        role: 'user',
        content: `Question: ${q}\n\nRelevant excerpts across meetings:\n${picked.join('\n')}`
      }
    ], { model: SUMMARY_MODEL, fallbackModel: FAST_MODEL, maxTokens: 1800, temperature: 0.2 });

    return {
      answer: res.text,
      sources: [...usedMeetings.values()].slice(0, 8),
      model: res.model
    };
  }

  /**
   * Generate a Pre-Meeting Brief for an upcoming calendar event from related past meetings.
   */
  async generatePreMeetingBrief({ event, relatedMeetings, outputLanguage }) {
    this._requireKey();
    const rel = Array.isArray(relatedMeetings) ? relatedMeetings : [];
    const targetName = getLangName(normalizeLangCode(outputLanguage) || 'en');
    const contextBlocks = rel.map(m => {
      const openActs = (m.summary?.actionItems || []).filter(a => !a.done);
      return [
        `### ${m.title} (${formatMeetingDate(m.createdAt)})`,
        m.summary?.overview ? `Overview: ${m.summary.overview}` : '',
        m.summary?.decisions?.length ? `Decisions: ${m.summary.decisions.join('; ')}` : '',
        openActs.length ? `Open action items:\n${openActs.map(a => `- ${a.owner}: ${a.task}${a.due ? ` (${a.due})` : ''}`).join('\n')}` : '',
        m.notes?.trim() ? `Notes: ${m.notes.trim().slice(0, 600)}` : ''
      ].filter(Boolean).join('\n');
    }).join('\n\n');

    if (!contextBlocks.trim()) {
      return { brief: 'No prior meetings with these attendees or topic yet — start fresh!', model: FAST_MODEL };
    }

    const res = await this.chatCompletion([
      {
        role: 'system',
        content: [
          `You prepare concise pre-meeting briefs in ${targetName}.`,
          'Synthesize prior context, unresolved action items to follow up on, and 2-4 concrete talking points for the upcoming call.',
          'Ground every line strictly in the provided prior meeting records.'
        ].join('\n')
      },
      {
        role: 'user',
        content: [
          `Upcoming meeting: ${event.title}`,
          event.participants?.length ? `Attendees: ${event.participants.join(', ')}` : '',
          `\nRelated prior meetings:\n${contextBlocks.slice(0, 20000)}`
        ].filter(Boolean).join('\n')
      }
    ], { model: FAST_MODEL, fallbackModel: SUMMARY_MODEL, maxTokens: 900, temperature: 0.2 });

    return { brief: res.text, model: res.model };
  }

  /**
   * Identify unnamed remote speakers (remote_1, remote_2, ...) from spoken introductions,
   * direct address cues, and optional participant list. Only returns high-confidence matches.
   */
  async inferSpeakerNames({ segments, speakers, participants, notes, throwOnConfigError = false }) {
    if (throwOnConfigError) {
      this._requireKey();
    }
    const unnamed = Object.values(speakers || {}).filter(s => s.track === 'sys' && !s.customName && /^Speaker \d+$/i.test(s.name));
    if (unnamed.length === 0 || !segments || segments.length < 2) return {};

    // Build focused transcript excerpt (first 120 turns + any turns mentioning participant names)
    const lines = [];
    for (let i = 0; i < Math.min(segments.length, 140); i++) {
      const seg = segments[i];
      const sp = speakers[seg.speakerId];
      lines.push(`[${seg.speakerId} (${sp?.name || seg.speakerId})] ${seg.text}`);
    }

    const prompt = [
      'Identify the real first names (or full names) of unnamed remote speakers from explicit cues in this meeting transcript (self-introductions like "Hi, this is Sarah", direct handoffs like "Thanks John, over to you" followed by the next speaker, or matching the participant list).',
      `Unnamed speaker IDs to consider: ${unnamed.map(u => `${u.id} (${u.name})`).join(', ')}`,
      participants?.length ? `Known participants: ${participants.join(', ')}` : '',
      notes?.trim() ? `User notes: ${notes.trim().slice(0, 600)}` : '',
      'Rules:',
      '- Return ONLY a JSON object mapping speakerId to name, e.g. {"remote_1": "Sarah"}.',
      '- Omit any speakerId unless there is clear evidence. Never guess.',
      '- Never rename "me".',
      '',
      'Transcript:',
      lines.join('\n').slice(0, 16000)
    ].filter(Boolean).join('\n');

    try {
      const res = await this.chatCompletion([
        { role: 'system', content: 'Return ONLY a valid JSON object mapping speaker IDs to clearly evidenced real names.' },
        { role: 'user', content: prompt }
      ], { model: FAST_MODEL, fallbackModel: SUMMARY_MODEL, maxTokens: 400, temperature: 0.1 });

      const obj = extractJsonObject(res.text);
      return obj && typeof obj === 'object' ? obj : {};
    } catch {
      if (throwOnConfigError) {
        this._requireKey();
      }
      return {};
    }
  }

  /**
   * Grounded Q&A over a meeting's transcript, summary, and notes ("Ask this meeting").
   */
  async askMeeting({ question, title, notes, summary, segments, speakers, history, outputLanguage }) {
    const excerpts = retrieveRelevantExcerpts(question, segments, speakers, 36000);
    const summaryText = summary?.overview
      ? `Summary:\n${summary.overview}\nKey points: ${(summary.keyPoints || []).join('; ')}\nDecisions: ${(summary.decisions || []).join('; ')}\n`
      : '';
    const notesText = (notes || '').trim() ? `User manual notes:\n${notes.trim().slice(0, 4000)}\n` : '';
    const langHint = normalizeLangCode(outputLanguage)
      ? `Reply in ${getLangName(outputLanguage)} unless the user explicitly asks in another language.`
      : 'Reply in the same language as the user question.';

    const systemMsg = [
      `You are Voxa's meeting assistant answering questions about the meeting "${title || 'Untitled Meeting'}".`,
      'Ground every claim strictly in the provided transcript, summary, and manual notes.',
      'Cite timestamps like [04:18] when referring to specific statements in the transcript.',
      'If the meeting did not cover the answer, state that plainly instead of guessing.',
      langHint,
      'Be concise, direct, and easy to scan.'
    ].join('\n');

    const msgs = [
      { role: 'system', content: systemMsg },
      {
        role: 'user',
        content: `Meeting context:\n${summaryText}${notesText}\nTranscript:\n${excerpts || '(empty transcript)'}`
      },
      { role: 'assistant', content: 'Understood. I have reviewed the meeting context and will answer strictly from it with timestamp citations.' }
    ];

    // Include last 6 Q&A turns for multi-turn follow-ups
    const recentQa = Array.isArray(history) ? history.slice(-6) : [];
    for (const turn of recentQa) {
      if (turn.q && turn.a) {
        msgs.push({ role: 'user', content: turn.q });
        msgs.push({ role: 'assistant', content: turn.a });
      }
    }
    msgs.push({ role: 'user', content: question });

    const res = await this.chatCompletion(msgs, {
      model: SUMMARY_MODEL,
      fallbackModel: FAST_MODEL,
      maxTokens: 1600,
      temperature: 0.2
    });
    return { answer: res.text, model: res.model };
  }
}

module.exports = {
  GroqMeetingClient,
  WHISPER_MODEL,
  SUMMARY_MODEL,
  FAST_MODEL,
  SUMMARY_TEMPLATES,
  LANG_NAMES,
  normalizeLangCode,
  getLangName,
  guessTextLanguage,
  hasMixedLanguageMarkers,
  detectDominantLanguage,
  cleanWhisperRepetitions,
  formatTimestamp,
  formatTranscriptText,
  isLikelyHallucination,
  extractJsonObject,
  retrieveRelevantExcerpts,
  redactSecrets,
  parseCommandArgs
};
