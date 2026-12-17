'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SAMPLE_RATE,
  pcm16ToWav,
  computeRms,
  detectBleed,
  extractVoiceFingerprint,
  cosineSimilarity
} = require('../meetings/audio-dsp');
const { DualTrackChunker, FRAME_SAMPLES } = require('../meetings/chunker');
const { MeetingDiarizer } = require('../meetings/diarizer');
const { classifySnapshot, MeetingDetectionTracker } = require('../meetings/detector-classifier');
const {
  MeetingStore,
  createMeetingId,
  exportFullMarkdown,
  exportSummaryMarkdown
} = require('../meetings/store');
const {
  GroqMeetingClient,
  isLikelyHallucination,
  extractJsonObject,
  retrieveRelevantExcerpts
} = require('../meetings/groq-client');

/**
 * Synthesize a realistic voiced harmonic speech-like signal with given fundamental F0,
 * formant resonances, amplitude, and duration so DSP, VAD, and voiceprint clustering
 * can be verified deterministically.
 */
function synthVoice(durationSec, { f0 = 120, formants = [500, 1500, 2500], amp = 0.28, phase = 0 } = {}) {
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    // Gentle syllable modulation at 4 Hz
    const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * t + phase);
    let val = 0;
    // Glottal harmonic series shaped by Gaussian formant envelopes
    for (let h = 1; h <= 24; h++) {
      const freq = f0 * h;
      if (freq > 6800) break;
      let gain = 0.08 / Math.sqrt(h);
      for (const fm of formants) {
        const bw = fm * 0.16;
        const diff = (freq - fm) / bw;
        gain += Math.exp(-0.5 * diff * diff) * 0.65;
      }
      val += gain * Math.sin(2 * Math.PI * freq * t + h * 0.37 + phase);
    }
    const s = Math.max(-1, Math.min(1, val * env * amp * 0.38));
    out[i] = Math.round(s * 32767);
  }
  return out;
}

/* ---------- 1. audio-dsp tests ---------- */

test('pcm16ToWav writes valid 16 kHz mono RIFF WAVE header and payload', () => {
  const pcm = new Int16Array([0, 1234, -5678, 32767, -32768]);
  const wav = pcm16ToWav(pcm, 16000);
  assert.equal(wav.length, 44 + pcm.length * 2);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);     // PCM
  assert.equal(wav.readUInt16LE(22), 1);     // Mono
  assert.equal(wav.readUInt32LE(24), 16000); // 16 kHz
  assert.equal(wav.readUInt32LE(40), pcm.length * 2);
  assert.equal(wav.readInt16LE(46), 1234);
  assert.equal(wav.readInt16LE(48), -5678);
});

test('detectBleed catches delayed speaker echo into mic and preserves local crosstalk', () => {
  const sysSignal = synthVoice(0.25, { f0: 190, formants: [650, 1900, 2900], amp: 0.45 });
  const lagSamples = 320; // 20ms acoustic delay from speakers to mic
  const micBleed = new Int16Array(FRAME_SAMPLES);
  const tailStart = sysSignal.length - FRAME_SAMPLES;
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    // Attenuated delayed echo (35% amplitude)
    micBleed[i] = Math.round(sysSignal[tailStart - lagSamples + i] * 0.35);
  }

  const resBleed = detectBleed(micBleed, sysSignal);
  assert.equal(resBleed.isBleed, true, `Expected bleed detected, got corr=${resBleed.correlation}`);
  assert.ok(resBleed.correlation > 0.7);

  // Local user talking loudly over remote speaker (different pitch/phase + higher energy)
  const localVoice = synthVoice(0.02, { f0: 112, formants: [420, 1200, 2300], amp: 0.85, phase: 1.7 });
  const resLocal = detectBleed(localVoice, sysSignal);
  assert.equal(resLocal.isBleed, false, 'Strong local crosstalk should not be suppressed as bleed');

  // Silent system track -> never bleed
  const silentSys = new Int16Array(sysSignal.length);
  const resSilent = detectBleed(micBleed, silentSys);
  assert.equal(resSilent.isBleed, false);
});

test('extractVoiceFingerprint separates distinct voices and clusters same voice', () => {
  const spkA1 = synthVoice(2.2, { f0: 110, formants: [450, 1250, 2400], amp: 0.35, phase: 0.1 });
  const spkA2 = synthVoice(2.2, { f0: 114, formants: [460, 1270, 2420], amp: 0.26, phase: 1.9 });
  const spkB1 = synthVoice(2.2, { f0: 230, formants: [780, 2250, 3200], amp: 0.32, phase: 0.4 });

  const vA1 = extractVoiceFingerprint(spkA1);
  const vA2 = extractVoiceFingerprint(spkA2);
  const vB1 = extractVoiceFingerprint(spkB1);

  assert.ok(vA1 && vA2 && vB1, 'All three voiced clips should produce fingerprints');
  const simSame = cosineSimilarity(vA1, vA2);
  const simDiff = cosineSimilarity(vA1, vB1);
  assert.ok(simSame > 0.90, `Same speaker similarity expected >0.90, got ${simSame.toFixed(3)}`);
  assert.ok(simDiff < 0.72, `Different speaker similarity expected <0.72, got ${simDiff.toFixed(3)}`);
});

/* ---------- 2. DualTrackChunker tests ---------- */

test('DualTrackChunker separates mic vs sys, suppresses bleed, and splits long monologues', () => {
  const chunker = new DualTrackChunker({ bleedSuppression: true });
  const chunks = [];
  chunker.on('chunk', c => chunks.push(c));

  const silence = new Int16Array(FRAME_SAMPLES);
  const feedFrames = (micBuf, sysBuf) => {
    const n = Math.floor(Math.min(micBuf.length, sysBuf.length) / FRAME_SAMPLES);
    for (let i = 0; i < n; i++) {
      chunker.pushFrame(
        micBuf.subarray(i * FRAME_SAMPLES, (i + 1) * FRAME_SAMPLES),
        sysBuf.subarray(i * FRAME_SAMPLES, (i + 1) * FRAME_SAMPLES)
      );
    }
  };

  // Phase 1: Remote speaks for 2s with 30% delayed speaker bleed into mic -> should emit ONLY 'sys'
  const remote2s = synthVoice(2.0, { f0: 205, formants: [700, 2100, 3000], amp: 0.4 });
  const bledMic2s = new Int16Array(remote2s.length);
  for (let i = 160; i < remote2s.length; i++) bledMic2s[i] = Math.round(remote2s[i - 160] * 0.3);
  feedFrames(bledMic2s, remote2s);
  // 3.4s silence to close short <8s turn
  for (let i = 0; i < 170; i++) chunker.pushFrame(silence, silence);

  assert.equal(chunks.length, 1, 'Bleed into mic should not emit a duplicate mic chunk');
  assert.equal(chunks[0].track, 'sys');

  // Phase 2: User speaks into mic for 2s while remote is silent -> should emit 'mic'
  const mic2s = synthVoice(2.0, { f0: 115, formants: [450, 1250, 2400], amp: 0.35 });
  feedFrames(mic2s, new Int16Array(mic2s.length));
  for (let i = 0; i < 170; i++) chunker.pushFrame(silence, silence);

  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].track, 'mic');

  // Phase 3: Continuous 35s remote monologue with zero pauses -> must split cleanly at <=26s cap
  const longSpeech = synthVoice(35.0, { f0: 180, formants: [620, 1800, 2800], amp: 0.32 });
  feedFrames(new Int16Array(longSpeech.length), longSpeech);
  chunker.flush();

  const sysChunks = chunks.filter(c => c.track === 'sys');
  assert.ok(sysChunks.length >= 3, `Expected monologue split into >=2 chunks + earlier chunk, got ${sysChunks.length}`);
  for (const c of sysChunks) {
    assert.ok(c.durationSec <= 26.5, `Chunk exceeded 26s cap: ${c.durationSec}s`);
  }
});

