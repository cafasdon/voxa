'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { SAMPLE_RATE, extractVoiceFingerprint } = require('../meetings/audio-dsp');
const { MeetingDiarizer } = require('../meetings/diarizer');
const { VoiceprintStore } = require('../meetings/voiceprints');
const { MeetingAudioRecorder } = require('../meetings/audio-recorder');
const {
  parseSubtitleTranscript,
  parsePlainTranscript,
  parsePcmWavTo16kMono,
  importTranscriptFile
} = require('../meetings/importer');
const { MeetingStore, createMeetingId } = require('../meetings/store');

function synthVoice(durationSec, { f0 = 120, formants = [500, 1500, 2500], amp = 0.32 } = {}) {
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * t);
    let val = 0;
    for (let h = 1; h <= 16; h++) {
      const freq = f0 * h;
      if (freq >= SAMPLE_RATE / 2) break;
      let gain = 0.15 / h;
      for (const f of formants) {
        const d = (freq - f) / 140;
        gain += 0.9 * Math.exp(-0.5 * d * d);
      }
      val += Math.sin(2 * Math.PI * freq * t) * gain;
    }
    out[i] = Math.max(-32767, Math.min(32767, Math.round(val * env * amp * 4200)));
  }
  return out;
}

/* ---------- 1. Persistent Voiceprints across Meetings ---------- */

test('VoiceprintStore persists speaker centroids and MeetingDiarizer auto-recognizes returning colleagues', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-vp-'));
  try {
    const alicePcm = synthVoice(2.5, { f0: 230, formants: [780, 2250, 3200] });
    const bobPcm = synthVoice(2.5, { f0: 108, formants: [420, 1200, 2300] });
    const aliceVec = Array.from(extractVoiceFingerprint(alicePcm, SAMPLE_RATE));
    const bobVec = Array.from(extractVoiceFingerprint(bobPcm, SAMPLE_RATE));

    const store1 = new VoiceprintStore(tmpDir);
    await store1.enroll('Alice Carter', aliceVec, 3);
    await store1.enroll('Bob Singh', bobVec, 3);
    assert.equal(store1.listProfiles().length, 2);

    // Reload from disk in a fresh store & start a brand-new MeetingDiarizer
    const store2 = new VoiceprintStore(tmpDir);
    store2.load();
    assert.equal(store2.listProfiles().length, 2);

    const diarizer = new MeetingDiarizer({
      meName: 'Don',
      voiceprintStore: store2,
      participants: ['Alice Carter', 'Bob Singh']
    });
    const sp1 = diarizer.assignTurn({ track: 'sys', pcm: alicePcm, startSec: 0, endSec: 2.5 });
    const sp2 = diarizer.assignTurn({ track: 'sys', pcm: bobPcm, startSec: 4.0, endSec: 6.5 });
    const speakers = diarizer.getSpeakers();
    assert.equal(speakers[sp1].name, 'Alice Carter');
    assert.equal(speakers[sp2].name, 'Bob Singh');
    assert.ok(Array.isArray(speakers[sp1].centroid), 'Diarizer must expose speaker centroid for enrollment');

    // Delete profile persists
    const vpId = store2.listProfiles().find(p => p.name === 'Bob Singh').id;
    await store2.deleteProfile(vpId);
    const store3 = new VoiceprintStore(tmpDir);
    store3.load();
    assert.equal(store3.listProfiles().length, 1);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 2. Transcript & WAV Importer ---------- */

test('Importer parses Teams WebVTT, SRT, plain transcripts, and 48 kHz stereo PCM WAV downsampling', async () => {
  const vtt = [
    'WEBVTT',
    '',
    '00:00:01.000 --> 00:00:04.000',
    '<v Sarah Lee>Welcome everyone to the Q4 sync.</v>',
    '',
    '00:00:04.500 --> 00:00:08.000',
    '<v Sarah Lee>Let us review the budget first.</v>',
    '',
    '00:00:10.000 --> 00:00:14.000',
    '<v Don>Sounds good, I have the spreadsheet ready.</v>'
  ].join('\n');
  const vttTurns = parseSubtitleTranscript(vtt);
  assert.equal(vttTurns.length, 2, 'Consecutive same-speaker cues within 1.5s should coalesce');
  assert.equal(vttTurns[0].speaker, 'Sarah Lee');
  assert.match(vttTurns[0].text, /Welcome everyone.*budget first/);
  assert.equal(vttTurns[1].speaker, 'Don');

  const srt = [
    '1',
    '00:00:02,000 --> 00:00:05,500',
    'Owen: Ship the installer on Friday.',
    ''
  ].join('\n');
  const srtTurns = parseSubtitleTranscript(srt);
  assert.equal(srtTurns.length, 1);
  assert.equal(srtTurns[0].speaker, 'Owen');
  assert.equal(srtTurns[0].text, 'Ship the installer on Friday.');

  const plain = '[00:15] **Claire**: We approved the launch.\n[01:02] **Liam**: Great, updating the docs now.';
  const plainTurns = parsePlainTranscript(plain);
  assert.equal(plainTurns.length, 2);
  assert.equal(plainTurns[0].startSec, 15);
  assert.equal(plainTurns[1].speaker, 'Liam');

  // Synthesize a 48 kHz stereo 16-bit PCM WAV (0.5s = 24000 stereo frames) and downsample to 16 kHz mono (8000 samples)
  const sr = 48000, frames = 24000, dataBytes = frames * 4;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sr, 24);
  wav.writeUInt32LE(sr * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 10000);
    wav.writeInt16LE(s, 44 + i * 4);
    wav.writeInt16LE(s, 44 + i * 4 + 2);
  }
  const pcm16k = parsePcmWavTo16kMono(wav);
  assert.ok(pcm16k instanceof Int16Array);
  assert.equal(pcm16k.length, 8000);

  // importTranscriptFile end-to-end
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-imp-'));
  try {
    const fp = path.join(tmpDir, 'Q4_Planning.vtt');
    await fs.promises.writeFile(fp, vtt, 'utf8');
    const parsed = await importTranscriptFile(fp, { meName: 'Don' });
    assert.equal(parsed.title, 'Q4 Planning');
    assert.equal(parsed.segments.length, 2);
    assert.equal(parsed.segments[1].speakerId, 'me');
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 3. Optional Local Audio Recorder & Cleanup on Delete ---------- */

test('MeetingAudioRecorder writes valid 16 kHz mono WAV across misaligned packets and deleteMeeting cleans it up', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-wavrec-'));
  try {
    const store = new MeetingStore(tmpDir);
    const id = createMeetingId(new Date('2026-12-17T14:00:00Z'));
    const wavPath = path.join(tmpDir, `${id}.wav`);
    const rec = new MeetingAudioRecorder(wavPath);
    rec.open();

    // 100 stereo sample pairs = 400 bytes, split across odd byte boundaries (137 + 263)
    const stereo = Buffer.alloc(400);
    for (let i = 0; i < 100; i++) {
      stereo.writeInt16LE(5000, i * 4);
      stereo.writeInt16LE(3000, i * 4 + 2);
    }
    rec.appendStreamBytes(stereo.subarray(0, 137));
    rec.appendStreamBytes(stereo.subarray(137));
    const closedPath = rec.close();
    assert.equal(closedPath, wavPath);

    const disk = await fs.promises.readFile(wavPath);
    assert.equal(disk.toString('ascii', 0, 4), 'RIFF');
    assert.equal(disk.toString('ascii', 8, 12), 'WAVE');
    assert.equal(disk.readUInt32LE(40), 200, '100 mono Int16 samples = 200 bytes');
    assert.equal(disk.readInt16LE(44), 8000, 'Mono mix sums L+R cleanly without clipping');

    await store.saveMeeting({ id, title: 'With Audio', audioFile: `${id}.wav`, createdAt: Date.now(), segments: [], speakers: {} });
    await store.deleteMeeting(id);
    assert.equal(fs.existsSync(wavPath), false, 'Deleting a meeting must also delete its local WAV recording');
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 4. Local Read-Only MCP Server (Real Stdio JSON-RPC 2.0) ---------- */

test('Local MCP server answers initialize, tools/list, and all 6 read-only tools over stdio while blocking path traversal', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-mcp-'));
  try {
    const store = new MeetingStore(path.join(tmpDir, 'meetings'));
    const id = 'mtg_20261217_141000_mcp1';
    await store.saveMeeting({
      id,
      title: 'Infrastructure Roadmap',
      createdAt: Date.now(),
      durationSec: 180,
      status: 'ready',
      notes: 'Remember to upgrade Proxmox kernel.',
      speakers: { me: { id: 'me', name: 'Don', segmentCount: 1 } },
      segments: [{ id: 's1', speakerId: 'me', startSec: 12, endSec: 20, text: 'We decided to deploy WireGuard on Friday.' }],
      summary: {
        overview: 'Discussed infrastructure upgrades.',
        keyPoints: ['WireGuard deployment [00:12]'],
        decisions: ['Deploy WireGuard on Friday'],
        actionItems: [{ owner: 'Don', task: 'Prepare WireGuard config', due: 'Friday', done: false }]
      }
    });
    await fs.promises.writeFile(
      path.join(tmpDir, 'scratchpad.json'),
      JSON.stringify([{ id: 'note_1', title: 'Quick idea', text: 'Add voice scratchpad search', createdAt: Date.now() }]),
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(tmpDir, 'upcoming-cache.json'),
      JSON.stringify({ updatedAt: new Date().toISOString(), events: [{ title: 'Weekly Ops', app: 'Microsoft Teams' }] }),
      'utf8'
    );

    const serverScript = path.join(__dirname, '..', 'meetings', 'mcp-server.js');
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'voxa_list_meetings', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'voxa_search_meetings', arguments: { query: 'WireGuard' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'voxa_list_action_items', arguments: { onlyOpen: true } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'voxa_list_scratchpad', arguments: {} } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'voxa_list_upcoming_meetings', arguments: {} } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'voxa_get_meeting', arguments: { id: '../voxa-data' } } }
    ];

    const stdout = await new Promise((resolve, reject) => {
      const child = cp.spawn(process.execPath, [serverScript], {
        env: { ...process.env, VOXA_DIR: tmpDir },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      child.stdout.on('data', c => { out += c.toString('utf8'); });
      child.stderr.on('data', c => { err += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`MCP exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.end(requests.map(r => JSON.stringify(r)).join('\n') + '\n');
    });

    const replies = stdout.trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.equal(replies.length, 8);
    assert.equal(replies[0].result.serverInfo.name, 'voxa-local');
    assert.equal(replies[1].result.tools.length, 6);
    assert.equal(JSON.parse(replies[2].result.content[0].text).meetings[0].id, id);
    assert.equal(JSON.parse(replies[3].result.content[0].text).matches[0].meetingId, id);
    assert.equal(JSON.parse(replies[4].result.content[0].text).actionItems[0].task, 'Prepare WireGuard config');
    assert.equal(JSON.parse(replies[5].result.content[0].text).notes[0].title, 'Quick idea');
    assert.equal(JSON.parse(replies[6].result.content[0].text).events[0].title, 'Weekly Ops');
    assert.equal(replies[7].result.isError, true, 'Path traversal ID must be rejected');
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

/* ---------- 5. Coordinator Integration: Templates, Email Draft, Catch-Up, Ask All, Global Actions, Pre-Brief, Scratchpad, Privacy ---------- */

test('Coordinator supports summary templates, follow-up drafts, live catch-up, Ask All, global action items, pre-briefs, scratchpad, and local fail-closed', async () => {
  const Module = require('module');
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voxa-wispr-coord-'));
  const origLoad = Module._load;
  Module._load = function (req) {
    if (req === 'electron') {
      return {
        ipcMain: { handle() {}, on() {}, removeListener() {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
        BrowserWindow: class { destroy() {} isDestroyed() { return false; } },
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) }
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

    const chatCalls = [];
    coord.groq.fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      chatCalls.push(body);
      const sys = body.messages[0].content;
      let content = 'Mock reply';
      if (sys.includes('Return ONLY valid JSON')) {
        content = JSON.stringify({
          title: 'Sales Discovery Call',
          overview: 'Discussed customer pain points and timeline.',
          keyPoints: ['Need Q1 deployment [00:10]'],
          decisions: ['Send proposal by Monday'],
          actionItems: [{ owner: 'Don', task: 'Send Q1 proposal', due: 'Monday' }]
        });
      } else if (sys.includes('follow-up emails')) {
        content = 'Subject: Follow-up — Sales Discovery Call\n\nHi Owen,\n\nThanks for meeting today.';
      } else if (sys.includes('catch-up')) {
        content = '- Discussed Q1 timeline [00:10]';
      } else if (sys.includes('cross-meeting')) {
        content = 'You agreed to send the Q1 proposal by Monday [Sales Discovery Call | 00:10].';
      } else if (sys.includes('pre-meeting briefs')) {
        content = '- Follow up on Q1 proposal sent Monday.';
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ choices: [{ message: { content } }] })
      };
    };

    // Import VTT transcript -> creates real saved meeting
    const vttPath = path.join(tmpDir, 'Sales_Discovery.vtt');
    await fs.promises.writeFile(vttPath, 'WEBVTT\n\n00:00:10.000 --> 00:00:25.000\n<v Owen>We need Q1 deployment and a proposal by Monday.</v>\n', 'utf8');
    const imported = await coord.importMeetingFile(vttPath);
    assert.equal(imported.segments.length, 1);
    assert.ok(imported.participants.includes('Owen'));

    // Summary with 'sales' template
    const sumMtg = await coord.generateSummary(imported.id, { template: 'sales' });
    assert.equal(sumMtg.summary.template, 'sales');
    assert.match(chatCalls[0].messages[0].content, /Sales \/ Discovery/i);

    // Global action items across meetings
    const acts = await coord.store.listAllActionItems({ onlyOpen: true });
    assert.equal(acts.length, 1);
    assert.equal(acts[0].task, 'Send Q1 proposal');

    // Follow-up email draft, Live Catch-Up, Cross-Meeting Ask All, Pre-Meeting Brief
    const em = await coord.draftFollowUpEmail(imported.id);
    assert.match(em.email, /^Subject:/);

    const cu = await coord.catchUpMeeting(imported.id, 300);
    assert.match(cu.recap, /Q1 timeline/);

    const askAll = await coord.askAllMeetings('When is the proposal due?');
    assert.match(askAll.answer, /Monday/);
    assert.equal(askAll.sources.length, 1);

    const brief = await coord.getPreMeetingBrief({ title: 'Owen Follow-up', participants: ['Owen'] });
    assert.equal(brief.related.length, 1);
    assert.equal(brief.openActionItems.length, 1);
    assert.match(brief.brief, /Q1 proposal/);

    // Scratchpad CRUD
    const note = await coord.addScratchpadNote({ text: 'Check MCP server docs tomorrow' });
    assert.equal((await coord.listScratchpad('MCP')).length, 1);
    await coord.deleteScratchpadNote(note.id);
    assert.equal((await coord.listScratchpad()).length, 0);

    // MCP config deploys voxa-mcp.js cleanly
    const mcpCfg = coord.getMcpConfig();
    assert.equal(fs.existsSync(mcpCfg.scriptPath), true);
    assert.match(mcpCfg.configJson, /voxa-mcp\.js/);

    // Local privacy fail-closed: cloud AI calls MUST reject with 0 network calls, while pre-brief still returns local offline context!
    const callsBefore = chatCalls.length;
    coord.cfg.engine = 'local';
    await assert.rejects(() => coord.askAllMeetings('test'), /Cloud Groq AI is disabled/);
    await assert.rejects(() => coord.catchUpMeeting(imported.id), /Cloud Groq AI is disabled/);
    await assert.rejects(() => coord.draftFollowUpEmail(imported.id), /Cloud Groq AI is disabled/);
    const offlineBrief = await coord.getPreMeetingBrief({ title: 'Owen Follow-up', participants: ['Owen'] });
    assert.equal(offlineBrief.related.length, 1, 'Pre-meeting brief must still provide local past meetings offline');
    assert.equal(offlineBrief.openActionItems.length, 1);
    assert.equal(offlineBrief.brief, '');
    assert.equal(chatCalls.length, callsBefore, 'Local mode must make zero cloud API calls');
  } finally {
    Module._load = origLoad;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