/* ---------- 3. MeetingDiarizer tests ---------- */

test('MeetingDiarizer attributes mic to Me, clusters two remote voices, respects custom renames and merges', () => {
  const diarizer = new MeetingDiarizer({ meName: 'Don' });
  const voiceA = synthVoice(2.5, { f0: 108, formants: [420, 1200, 2300], amp: 0.35, phase: 0.2 });
  const voiceB = synthVoice(2.5, { f0: 235, formants: [800, 2300, 3250], amp: 0.35, phase: 0.9 });
  const voiceA2 = synthVoice(2.5, { f0: 112, formants: [435, 1220, 2350], amp: 0.30, phase: 2.1 });

  const idMe = diarizer.assignTurn({ track: 'mic', pcm: voiceA, startSec: 0, endSec: 2.5 });
  assert.equal(idMe, 'me');

  const id1 = diarizer.assignTurn({ track: 'sys', pcm: voiceA, startSec: 3, endSec: 5.5 });
  const id2 = diarizer.assignTurn({ track: 'sys', pcm: voiceB, startSec: 6.5, endSec: 9.0 });
  const id3 = diarizer.assignTurn({ track: 'sys', pcm: voiceA2, startSec: 10.5, endSec: 13.0 });

  assert.equal(id1, 'remote_1');
  assert.equal(id2, 'remote_2');
  assert.equal(id3, 'remote_1', 'Returning voice A should cluster back to remote_1');

  // Manual rename should never be overwritten by AI naming
  diarizer.renameSpeaker('remote_1', 'Marcus', true);
  const applied = diarizer.applyAiNames({ remote_1: 'WrongName', remote_2: 'Sarah' });
  assert.equal(applied.length, 1);
  assert.equal(applied[0].speakerId, 'remote_2');
  assert.equal(diarizer.getSpeakers().remote_1.name, 'Marcus');
  assert.equal(diarizer.getSpeakers().remote_2.name, 'Sarah');

  // Merge remote_2 into remote_1
  assert.equal(diarizer.mergeSpeakers('remote_2', 'remote_1'), true);
  assert.equal(diarizer.getSpeakers().remote_2, undefined);
  assert.equal(diarizer.getSpeakers().remote_1.segmentCount, 3);
});

/* ---------- 4. Meeting Detection Classifier tests ---------- */

test('classifySnapshot and MeetingDetectionTracker accurately detect real calls without false positives', () => {
  // YouTube playing in Brave -> NO match
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 100, name: 'brave' }],
    windows: [{ pid: 100, name: 'brave', title: 'Cool Video - YouTube - Brave' }]
  }), null);

  // Idle Discord chat open (no mic) -> NO match
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 200, name: 'discord' }],
    windows: [{ pid: 200, name: 'discord', title: '#general - Discord' }]
  }), null);

  // Voxa itself using mic -> excluded
  assert.equal(classifySnapshot({
    capture: [{ pid: 300, name: 'voxa' }, { pid: 301, name: 'powershell' }],
    render: [],
    windows: [{ pid: 300, name: 'voxa', title: 'Voxa Dictation' }]
  }), null);

  // Idle Teams Chat (including unread counts "(1) "), Zoom Workplace, generic Webex with render audio (no mic) -> NO false positive
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 401, name: 'ms-teams' }],
    windows: [{ pid: 401, name: 'ms-teams', title: 'Chat | Alex | Microsoft Teams' }]
  }), null);
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 401, name: 'ms-teams' }],
    windows: [{ pid: 401, name: 'ms-teams', title: '(1) Chat | Alex | Microsoft Teams' }]
  }), null);
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 401, name: 'ms-teams' }],
    windows: [{ pid: 401, name: 'ms-teams', title: '(2) Calendar | Microsoft Teams' }]
  }), null);
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 402, name: 'zoom' }],
    windows: [{ pid: 402, name: 'zoom', title: 'Zoom Workplace' }]
  }), null);
  assert.equal(classifySnapshot({
    capture: [],
    render: [{ pid: 403, name: 'webex' }],
    windows: [{ pid: 403, name: 'webex', title: 'Webex' }]
  }), null);

  // Active Microsoft Teams call
  const teamsSnap = {
    capture: [{ pid: 400, name: 'ms-teams' }],
    render: [{ pid: 400, name: 'ms-teams' }],
    windows: [{ pid: 400, name: 'ms-teams', title: 'Q4 Roadmap Sync | Microsoft Teams' }]
  };
  const teamsCand = classifySnapshot(teamsSnap);
  assert.equal(teamsCand.app, 'Microsoft Teams');
  assert.match(teamsCand.title, /Q4 Roadmap Sync/);

  // Active Google Meet in Chrome
  const meetCand = classifySnapshot({
    capture: [{ pid: 500, name: 'chrome' }],
    render: [{ pid: 500, name: 'chrome' }],
    windows: [{ pid: 500, name: 'chrome', title: 'Meet - abc-defg-hij - Google Chrome' }]
  });
  assert.equal(meetCand.app, 'Google Meet');

  // Tracker debounce (2 scans to confirm, dismiss suppresses, call end resets)
  const tracker = new MeetingDetectionTracker({ confirmScans: 2, endScans: 2 });
  assert.equal(tracker.update(teamsSnap), null); // 1st scan: pending
  const ev = tracker.update(teamsSnap);          // 2nd scan: confirmed!
  assert.equal(ev.type, 'detected');
  assert.equal(ev.meeting.app, 'Microsoft Teams');

  tracker.dismiss(ev.meeting.sessionKey);
  assert.equal(tracker.update(teamsSnap), null); // already active/dismissed

  // Call ends after 2 empty scans
  const emptySnap = { capture: [], render: [], windows: [] };
  assert.equal(tracker.update(emptySnap), null);
  const endEv = tracker.update(emptySnap);
  assert.equal(endEv.type, 'ended');
});

/* ---------- 5. MeetingStore & Markdown Export tests ---------- */

test('MeetingStore persists atomically, searches transcripts, rejects bad IDs, and exports Markdown', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-store-test-'));
  try {
    const store = new MeetingStore(tmpDir);
    const id = createMeetingId(new Date('2026-12-16T14:00:00Z'));
    const meeting = {
      id,
      title: 'Architecture Review',
      app: 'Microsoft Teams',
      createdAt: Date.now(),
      endedAt: Date.now() + 600000,
      durationSec: 600,
      status: 'ready',
      participants: ['Don', 'Sarah'],
      speakers: {
        me: { id: 'me', name: 'Don', track: 'mic', customName: true, color: '#ff2e93', segmentCount: 1 },
        remote_1: { id: 'remote_1', name: 'Sarah', track: 'sys', customName: true, color: '#58c4ff', segmentCount: 1 }
      },
      segments: [
        { id: 'seg_1', speakerId: 'me', track: 'mic', startSec: 12, endSec: 20, text: 'Let us ship WASAPI loopback on Friday.' },
        { id: 'seg_2', speakerId: 'remote_1', track: 'sys', startSec: 22, endSec: 30, text: 'Sounds good, I will review the NSIS installer.' }
      ],
      notes: 'Double check WDA_EXCLUDEFROMCAPTURE flag.',
      summary: {
        overview: 'Aligned on Friday release of WASAPI meeting recorder.',
        keyPoints: ['Dual-channel WASAPI loopback confirmed [00:12]'],
        decisions: ['Ship on Friday'],
        actionItems: [{ owner: 'Sarah', task: 'Review NSIS installer', due: 'Thursday', done: false }]
      },
      qa: []
    };

    await store.saveMeeting(meeting);
    const loaded = await store.getMeeting(id);
    assert.equal(loaded.title, 'Architecture Review');
    assert.equal(loaded.segments.length, 2);

    // Search hits deep transcript text
    const hits = await store.listMeetings('NSIS installer');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, id);

    // Search miss
    assert.equal((await store.listMeetings('nonexistent-xyz')).length, 0);

    // Path traversal rejected
    await assert.rejects(() => store.getMeeting('../voxa-data'), /Invalid meeting ID/);

    // Markdown exports
    const md = exportFullMarkdown(loaded);
    assert.match(md, /# Architecture Review/);
    assert.match(md, /- \[ \] \*\*Sarah:\*\* Review NSIS installer _\(Thursday\)_/);
    assert.match(md, /\*\*\[00:12\] Don:\*\* Let us ship WASAPI loopback on Friday\./);
    assert.match(exportSummaryMarkdown(loaded), /## Decisions/);

    // Delete cleans up file & index
    await store.deleteMeeting(id);
    assert.equal((await store.listMeetings()).length, 0);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 6. GroqMeetingClient retry, hallucination filter, and fallback tests ---------- */

test('GroqMeetingClient retries 429, filters hallucinations, and falls back from 120b to 20b', async () => {
  assert.equal(isLikelyHallucination({ text: 'Thank you.', no_speech_prob: 0.6, avg_logprob: -0.5 }, 0.015), true);
  assert.equal(isLikelyHallucination({ text: 'We should deploy at 3pm.', no_speech_prob: 0.05, avg_logprob: -0.15 }, 0.06), false);

  const parsed = extractJsonObject('```json\n{"overview":"Done","keyPoints":["A"]}\n```');
  assert.equal(parsed.overview, 'Done');

  // Mock fetch: Whisper returns 429 once then 200 verbose_json
  let whisperCalls = 0;
  let usageSecs = 0;
  const mockFetch = async (url, init) => {
    if (url.includes('/audio/transcriptions')) {
      whisperCalls++;
      if (whisperCalls === 1) {
        return { status: 429, ok: false, headers: new Headers({ 'retry-after': '0.01' }), text: async () => 'rate limited' };
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers(),
        text: async () => JSON.stringify({
          duration: 3.5,
          language: 'en',
          segments: [
            { start: 0, end: 1.2, text: 'Thank you.', no_speech_prob: 0.92, avg_logprob: -1.1 },
            { start: 1.3, end: 3.4, text: 'Budget is approved for Q1.', no_speech_prob: 0.04, avg_logprob: -0.12 }
          ]
        })
      };
    }
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(init.body);
      if (body.model === 'openai/gpt-oss-120b') {
        return { status: 503, ok: false, headers: new Headers(), text: async () => 'overloaded' };
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers(),
        text: async () => JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ title: 'Q1 Budget Sync', overview: 'Budget approved.', keyPoints: ['Q1 approved'], decisions: ['Approve budget'], actionItems: [] }) } }]
        })
      };
    }
    throw new Error('Unexpected URL ' + url);
  };

  const client = new GroqMeetingClient({
    getConfig: () => ({ engine: 'groq', groqKey: 'gsk_testkey_12345678901234567890', lang: 'auto' }),
    fetchImpl: mockFetch,
    onUsage: secs => { usageSecs += secs; }
  });

  const tr = await client.transcribeChunk({ id: 'chk_1', pcm: new Int16Array(16000 * 2), durationSec: 2, rms: 0.05 });
  assert.equal(whisperCalls, 2);
  assert.equal(usageSecs, 3.5);
  assert.equal(tr.segments.length, 1);
  assert.equal(tr.segments[0].text, 'Budget is approved for Q1.');

  const summary = await client.generateSummary({
    title: 'Meeting',
    segments: [{ speakerId: 'me', startSec: 1.3, text: 'Budget is approved for Q1.' }],
    speakers: { me: { name: 'Don' } },
    notes: ''
  });
  assert.equal(summary.model, 'openai/gpt-oss-20b');
  assert.equal(summary.suggestedTitle, 'Q1 Budget Sync');
  assert.deepEqual(summary.decisions, ['Approve budget']);

  // Verify excerpt retriever bounds huge transcripts
  const hugeSegs = Array.from({ length: 1200 }, (_, i) => ({
    speakerId: 'me',
    startSec: i * 5,
    text: i === 800 ? 'The PostgreSQL failover test passed in 14 seconds.' : `Routine status update number ${i} discussing general operations.`
  }));
  const excerpts = retrieveRelevantExcerpts('What happened with PostgreSQL failover?', hugeSegs, { me: { name: 'Don' } }, 4000);
  assert.ok(excerpts.length <= 4000);
  assert.match(excerpts, /PostgreSQL failover test passed/);
});

/* ---------- 7. Regression tests for adversarial review findings ---------- */

test('GroqMeetingClient enforces local privacy mode and aborts stalled response bodies', async () => {
  let fetchCalled = 0;
  const mockFetch = async () => {
    fetchCalled++;
    return { status: 200, ok: true, headers: new Headers(), text: async () => '{}' };
  };

  // Local engine with empty localCmd + valid groqKey MUST NOT send audio or text to Groq
  const localClient = new GroqMeetingClient({
    getConfig: () => ({ engine: 'local', localCmd: '', groqKey: 'gsk_testkey_12345678901234567890' }),
    fetchImpl: mockFetch
  });
  await assert.rejects(
    () => localClient.transcribeChunk({ id: 'chk_p', pcm: new Int16Array(16000), durationSec: 1 }),
    /Local command is empty/
  );
  await assert.rejects(
    () => localClient.generateSummary({ title: 'Private', segments: [{ speakerId: 'me', startSec: 0, text: 'Secret' }], speakers: { me: { name: 'Me' } } }),
    /Cloud Groq AI is disabled/
  );
  assert.equal(fetchCalled, 0, 'Local mode must never hit Groq HTTP endpoint');

  // Builtin engine also fails closed
  const builtinClient = new GroqMeetingClient({
    getConfig: () => ({ engine: 'builtin', groqKey: 'gsk_testkey_12345678901234567890' }),
    fetchImpl: mockFetch
  });
  await assert.rejects(
    () => builtinClient.transcribeChunk({ id: 'chk_b', pcm: new Int16Array(16000), durationSec: 1 }),
    /not supported/
  );
  assert.equal(fetchCalled, 0);

  // Stalled body after headers must abort within timeoutMs
  const stalledClient = new GroqMeetingClient({
    getConfig: () => ({ engine: 'groq', groqKey: 'gsk_testkey_12345678901234567890' }),
    fetchImpl: async (_, init) => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      text: () => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    })
  });
  await assert.rejects(
    () => stalledClient.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'openai/gpt-oss-20b', timeoutMs: 25 }),
    /aborted/
  );
});

test('MeetingStore recovers corrupt index without hiding existing meetings and emits no unhandledRejection', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-store-reg-'));
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const store = new MeetingStore(tmpDir);
    const id1 = createMeetingId(new Date('2026-12-16T10:00:00Z'));
    const id2 = createMeetingId(new Date('2026-12-16T11:00:00Z'));
    await store.saveMeeting({ id: id1, title: 'Existing One', createdAt: 1000, status: 'ready', segments: [], speakers: {} });

    // Corrupt index.json
    await fs.promises.writeFile(store.indexPath, '{CORRUPT JSON', 'utf8');

    // Save a second meeting -> index must rebuild and retain Existing One!
    await store.saveMeeting({ id: id2, title: 'Second One', createdAt: 2000, status: 'ready', segments: [], speakers: {} });
    const listed = await store.listMeetings();
    assert.equal(listed.length, 2, 'Corrupt index recovery must preserve existing meetings');

    // Simulate failed write -> must reject caller cleanly with zero unhandledRejection and zero leftover .tmp files
    const badStore = new MeetingStore(path.join(tmpDir, 'bad'));
    const origWrite = fs.promises.writeFile;
    fs.promises.writeFile = async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    try {
      await assert.rejects(() => badStore.saveMeeting({ id: id1, title: 'Fail', createdAt: 1, segments: [], speakers: {} }), /ENOSPC/);
    } finally {
      fs.promises.writeFile = origWrite;
    }
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled, 0, 'Store write failure must not emit unhandledRejection');
    const leftovers = (await fs.promises.readdir(path.join(tmpDir, 'bad')).catch(() => [])).filter(f => f.includes('.tmp.'));
    assert.equal(leftovers.length, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('MeetingCoordinator merges speakers, preserves concurrent edits during Ask, and does not resurrect deleted meetings', async () => {
  const Module = require('module');
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-coord-reg-'));
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'electron') {
      return {
        ipcMain: { handle() {}, on() {}, removeListener() {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        BrowserWindow: class {
          constructor() { this.webContents = { once() {}, send() {} }; }
          setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setContentProtection() {} setMenu() {}
          on() {} loadFile() {} getBounds() { return { x: 0, y: 0, width: 448, height: 82 }; } setBounds() {} setPosition() {}
          isVisible() { return false; } showInactive() {} hide() {} destroy() {} isDestroyed() { return false; }
        },
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
          getCursorScreenPoint: () => ({ x: 500, y: 500 }),
          getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
          getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
        }
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../meetings/coordinator')];
    const { MeetingCoordinator } = require('../meetings/coordinator');
    const coord = new MeetingCoordinator({ voxaDir: tmpDir, meetingsDir: path.join(tmpDir, 'meetings') });
    coord.cfg.engine = 'groq';
    coord.cfg.groqKey = 'gsk_testkey_12345678901234567890';

    const id = createMeetingId(new Date('2026-12-16T12:00:00Z'));
    await coord.store.saveMeeting({
      id,
      title: 'Merge & Race Test',
      createdAt: Date.now(),
      status: 'ready',
      participants: [],
      speakers: {
        me: { id: 'me', name: 'Don', track: 'mic', customName: false, color: '#ff2e93', segmentCount: 0 },
        remote_1: { id: 'remote_1', name: 'Sarah', track: 'sys', customName: true, color: '#58c4ff', segmentCount: 1 },
        remote_2: { id: 'remote_2', name: 'Speaker 2', track: 'sys', customName: false, color: '#a78bfa', segmentCount: 1 }
      },
      segments: [
        { id: 'seg_1', speakerId: 'remote_1', track: 'sys', startSec: 1, endSec: 4, text: 'Hello.' },
        { id: 'seg_2', speakerId: 'remote_2', track: 'sys', startSec: 5, endSec: 8, text: 'World.' }
      ],
      notes: 'original notes',
      summary: null,
      qa: []
    });

    // 1. Merge speaker with existing segments (previously threw targetSpeakerId ReferenceError)
    const merged = await coord.mergeSpeakers(id, 'remote_2', 'remote_1');
    assert.equal(merged.speakers.remote_2, undefined);
    assert.equal(merged.speakers.remote_1.segmentCount, 2);
    assert.equal(merged.segments[1].speakerId, 'remote_1');

    // 2. Concurrent notes edit during Ask must NOT be clobbered by Ask's stale snapshot
    let releaseAsk;
    coord.groq.askMeeting = () => new Promise(res => { releaseAsk = () => res({ answer: 'Answer 1', model: 'test' }); });
    const askP = coord.askMeeting(id, 'Question 1');
    await new Promise(r => setTimeout(r, 10));
    await coord.updateMeetingMeta(id, { notes: 'updated notes during ask' });
    releaseAsk();
    const askRes = await askP;
    assert.equal(askRes.meeting.notes, 'updated notes during ask');
    assert.equal(askRes.meeting.qa.length, 1);

    // 3. Deleting a meeting while Ask is in flight must NOT resurrect it on disk
    let releaseAsk2;
    coord.groq.askMeeting = () => new Promise(res => { releaseAsk2 = () => res({ answer: 'Late', model: 'test' }); });
    const askP2 = coord.askMeeting(id, 'Question 2');
    await new Promise(r => setTimeout(r, 10));
    await coord.deleteMeeting(id);
    releaseAsk2();
    const askRes2 = await askP2;
    assert.equal(askRes2.meeting, null);
    assert.equal((await coord.store.listMeetings()).length, 0, 'Deleted meeting must stay deleted');
  } finally {
    Module._load = origLoad;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 8. Round 2 regression tests ---------- */

test('Round 2 regressions: mid-queue privacy switch, concurrent title+notes, coalescing rapid speech, stop ENOSPC recovery', async () => {
  // 1. Mid-queue switch from groq -> local must prevent queued upload from hitting cloud
  let cfg = { engine: 'groq', groqKey: 'gsk_testkey_12345678901234567890', lang: 'en' };
  let releaseFirst;
  const sentUrls = [];
  const client = new GroqMeetingClient({
    getConfig: () => cfg,
    maxConcurrency: 1,
    fetchImpl: async url => {
      sentUrls.push(url);
      if (sentUrls.length === 1) {
        await new Promise(r => { releaseFirst = r; });
      }
      return { status: 200, ok: true, headers: new Headers(), text: async () => JSON.stringify({ duration: 1, segments: [] }) };
    }
  });
  const p1 = client.transcribeChunk({ id: 'q1', pcm: new Int16Array(16000), durationSec: 1, rms: 0.1 });
  const p2 = client.transcribeChunk({ id: 'q2', pcm: new Int16Array(16000), durationSec: 1, rms: 0.1 });
  await new Promise(r => setTimeout(r, 15));
  cfg.engine = 'local'; // Switch to Local while q2 is waiting in queue!
  releaseFirst();
  await p1;
  await assert.rejects(() => p2, /Cloud Groq AI is disabled/);
  assert.equal(sentUrls.length, 1, 'Queued chunk must not upload to cloud after switching to Local');

  // 2. True 4 simulated minutes (240 alternating 1s replies) must retain speech AND stay under 18 RPM
  const chunker = new DualTrackChunker({ bleedSuppression: false });
  const emitted = [];
  chunker.on('chunk', c => emitted.push(c));
  const vMic = synthVoice(1.0, { f0: 115, amp: 0.35 });
  const vSys = synthVoice(1.0, { f0: 215, amp: 0.35 });
  const sil1s = new Int16Array(SAMPLE_RATE);
  for (let turn = 0; turn < 240; turn++) {
    const a = turn % 2 === 0 ? vMic : sil1s;
    const b = turn % 2 === 0 ? sil1s : vSys;
    for (let i = 0; i < SAMPLE_RATE; i += FRAME_SAMPLES) {
      chunker.pushFrame(a.subarray(i, i + FRAME_SAMPLES), b.subarray(i, i + FRAME_SAMPLES));
    }
  }
  chunker.flush();
  const totalSpeechSec = emitted.reduce((acc, c) => acc + c.speechSec, 0);
  const rpm = emitted.length / 4; // 4 simulated minutes
  assert.ok(emitted.length >= 10 && rpm <= 16.5, `Expected 10..66 chunks (<=16.5 RPM) for 4 min alternating speech, got ${emitted.length} (${rpm.toFixed(1)} RPM)`);
  assert.ok(totalSpeechSec >= 220, `Expected >=220s of 240s speech retained, got ${totalSpeechSec.toFixed(1)}s`);

  // 3. Coordinator concurrent title + notes update and ENOSPC stop recovery
  const Module = require('module');
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-r2-reg-'));
  const origLoad = Module._load;
  Module._load = function (req) {
    if (req === 'electron') {
      return {
        ipcMain: { handle() {}, on() {}, removeListener() {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        BrowserWindow: class {
          constructor() { this.webContents = { once() {}, send() {} }; }
          setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setContentProtection() {} setMenu() {}
          on() {} loadFile() {} getBounds() { return { x: 0, y: 0, width: 448, height: 82 }; } setBounds() {} setPosition() {}
          isVisible() { return false; } showInactive() {} hide() {} destroy() {} isDestroyed() { return false; }
        },
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
          getCursorScreenPoint: () => ({ x: 500, y: 500 }),
          getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
          getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
        }
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../meetings/coordinator')];
    const { MeetingCoordinator } = require('../meetings/coordinator');
    let trayState = false;
    const emittedEvents = [];
    const coord = new MeetingCoordinator({
      voxaDir: tmpDir,
      meetingsDir: path.join(tmpDir, 'meetings'),
      onTrayUpdate: a => { trayState = a; }
    });
    coord._emitRenderer = (type, payload) => emittedEvents.push({ type, ...payload });
    coord.cfg.engine = 'groq';
    coord.cfg.groqKey = 'gsk_testkey_12345678901234567890';

    const id = createMeetingId(new Date('2026-12-16T13:00:00Z'));
    await coord.store.saveMeeting({ id, title: 'Old Title', notes: 'Old Notes', createdAt: Date.now(), status: 'ready', segments: [], speakers: {}, participants: [], qa: [] });

    // Concurrent title + notes updates must preserve BOTH fields
    await Promise.all([
      coord.updateMeetingMeta(id, { title: 'New Title' }),
      coord.updateMeetingMeta(id, { notes: 'New Notes' })
    ]);
    const both = await coord.store.getMeeting(id);
    assert.equal(both.title, 'New Title');
    assert.equal(both.notes, 'New Notes');

    // Keep recording from floating window must emit call_ended_cleared to main renderer
    coord.session = {
      meeting: { id, title: 'Live', segments: [], speakers: {}, status: 'recording' },
      diarizer: new MeetingDiarizer({ meName: 'Don' }),
      chunker: new DualTrackChunker(),
      chunkQueue: [],
      activeWorkers: 0,
      drainWaiters: [],
      drainPromise: null,
      paused: false,
      accumulatedSec: 5,
      resumedAt: Date.now(),
      callEndedBanner: true,
      callEndIgnored: false,
      stopping: false
    };
    trayState = true;
    coord._handleFloatAction('keep_recording');
    assert.ok(emittedEvents.some(e => e.type === 'call_ended_cleared'));

    // ENOSPC during final save in stopMeeting must still clear session & tray so user is not wedged
    const origSave = coord.store.saveMeeting.bind(coord.store);
    coord.store.saveMeeting = async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    await assert.rejects(() => coord.stopMeeting(), /ENOSPC/);
    coord.store.saveMeeting = origSave;
    assert.equal(coord.session, null, 'Session must clear after stop save failure');
    assert.equal(trayState, false, 'Tray must reset after stop save failure');

    // Startup recovery must serialize with deleteMeeting and never resurrect a deleted meeting
    const recId = createMeetingId(new Date('2026-12-16T13:30:00Z'));
    await coord.store.saveMeeting({ id: recId, title: 'Crashed', status: 'recording', createdAt: Date.now(), segments: [], speakers: {} });
    await Promise.all([
      coord._recoverInterruptedMeetings(),
      coord.deleteMeeting(recId)
    ]);
    const remaining = (await coord.store.listMeetings()).filter(m => m.id === recId);
    assert.equal(remaining.length, 0, 'Startup recovery must not resurrect a concurrently deleted meeting');
  } finally {
    Module._load = origLoad;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 9. Hardening regression tests (short-reply bleed, 3-voice diarizer, abortAll, redaction, reserved filenames) ---------- */

test('Hardening regressions: short local reply under bleed, 3-speaker clustering, abortAll, secret redaction', async () => {
  // 1. Short 0.8s local reply followed 0.2s later by remote bleed must NOT be dropped by bleed-hangover
  const chunker = new DualTrackChunker({ bleedSuppression: true });
  const chunks = [];
  chunker.on('chunk', c => chunks.push(c));
  const localReply = synthVoice(0.8, { f0: 118, formants: [450, 1250, 2400], amp: 0.36 });
  const remoteResp = synthVoice(3.0, { f0: 215, formants: [720, 2150, 3050], amp: 0.42 });
  const sil02 = new Int16Array(Math.round(0.2 * SAMPLE_RATE));
  const totalLen = localReply.length + sil02.length + remoteResp.length;
  const micTrack = new Int16Array(totalLen);
  const sysTrack = new Int16Array(totalLen);
  micTrack.set(localReply, 0);
  const remStart = localReply.length + sil02.length;
  sysTrack.set(remoteResp, remStart);
  // 30% delayed speaker bleed (25ms = 400 samples) into mic during remote response
  for (let i = 400; i < remoteResp.length; i++) {
    micTrack[remStart + i] = Math.round(remoteResp[i - 400] * 0.30);
  }
  for (let i = 0; i + FRAME_SAMPLES <= totalLen; i += FRAME_SAMPLES) {
    chunker.pushFrame(micTrack.subarray(i, i + FRAME_SAMPLES), sysTrack.subarray(i, i + FRAME_SAMPLES));
  }
  chunker.flush();
  assert.equal(chunks.filter(c => c.track === 'mic').length, 1, 'Short 0.8s local reply must survive trailing remote bleed');
  assert.equal(chunks.filter(c => c.track === 'sys').length, 1);

  // 2. Three distinct remote voices (male1, male2, female) separate cleanly
  const diarizer = new MeetingDiarizer({ meName: 'Don' });
  const m1 = synthVoice(2.4, { f0: 110, formants: [450, 1250, 2400], amp: 0.35 });
  const m2 = synthVoice(2.4, { f0: 155, formants: [380, 1950, 2850], amp: 0.35 });
  const f1 = synthVoice(2.4, { f0: 230, formants: [780, 2250, 3200], amp: 0.35 });
  const t1 = diarizer.assignTurn({ track: 'sys', pcm: m1, startSec: 0, endSec: 2.4 });
  const t2 = diarizer.assignTurn({ track: 'sys', pcm: m2, startSec: 3.5, endSec: 5.9 });
  const t3 = diarizer.assignTurn({ track: 'sys', pcm: f1, startSec: 7.0, endSec: 9.4 });
  const t4 = diarizer.assignTurn({ track: 'sys', pcm: m1, startSec: 10.5, endSec: 12.9 });
  assert.deepEqual([t1, t2, t3, t4], ['remote_1', 'remote_2', 'remote_3', 'remote_1']);

  // 3. abortAll cancels in-flight Groq request immediately & redacts leaked Bearer/gsk_ secrets
  const { redactSecrets } = require('../meetings/groq-client');
  assert.equal(redactSecrets('Invalid Bearer gsk_secret123456789012345678'), 'Invalid Bearer [REDACTED]');
  assert.equal(redactSecrets('Key gsk_secret123456789012345678 failed'), 'Key gsk_[REDACTED] failed');

  let aborted = false;
  let cfg = { engine: 'groq', groqKey: 'gsk_testkey_12345678901234567890', lang: 'en' };
  const client = new GroqMeetingClient({
    getConfig: () => cfg,
    fetchImpl: (_, init) => new Promise((__, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    })
  });
  const reqP = client.transcribeChunk({ id: 'a1', pcm: new Int16Array(16000), durationSec: 1, rms: 0.1 });
  await new Promise(r => setTimeout(r, 15));
  cfg.engine = 'local';
  client.abortAll('Switched to local');
  await assert.rejects(() => reqP, /Cloud Groq AI is disabled|Switched to local/);
  assert.equal(aborted, true, 'abortAll must abort in-flight fetch AbortController');
});

/* ---------- 10. Final adversarial review regressions (config sync, 2-click delete, .cmd local Whisper, stable detector key, cleanup index) ---------- */

test('Final review regressions: UI config sync, 2-click delete, stopped error label, .cmd local Whisper, stable detector key, cleanup index', async () => {
  const vm = require('node:vm');

  // 1. UI VM test: config sync fires after __voxaOnConfigLoaded and on engine change; 2-click delete; AI error != Save failed
  const uiCode = await fs.promises.readFile(path.join(__dirname, '..', 'meetings', 'meetings-ui.js'), 'utf8');
  const timers = new Set();
  const intervals = new Set();
  const elements = new Map();
  const makeEl = id => {
    const classes = new Set();
    const listeners = {};
    const el = {
      id,
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
      title: '',
      style: {},
      dataset: {},
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      offsetTop: 0,
      offsetWidth: 0,
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: c => classes.has(c)
      },
      setAttribute() {},
      removeAttribute() {},
      appendChild() {},
      focus() {},
      select() {},
      click() { if (typeof el.onclick === 'function') el.onclick({ currentTarget: el, target: el, preventDefault() {}, stopPropagation() {} }); },
      scrollTo() {},
      querySelectorAll: () => [],
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type, ev = {}) {
        for (const fn of listeners[type] || []) fn({ currentTarget: el, target: el, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    };
    return el;
  };
  const getEl = sel => {
    if (!elements.has(sel)) elements.set(sel, makeEl(sel));
    return elements.get(sel);
  };

  const syncCalls = [];
  const deleteCalls = [];
  let onEventCb = null;
  const cfgState = {
    cfg: { engine: 'groq', groqKey: 'gsk_testkey_12345678901234567890', meetingDetect: 'prompt' },
    dict: []
  };
  const meetingA = {
    id: 'mtg_20261217_010000_aaaa',
    title: 'Meeting A',
    notes: 'Initial note',
    createdAt: Date.now(),
    durationSec: 12,
    status: 'ready',
    segments: [],
    speakers: { me: { id: 'me', name: 'Me', color: '#58c4ff', segmentCount: 0 } },
    participants: [],
    qa: []
  };
  let listItems = [{ id: meetingA.id, title: meetingA.title, createdAt: meetingA.createdAt, durationSec: 12, status: 'ready' }];
  const startCalls = [];

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    Promise,
    RegExp,
    Error,
    CSS: { escape: s => String(s) },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t; },
    clearTimeout: t => { clearTimeout(t); timers.delete(t); },
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); intervals.add(t); return t; },
    clearInterval: t => { clearInterval(t); intervals.delete(t); },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      readyState: 'complete',
      activeElement: null,
      contains: () => false,
      querySelector: sel => getEl(sel),
      querySelectorAll: () => [],
      createElement: () => makeEl('dyn'),
      addEventListener() {}
    },
    window: {}
  };
  sandbox.window = sandbox;
  sandbox.window.__voxaBridge = { getState: () => cfgState, save() {}, recordUsage() {} };
  sandbox.window.voxaMeetings = {
    syncConfig: async (cfg, dict) => { syncCalls.push({ engine: cfg.engine, dictLen: (dict || []).length }); return true; },
    listDevices: async () => ({ mics: [], renders: [] }),
    getState: async () => ({ active: false, paused: false, meetingId: null, elapsedSec: 0, pendingChunks: 0, captureDevices: {} }),
    list: async () => listItems.slice(),
    get: async id => (id === meetingA.id ? structuredClone(meetingA) : null),
    delete: async id => { deleteCalls.push(id); listItems = listItems.filter(x => x.id !== id); return true; },
    updateMeta: async () => { throw new Error('Meeting no longer exists'); },
    start: async opts => { startCalls.push(opts); return { meeting: null }; },
    onEvent: cb => { onEventCb = cb; }
  };

  try {
    vm.runInNewContext(uiCode, sandbox);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(syncCalls.length, 0, 'Must not sync unloaded default config before boot2 completes');

    // Boot2 finishes loading config -> triggers syncConfig
    sandbox.window.__voxaConfigLoaded = true;
    sandbox.window.__voxaOnConfigLoaded();
    assert.equal(syncCalls.length, 1, 'Must sync config to main once loaded');
    assert.equal(syncCalls[0].engine, 'groq');

    // Switching Speech engine to local must immediately sync to main
    cfgState.cfg.engine = 'local';
    sandbox.window.__voxaOnConfigChanged();
    assert.equal(syncCalls.length, 2, 'Privacy switch to local must immediately call api.syncConfig');
    assert.equal(syncCalls[1].engine, 'local');

    // Low #5: stopped event with AI error (saveError: false) must NOT show "Save failed"
    getEl('#mtgNotesSaved').textContent = 'Saved';
    await onEventCb({ type: 'stopped', meeting: meetingA, error: 'Groq rate limit', saveError: false });
    assert.equal(getEl('#mtgNotesSaved').textContent, 'Saved', 'AI summary error must not mark notes as Save failed');
    await onEventCb({ type: 'stopped', meeting: meetingA, error: 'ENOSPC', saveError: true });
    assert.equal(getEl('#mtgNotesSaved').textContent, 'Save failed', 'Actual save error must mark notes as Save failed');

    // Medium #2 & Low #10: first delete click arms Confirm? without deleting; second click deletes & cancels armed notes timer
    getEl('#mtgNotesArea').oninput({ target: { value: 'unsaved note before delete' } });
    const delBtn = { dataset: { delMtg: meetingA.id } };
    const mkClickEv = () => ({ target: { closest: sel => (sel === '[data-del-mtg]' ? delBtn : null) }, stopPropagation() {} });
    getEl('#mtgList').dispatch('click', mkClickEv());
    assert.equal(deleteCalls.length, 0, 'First click on delete must arm confirmation without deleting');
    assert.match(getEl('#mtgList').innerHTML, /Confirm\?/);
    getEl('#mtgList').dispatch('click', mkClickEv());
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(deleteCalls, [meetingA.id], 'Second click must delete the meeting');

    // Starting a new meeting right after deleting must NOT wedge on the deleted meeting's pending notes job
    getEl('#mtgStartBtn').click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(startCalls.length, 1, 'Start button must still work after deleting a meeting with pending notes');
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const t of intervals) clearInterval(t);
  }

  // 2. Medium #3: Local Whisper .cmd wrapper in a path with spaces & '&', plus shell pipe command
  if (process.platform === 'win32') {
    const tmpBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa cmd & test-'));
    try {
      const cmdPath = path.join(tmpBase, 'fakewhisper.cmd');
      await fs.promises.writeFile(
        cmdPath,
        '@echo off\r\nif not exist "%~1" exit /b 2\r\necho [00:00.000 --^> 00:01.000] Local batch works\r\n',
        'utf8'
      );
      const localClient = new GroqMeetingClient({
        getConfig: () => ({ engine: 'local', localCmd: `"${cmdPath}" {file}`, lang: 'en' })
      });
      const res = await localClient.transcribeChunk({ id: 'cmd1', pcm: new Int16Array(16000), durationSec: 1, rms: 0.1 });
      assert.equal(res.segments[0]?.text, 'Local batch works', 'Windows .cmd Local Whisper command must execute cleanly without EINVAL');

      const pipeClient = new GroqMeetingClient({
        getConfig: () => ({ engine: 'local', localCmd: `if exist {file} echo [00:00] Pipe output | findstr Pipe`, lang: 'en' })
      });
      const pipeRes = await pipeClient.transcribeChunk({ id: 'pipe1', pcm: new Int16Array(16000), durationSec: 1, rms: 0.1 });
      assert.equal(pipeRes.segments[0]?.text, 'Pipe output', 'Shell pipe Local Whisper command must still work');
    } finally {
      await fs.promises.rm(tmpBase, { recursive: true, force: true });
    }
  }

  // 3. Medium #4: Detector sessionKey stays stable across mid-call channel/title changes
  const tracker = new MeetingDetectionTracker();
  const makeDiscordSnap = title => ({
    capture: [{ pid: 201, name: 'discord' }],
    render: [{ pid: 201, name: 'discord' }],
    windows: [{ pid: 201, name: 'discord', title }]
  });
  assert.equal(tracker.update(makeDiscordSnap('#general | Team - Discord')), null);
  const detEv = tracker.update(makeDiscordSnap('#general | Team - Discord'));
  assert.ok(detEv && detEv.type === 'detected');
  const origKey = detEv.meeting.sessionKey;
  assert.equal(origKey, 'app::discord');

  // Dismiss and switch channels inside Discord -> must NOT re-prompt
  tracker.dismiss(origKey);
  assert.equal(tracker.update(makeDiscordSnap('#random | Team - Discord')), null);
  assert.equal(tracker.update(makeDiscordSnap('#random | Team - Discord')), null);

  // End the call (10 empty scans) -> ended event must carry the SAME sessionKey
  let endedEv = null;
  for (let i = 0; i < 10; i++) {
    const out = tracker.update({ capture: [], render: [], windows: [] });
    if (out) endedEv = out;
  }
  assert.ok(endedEv && endedEv.type === 'ended');
  assert.equal(endedEv.meeting.sessionKey, origKey, 'Ended sessionKey must match original detected sessionKey');

  // 4. Low #8: coordinator.cleanup() with a corrupt index.json must rebuild from disk and keep existing meetings
  const Module = require('module');
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-cleanup-idx-'));
  const origLoad = Module._load;
  Module._load = function (req) {
    if (req === 'electron') {
      return {
        ipcMain: { handle() {}, on() {}, removeListener() {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        BrowserWindow: class { destroy() {} isDestroyed() { return false; } },
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) }
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../meetings/coordinator')];
    const { MeetingCoordinator } = require('../meetings/coordinator');
    const meetingsDir = path.join(tmpDir, 'meetings');
    await fs.promises.mkdir(meetingsDir, { recursive: true });
    const existingId = 'mtg_20261216_120000_keep';
    await fs.promises.writeFile(
      path.join(meetingsDir, `${existingId}.json`),
      JSON.stringify({ id: existingId, title: 'Existing Meeting', createdAt: 1000, durationSec: 60, status: 'ready', segments: [] }),
      'utf8'
    );
    await fs.promises.writeFile(path.join(meetingsDir, 'index.json'), '{corrupt json', 'utf8');

    const coord = new MeetingCoordinator({ voxaDir: tmpDir, meetingsDir });
    const liveId = 'mtg_20261217_010000_live';
    coord.session = {
      meeting: { id: liveId, title: 'Live Meeting', createdAt: 2000, durationSec: 5, status: 'recording', segments: [] },
      chunkQueue: [],
      accumulatedSec: 5,
      resumedAt: null,
      paused: true
    };
    coord.cleanup();

    const idxAfter = JSON.parse(await fs.promises.readFile(path.join(meetingsDir, 'index.json'), 'utf8'));
    const ids = idxAfter.map(x => x.id).sort();
    assert.deepEqual(ids, [existingId, liveId], 'cleanup() must preserve existing meetings when index.json is corrupt');
    const files = await fs.promises.readdir(meetingsDir);
    assert.equal(files.some(f => f.includes('.tmp.')), false, 'cleanup() must leave no temporary index file behind');
  } finally {
    Module._load = origLoad;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 11. Live-latency, Whisper hygiene, single-language translation, and multi-speaker summary tests ---------- */

test('Live latency, repetition cleanup, overlap trim, single-language translation, and full multi-speaker summary', async () => {
  const {
    normalizeLangCode,
    detectDominantLanguage,
    hasMixedLanguageMarkers,
    cleanWhisperRepetitions
  } = require('../meetings/groq-client');

  // 1. Snappy continuous speech chunking (<= 12.5s cap) & fast 1.5s short-reply flush
  const fastChunker = new DualTrackChunker({ bleedSuppression: false });
  const fastChunks = [];
  fastChunker.on('chunk', c => fastChunks.push(c));
  const v2s = synthVoice(2.0, { f0: 130, amp: 0.35 });
  const sil17 = new Int16Array(Math.round(1.7 * SAMPLE_RATE));
  const feedPair = (m, s) => {
    for (let i = 0; i + FRAME_SAMPLES <= m.length; i += FRAME_SAMPLES) {
      fastChunker.pushFrame(m.subarray(i, i + FRAME_SAMPLES), s.subarray(i, i + FRAME_SAMPLES));
    }
  };
  feedPair(v2s, new Int16Array(v2s.length));
  feedPair(sil17, sil17);
  assert.equal(fastChunks.length, 1, 'Short 2s standalone reply must flush within 1.7s of silence');

  const cont30s = synthVoice(30.0, { f0: 195, amp: 0.35 });
  feedPair(new Int16Array(cont30s.length), cont30s);
  fastChunker.flush();
  const sysCont = fastChunks.filter(c => c.track === 'sys');
  assert.ok(sysCont.length >= 3, `Expected 30s continuous speech to split into >=3 snappy chunks, got ${sysCont.length}`);
  for (const c of sysCont) {
    assert.ok(c.durationSec <= 12.5, `Continuous chunk should emit within 12.5s for live feel, got ${c.durationSec.toFixed(2)}s`);
  }

  // 2. Whisper repetition loop cleanup
  assert.equal(
    cleanWhisperRepetitions('ChatGPT analyzed the sound of the sound of the sound of the sound of the sound.'),
    'ChatGPT analyzed the sound of the sound.'
  );
  assert.equal(cleanWhisperRepetitions('Yes yes yes yes yes okay'), 'Yes okay');
  assert.equal(cleanWhisperRepetitions('Wait, that that works fine.'), 'Wait, that that works fine.');

  // 3. Language normalization, dominant language by total words, and mixed-language detection
  assert.equal(normalizeLangCode('Portuguese'), 'pt');
  assert.equal(normalizeLangCode('pt-BR'), 'pt');
  const mixedSegs = [
    { id: 's1', text: 'Fala gente, esse vídeo aqui é um guia para o sistema de membros do canal.' },
    { id: 's2', text: 'In Stanley Kubrick A Space Odyssey, während der Sitzung konnte nicht verstehen warum.' },
    { id: 's3', text: 'Although you took very thorough precautions in the pod against my hearing you, I could see your lips move and we should trace every frame because that makes the demo clear.' }
  ];
  assert.equal(detectDominantLanguage(mixedSegs), 'en', 'Dominant language must reflect majority word count across all segments, not just first speaker');
  assert.equal(hasMixedLanguageMarkers(mixedSegs[1].text, 'en'), true, 'Must flag German words mixed inside an English sentence');
  assert.equal(hasMixedLanguageMarkers(mixedSegs[2].text, 'en'), false, 'Clean English must not trigger false mixed-language detection');

  // 4. Coordinator prompt hygiene (no prior transcript sentences), overlap prefix trim, translation, privacy fail-closed, and full summary prompt
  const Module = require('module');
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-lang-test-'));
  const origLoad = Module._load;
  Module._load = function (req) {
    if (req === 'electron') {
      return {
        ipcMain: { handle() {}, on() {}, removeListener() {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        BrowserWindow: class { destroy() {} isDestroyed() { return false; } },
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) }
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('../meetings/coordinator')];
    const { MeetingCoordinator, trimOverlapPrefix } = require('../meetings/coordinator');

    assert.equal(
      trimOverlapPrefix('refuses to let Dave the astronaut', 'the astronaut on board'),
      'on board'
    );
    assert.equal(trimOverlapPrefix('hello there friend', 'completely new sentence'), 'completely new sentence');

    const coord = new MeetingCoordinator({ voxaDir: tmpDir, meetingsDir: path.join(tmpDir, 'meetings') });
    coord.dict = [{ from: 'voxa', to: 'Voxa' }];
    const promptStr = coord._buildWhisperPrompt({
      participants: ['Alice'],
      segments: [{ text: 'Hat die Zollverwaltung zusätzlich Sogenannt' }]
    });
    assert.equal(promptStr, 'Voxa, Alice', 'Whisper prompt must contain glossary/participants only and never prior transcript sentences');

    // Mock Groq client for translation & summary prompt verification
    const capturedChatBodies = [];
    coord.cfg.engine = 'groq';
    coord.cfg.groqKey = 'gsk_testkey_12345678901234567890';
    coord.cfg.meetingOutputLang = 'en';
    coord.groq.fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      capturedChatBodies.push(body);
      const userContent = body.messages[body.messages.length - 1].content;
      if (userContent.startsWith('{')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  s1: 'Hey folks, this video is a guide to the channel membership system.',
                  s2: 'In Stanley Kubrick A Space Odyssey, during the scene he could not understand why.'
                })
              }
            }]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Membership Guide and AI Lip Reading',
                overview: 'Covers both channel memberships and AI lip reading across all speakers.',
                keyPoints: ['Membership guide [00:13]', 'AI lip reading [02:14]'],
                decisions: [],
                actionItems: []
              })
            }
          }]
        })
      };
    };

    const id = createMeetingId(new Date('2026-12-17T13:10:00Z'));
    await coord.store.saveMeeting({
      id,
      title: 'Mixed Test',
      createdAt: Date.now(),
      durationSec: 200,
      status: 'ready',
      participants: [],
      notes: '',
      speakers: {
        me: { id: 'me', name: 'Me', track: 'mic', segmentCount: 0 },
        remote_1: { id: 'remote_1', name: 'Speaker 1', track: 'sys', segmentCount: 1 },
        remote_2: { id: 'remote_2', name: 'Speaker 2', track: 'sys', segmentCount: 2 }
      },
      segments: [
        { id: 's1', speakerId: 'remote_1', track: 'sys', startSec: 13, endSec: 40, text: mixedSegs[0].text, language: 'pt', sourceLanguage: 'pt' },
        { id: 's2', speakerId: 'remote_2', track: 'sys', startSec: 134, endSec: 160, text: mixedSegs[1].text, language: 'en', sourceLanguage: 'en' },
        { id: 's3', speakerId: 'remote_2', track: 'sys', startSec: 185, endSec: 200, text: mixedSegs[2].text, language: 'en', sourceLanguage: 'en' }
      ],
      qa: []
    });

    const unified = await coord.unifyMeetingLanguage(id, 'en');
    assert.equal(unified.targetLang, 'en');
    assert.equal(unified.translatedCount, 2, 'Must translate both Portuguese turn and mixed German-English turn, skipping clean English');
    assert.equal(unified.meeting.segments[0].originalText, mixedSegs[0].text);
    assert.equal(unified.meeting.segments[0].translatedTo, 'en');
    assert.equal(unified.meeting.segments[2].originalText, undefined, 'Clean target-language turn must not be altered');

    // Summary prompt must include speaker roster across all speakers + full-coverage rule + target language
    const summarized = await coord.generateSummary(id);
    assert.ok(summarized.summary.keyPoints.length === 2);
    const sumCall = capturedChatBodies[capturedChatBodies.length - 1];
    assert.match(sumCall.messages[0].content, /ENTIRE transcript chronologically/i);
    assert.match(sumCall.messages[0].content, /NEVER stop after the first speaker/i);
    assert.match(sumCall.messages[0].content, /in English/i);
    assert.match(sumCall.messages[1].content, /Speaker 1.*Speaker 2/);

    // Local privacy fail-closed: unifyMeetingLanguage must reject without touching network
    const callsBeforeLocal = capturedChatBodies.length;
    coord.cfg.engine = 'local';
    await assert.rejects(() => coord.unifyMeetingLanguage(id, 'pt'), /Cloud Groq AI is disabled/);
    assert.equal(capturedChatBodies.length, callsBeforeLocal, 'Local engine must never call Groq for translation');
  } finally {
    Module._load = origLoad;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
