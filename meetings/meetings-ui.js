'use strict';

(() => {
  const api = window.voxaMeetings;
  if (!api) return;

  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const state = {
    list: [],
    query: '',
    selectedId: null,
    meeting: null,
    active: { active: false, paused: false, meetingId: null, elapsedSec: 0, pendingChunks: 0, captureDevices: {} },
    pendingPrompt: null,
    callEndedHint: null,
    leftTab: 'notes', // 'notes' | 'summary' | 'ask'
    speakerFilter: 'all',
    transcriptQuery: '',
    autoScroll: true,
    renamingSpeakerId: null,
    asking: false,
    identifying: false,
    summarizing: false,
    renderDevices: []
  };

  let notesSaveTimer = null;
  let pendingNotesSave = null;
  let titleSaveTimer = null;
  let pendingTitleSave = null;
  let openSeq = 0;
  let elapsedTick = null;
  let lastElapsedAt = 0;

  async function flushPendingEdits() {
    let hadError = false;
    const jobs = [];
    if (titleSaveTimer && pendingTitleSave) {
      clearTimeout(titleSaveTimer);
      titleSaveTimer = null;
      const { id, title } = pendingTitleSave;
      pendingTitleSave = null;
      if (title) {
        jobs.push(api.updateMeta(id, { title }).catch(err => {
          hadError = true;
          setStatus('Could not save title: ' + (err?.message || err));
        }));
      }
    }
    if (notesSaveTimer && pendingNotesSave) {
      clearTimeout(notesSaveTimer);
      notesSaveTimer = null;
      const { id, notes } = pendingNotesSave;
      pendingNotesSave = null;
      jobs.push(api.updateMeta(id, { notes }).then(
        () => { if (state.selectedId === id) $('#mtgNotesSaved').textContent = 'Saved'; },
        err => {
          hadError = true;
          if (state.selectedId === id) $('#mtgNotesSaved').textContent = 'Save failed';
          setStatus('Could not save notes: ' + (err?.message || err));
        }
      ));
    }
    if (jobs.length) await Promise.all(jobs);
    return { hadError };
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function fmtDateShort(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
      ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function fmtDurShort(sec) {
    const s = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${r}s`;
  }

  function parseTimestampSec(str) {
    const parts = String(str).split(':').map(Number);
    if (parts.some(Number.isNaN)) return -1;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return -1;
  }

  function linkifyTimestamps(text) {
    return esc(text).replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (_, ts) => {
      const sec = parseTimestampSec(ts);
      return `<button type="button" class="mtg-ts-link" data-jump-sec="${sec}">[${ts}]</button>`;
    });
  }

  function setStatus(msg) {
    const el = $('#mtgStatusMsg');
    if (el) el.textContent = msg || '';
  }

  function setWideMain(isMeetings) {
    const m = document.querySelector('main');
    if (m) m.classList.toggle('wide-main', Boolean(isMeetings));
  }

  /* ---------- Render Helpers ---------- */

  function renderTopControls() {
    const navDot = $('#mtgNavDot');
    if (navDot) navDot.classList.toggle('on', Boolean(state.active.active));

    const startBtn = $('#mtgStartBtn');
    const pauseBtn = $('#mtgPauseBtn');
    const stopBtn = $('#mtgStopBtn');
    const liveBar = $('#mtgLiveBar');

    if (state.active.active) {
      startBtn.style.display = 'none';
      pauseBtn.style.display = 'inline-flex';
      stopBtn.style.display = 'inline-flex';
      pauseBtn.textContent = state.active.paused ? '▶ Resume' : '⏸ Pause';
      liveBar.classList.add('on');
      liveBar.classList.toggle('paused', Boolean(state.active.paused));
      $('#mtgLiveTimer').textContent = fmtTime(state.active.elapsedSec);
      const q = state.active.pendingChunks || 0;
      const devs = state.active.captureDevices || {};
      const devSummary = [devs.mic && `Mic: ${devs.mic}`, devs.sys && `System: ${devs.sys}`].filter(Boolean).join(' · ');
      const qBadge = $('#mtgQueueBadge');
      qBadge.textContent = state.active.paused
        ? 'Paused'
        : q > 0 ? `Transcribing ${q} chunk${q === 1 ? '' : 's'}…` : 'Listening (Mic + System)';
      qBadge.title = devSummary;
    } else {
      startBtn.style.display = 'inline-flex';
      pauseBtn.style.display = 'none';
      stopBtn.style.display = 'none';
      liveBar.classList.remove('on', 'paused');
    }

    const detectBar = $('#mtgDetectBanner');
    const recBtn = $('#mtgDetectRec');
    const disBtn = $('#mtgDetectDis');
    if (state.callEndedHint && state.active.active) {
      detectBar.classList.add('on');
      $('#mtgDetectTxt').innerHTML = `<b>${esc(state.callEndedHint.app || 'Call')}</b> appears to have ended. Stop recording &amp; summarize?`;
      recBtn.textContent = '■ Stop & Summarize';
      disBtn.textContent = 'Keep going';
    } else if (state.pendingPrompt && !state.active.active) {
      detectBar.classList.add('on');
      $('#mtgDetectTxt').innerHTML = `<b>${esc(state.pendingPrompt.app)}</b> call detected (${esc(state.pendingPrompt.title)}). Record &amp; take notes?`;
      recBtn.textContent = '● Record';
      disBtn.textContent = 'Dismiss';
    } else {
      detectBar.classList.remove('on');
    }
  }

  function renderList() {
    const box = $('#mtgList');
    if (!box) return;
    if (!state.list.length) {
      box.innerHTML = `<div class="empty" style="padding:18px;font-size:13px">${state.query ? 'No matching meetings.' : 'No meetings yet.'}</div>`;
      return;
    }
    box.innerHTML = state.list.map(item => {
      const isSel = item.id === state.selectedId;
      const isRec = state.active.active && state.active.meetingId === item.id;
      const statusBadge = isRec
        ? '<span class="mtg-badge rec">● Live</span>'
        : item.status === 'summarizing'
          ? '<span class="mtg-badge sum">Summarizing…</span>'
          : '';
      const appBadge = item.app ? `<span class="mtg-badge">${esc(item.app)}</span>` : '';
      return `
        <div class="mtg-item ${isSel ? 'active' : ''}" data-open-mtg="${esc(item.id)}" role="button" tabindex="0">
          <div class="mtg-item-title">${esc(item.title)}</div>
          <div class="mtg-item-meta">
            <span>${esc(fmtDateShort(item.createdAt))}</span>
            <span>· ${esc(fmtDurShort(item.durationSec))}</span>
            ${appBadge}${statusBadge}
          </div>
          ${!isRec ? `<button type="button" class="mtg-item-del" data-del-mtg="${esc(item.id)}" title="Delete meeting">✕</button>` : ''}
        </div>`;
    }).join('');
  }

  function renderDetailShell() {
    const hero = $('#mtgEmptyHero');
    const detail = $('#mtgDetail');
    const m = state.meeting;
    if (!m) {
      hero.style.display = 'grid';
      detail.style.display = 'none';
      return;
    }
    hero.style.display = 'none';
    detail.style.display = 'flex';

    const titleInp = $('#mtgTitleInp');
    const switchedMeeting = titleInp.dataset.mid !== m.id;
    if (switchedMeeting || document.activeElement !== titleInp) {
      titleInp.value = m.title || 'Untitled Meeting';
      titleInp.dataset.mid = m.id;
    }

    const words = (m.segments || []).reduce((acc, s) => acc + ((s.text.trim().match(/\S+/g) || []).length), 0);
    const metaParts = [
      fmtDateShort(m.createdAt),
      fmtDurShort(m.durationSec),
      `${words.toLocaleString()} words`,
      `${Object.keys(m.speakers || {}).length} speaker${Object.keys(m.speakers || {}).length === 1 ? '' : 's'}`
    ];
    if (m.app) metaParts.unshift(m.app);
    $('#mtgMetaLine').textContent = metaParts.join(' · ');

    // Participants chips
    const parts = m.participants || [];
    $('#mtgPartList').innerHTML = parts.map(p =>
      `<span class="mtg-part-chip">${esc(p)}<button type="button" data-rm-part="${esc(p)}" title="Remove">✕</button></span>`
    ).join('');

    // Notes textarea: always update when switching to a different meeting even if previously focused
    const notesEl = $('#mtgNotesArea');
    if (notesEl.dataset.mid !== m.id || document.activeElement !== notesEl) {
      notesEl.value = m.notes || '';
      notesEl.dataset.mid = m.id;
      $('#mtgNotesSaved').textContent = 'Saved';
    }

    renderLeftPane();
    renderSpeakerBar();
    renderTranscript();
  }

  function renderLeftPane() {
    document.querySelectorAll('.mtg-subtab').forEach(btn => {
      btn.classList.toggle('on', btn.dataset.mtab === state.leftTab);
    });
    $('#mtgTabNotes').style.display = state.leftTab === 'notes' ? 'flex' : 'none';
    $('#mtgTabSummary').style.display = state.leftTab === 'summary' ? 'flex' : 'none';
    $('#mtgTabAsk').style.display = state.leftTab === 'ask' ? 'flex' : 'none';

    const m = state.meeting;
    if (!m) return;

    // Summary pane
    const sumBox = $('#mtgSummaryBody');
    const sumBtn = $('#mtgGenSumBtn');
    const busySum = state.summarizing || m.status === 'summarizing';
    if (sumBtn) {
      sumBtn.disabled = busySum;
      sumBtn.textContent = busySum ? 'Summarizing…' : (m.summary ? 'Regenerate' : 'Generate Summary');
    }
    if (busySum) {
      sumBox.innerHTML = '<div class="empty">Generating structured summary with Groq openai/gpt-oss-120b…</div>';
    } else if (!m.summary) {
      sumBox.innerHTML = '<div class="empty">No summary yet. Stop recording to auto-summarize, or click <b>Generate Summary</b> anytime.</div>';
    } else {
      const s = m.summary;
      let html = '';
      if (s.overview) {
        html += `<div class="mtg-sum-sec"><h3>Overview</h3><p>${linkifyTimestamps(s.overview)}</p></div>`;
      }
      if (s.keyPoints?.length) {
        html += `<div class="mtg-sum-sec"><h3>Key Points</h3><ul>${s.keyPoints.map(k => `<li>${linkifyTimestamps(k)}</li>`).join('')}</ul></div>`;
      }
      if (s.decisions?.length) {
        html += `<div class="mtg-sum-sec"><h3>Decisions</h3><ul>${s.decisions.map(d => `<li>${linkifyTimestamps(d)}</li>`).join('')}</ul></div>`;
      }
      if (s.actionItems?.length) {
        html += `<div class="mtg-sum-sec"><h3>Action Items</h3>${s.actionItems.map((a, idx) => `
          <label class="mtg-action-item ${a.done ? 'done' : ''}">
            <input type="checkbox" data-act-idx="${idx}" ${a.done ? 'checked' : ''}>
            <span class="mtg-action-txt">
              ${a.owner && a.owner !== 'Unassigned' ? `<span class="mtg-owner">${esc(a.owner)}</span>` : ''}
              ${linkifyTimestamps(a.task)}
              ${a.due ? `<span class="mtg-due">(${esc(a.due)})</span>` : ''}
            </span>
          </label>`).join('')}</div>`;
      }
      if (s.model) {
        html += `<div class="mute small" style="font-size:12px">Generated with ${esc(s.model)}</div>`;
      }
      sumBox.innerHTML = html || '<div class="empty">Summary was empty.</div>';
    }

    // Ask pane
    const qaList = $('#mtgQaList');
    const qa = m.qa || [];
    if (!qa.length) {
      qaList.innerHTML = '<div class="mute small">Ask anything about this meeting. Answers are grounded in the transcript and notes with clickable timestamp citations.</div>';
    } else {
      qaList.innerHTML = qa.map(item => `
        <div class="mtg-qa-turn">
          <div class="mtg-qa-q">${esc(item.q)}</div>
          <div class="mtg-qa-a">${linkifyTimestamps(item.a)}</div>
        </div>`).join('');
      qaList.scrollTop = qaList.scrollHeight;
    }
    const askBtn = $('#mtgAskBtn');
    if (askBtn) {
      askBtn.disabled = state.asking;
      askBtn.textContent = state.asking ? 'Thinking…' : 'Ask';
    }
  }

  function renderSpeakerBar() {
    const m = state.meeting;
    const bar = $('#mtgSpeakerBar');
    if (!m || !bar) return;
    const speakers = Object.values(m.speakers || {});
    let html = `<button type="button" class="mtg-sp-pill ${state.speakerFilter === 'all' ? 'on' : ''}" data-sp-filter="all">All</button>`;
    for (const sp of speakers) {
      const on = state.speakerFilter === sp.id ? 'on' : '';
      html += `
        <span class="mtg-sp-pill ${on}" data-sp-filter="${esc(sp.id)}">
          <span class="mtg-sp-dot" style="background:${esc(sp.color || '#58c4ff')}"></span>
          <span>${esc(sp.name)}</span>
          <button type="button" class="mtg-sp-edit" data-sp-rename="${esc(sp.id)}" title="Rename or merge speaker">✎</button>
        </span>`;
    }
    bar.innerHTML = html;

    // Rename bar
    const rBar = $('#mtgRenameBar');
    const rSp = state.renamingSpeakerId ? m.speakers?.[state.renamingSpeakerId] : null;
    if (rSp) {
      rBar.classList.add('on');
      const rInp = $('#mtgRenameInp');
      if (rInp.dataset.spid !== rSp.id) {
        rInp.dataset.spid = rSp.id;
        rInp.value = rSp.name;
      }
      const mergeSel = $('#mtgMergeSel');
      const others = speakers.filter(s => s.id !== rSp.id);
      if (rSp.id !== 'me' && others.length) {
        mergeSel.style.display = 'inline-block';
        $('#mtgMergeBtn').style.display = 'inline-flex';
        mergeSel.innerHTML = `<option value="">Merge into…</option>` +
          others.map(o => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('');
      } else {
        mergeSel.style.display = 'none';
        $('#mtgMergeBtn').style.display = 'none';
      }
    } else {
      rBar.classList.remove('on');
    }
  }

  function renderTranscript(forceScroll = false) {
    const m = state.meeting;
    const feed = $('#mtgTranscriptFeed');
    if (!m || !feed) return;

    const speakers = m.speakers || {};
    const speakerList = Object.values(speakers);
    const q = state.transcriptQuery.trim().toLowerCase();
    const segs = (m.segments || []).filter(seg => {
      if (state.speakerFilter !== 'all' && seg.speakerId !== state.speakerFilter) return false;
      if (q) {
        const spName = (speakers[seg.speakerId]?.name || '').toLowerCase();
        if (!seg.text.toLowerCase().includes(q) && !spName.includes(q)) return false;
      }
      return true;
    });

    const countEl = $('#mtgSegCount');
    if (countEl) countEl.textContent = `${segs.length} turn${segs.length === 1 ? '' : 's'}`;

    if (!segs.length) {
      const liveHint = state.active.active && state.active.meetingId === m.id
        ? 'Listening… speak into your mic or play meeting audio to see live timestamped lines here.'
        : (q || state.speakerFilter !== 'all' ? 'No lines match this filter.' : 'No transcript lines recorded.');
      feed.innerHTML = `<div class="empty">${liveHint}</div>`;
      return;
    }

    const optsHtml = speakerList.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    feed.innerHTML = segs.map(seg => {
      const sp = speakers[seg.speakerId] || { name: seg.speakerId, color: '#58c4ff' };
      const reassignSel = speakerList.length > 1
        ? `<select class="mtg-seg-reassign" data-reassign-seg="${esc(seg.id)}" title="Reassign speaker">${optsHtml.replace(`value="${esc(seg.speakerId)}"`, `value="${esc(seg.speakerId)}" selected`)}</select>`
        : '';
      return `
        <div class="mtg-seg" data-seg-id="${esc(seg.id)}" data-seg-sec="${seg.startSec}">
          <div class="mtg-seg-head">
            <button type="button" class="mtg-seg-sp" data-sp-rename="${esc(seg.speakerId)}" style="color:${esc(sp.color || '#58c4ff')}" title="Click to rename speaker">${esc(sp.name)}</button>
            <span class="mtg-seg-time">${fmtTime(seg.startSec)}</span>
            ${reassignSel}
          </div>
          <p class="mtg-seg-txt">${esc(seg.text)}</p>
        </div>`;
    }).join('') + '<button type="button" class="mtg-jump-live" id="mtgJumpLive">↓ Jump to live</button>';

    if (forceScroll || (state.autoScroll && state.active.active && state.active.meetingId === m.id)) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function jumpToTimestamp(targetSec) {
    const feed = $('#mtgTranscriptFeed');
    if (!feed || targetSec < 0) return;
    // Clear filters if needed so timestamp is visible
    if (state.speakerFilter !== 'all' || state.transcriptQuery) {
      state.speakerFilter = 'all';
      state.transcriptQuery = '';
      $('#mtgTrFilter').value = '';
      renderSpeakerBar();
      renderTranscript();
    }
    const nodes = [...feed.querySelectorAll('.mtg-seg')];
    if (!nodes.length) return;
    let best = nodes[0];
    let bestDiff = Infinity;
    for (const el of nodes) {
      const s = parseFloat(el.dataset.segSec || '0');
      const diff = Math.abs(s - targetSec);
      if (diff < bestDiff) { bestDiff = diff; best = el; }
    }
    best.scrollIntoView({ behavior: 'smooth', block: 'center' });
    best.classList.add('flash');
    setTimeout(() => best.classList.remove('flash'), 1800);
  }

  /* ---------- Data Actions ---------- */

  async function refreshList() {
    state.list = await api.list(state.query).catch(() => []);
    renderList();
  }

  async function openMeeting(id) {
    // Advance openSeq & selectedId BEFORE flushing so rapid navigation D never loses to slower flush of C
    const seq = ++openSeq;
    state.selectedId = id || null;
    await flushPendingEdits();
    if (seq !== openSeq) return;
    if (!id) {
      state.meeting = null;
      renderList();
      renderDetailShell();
      return;
    }
    try {
      const m = await api.get(id);
      if (seq !== openSeq || state.selectedId !== id) return;
      state.meeting = m;
      state.speakerFilter = 'all';
      state.transcriptQuery = '';
      state.renamingSpeakerId = null;
      state.autoScroll = true;
      const filt = $('#mtgTrFilter');
      if (filt) filt.value = '';
      renderList();
      renderDetailShell();
    } catch (err) {
      if (seq === openSeq) setStatus('Could not load meeting: ' + err.message);
    }
  }

  async function startNewMeeting(opts = {}) {
    try {
      const { hadError } = await flushPendingEdits();
      if (hadError) {
        // Keep unsaved notes warning visible and do not wipe unsaved edits silently
        return;
      }
      setStatus('Starting dual-channel audio capture…');
      syncConfigToMain();
      const res = await api.start(opts);
      if (res?.meeting) {
        state.active = await api.getState();
        state.pendingPrompt = null;
        state.leftTab = 'notes';
        await refreshList();
        await openMeeting(res.meeting.id);
        renderTopControls();
        setStatus('');
      }
    } catch (err) {
      setStatus('Could not start meeting: ' + err.message);
    }
  }

  function syncConfigToMain() {
    const b = window.__voxaBridge;
    if (!b) return;
    const data = b.getState();
    api.syncConfig(data.cfg, data.dict).catch(() => {});
  }

  /* ---------- Settings Wiring ---------- */

  async function loadAudioDevicesForSettings() {
    const sel = $('#mtgRenderSel');
    if (!sel) return;
    const devs = await api.listDevices().catch(() => ({ renders: [] }));
    state.renderDevices = devs.renders || [];
    const cfg = window.__voxaBridge?.getState()?.cfg || {};
    const cur = cfg.meetingRenderDevice || '';
    let html = '<option value="">System default (Auto Multimedia + Comm)</option>';
    for (const d of state.renderDevices) {
      const tag = d.isDefault ? ' (Default)' : '';
      html += `<option value="${esc(d.id)}">${esc(d.name + tag)}</option>`;
    }
    if (cur && !state.renderDevices.some(d => d.id === cur)) {
      html += `<option value="${esc(cur)}">Saved device (disconnected)</option>`;
    }
    sel.innerHTML = html;
    sel.value = cur;
  }

  function bindMeetingSettings() {
    const b = window.__voxaBridge;
    if (!b) return;
    const cfg = b.getState().cfg;

    const defaults = {
      meetingDetect: 'prompt',
      meetingMeName: 'Me',
      meetingFloat: true,
      meetingHideFromShare: true,
      meetingBleedSuppress: true,
      meetingAutoSummarize: true,
      meetingRenderDevice: ''
    };
    for (const [k, v] of Object.entries(defaults)) {
      if (cfg[k] === undefined) cfg[k] = v;
    }

    const bindVal = (sel, key) => {
      const el = $(sel);
      if (!el) return;
      el.value = cfg[key] ?? '';
      el.onchange = () => {
        cfg[key] = el.value.trim();
        b.save();
        syncConfigToMain();
      };
    };
    const bindChk = (sel, key) => {
      const el = $(sel);
      if (!el) return;
      el.checked = cfg[key] !== false;
      el.onchange = () => {
        cfg[key] = el.checked;
        b.save();
        syncConfigToMain();
      };
    };

    bindVal('#mtgDetect', 'meetingDetect');
    bindVal('#mtgMeName', 'meetingMeName');
    bindVal('#mtgRenderSel', 'meetingRenderDevice');
    bindChk('#mtgFloat', 'meetingFloat');
    bindChk('#mtgHideShare', 'meetingHideFromShare');
    bindChk('#mtgBleed', 'meetingBleedSuppress');
    bindChk('#mtgAutoSum', 'meetingAutoSummarize');

    const refBtn = $('#mtgDevRef');
    if (refBtn) refBtn.onclick = () => loadAudioDevicesForSettings();

    // Sync immediately (0 ms delay) whenever core Voxa settings or dictionary change
    window.__voxaOnConfigChanged = () => syncConfigToMain();
    $('#dictAdd')?.addEventListener('submit', () => queueMicrotask(syncConfigToMain));
    loadAudioDevicesForSettings();
    syncConfigToMain();
  }

  /* ---------- Main Event Wiring ---------- */

  function wireDomEvents() {
    // Watch navigation switches so Meetings gets wider canvas & fresh list
    $('#nav')?.addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const isMeetings = btn.dataset.v === 'meetings';
      setWideMain(isMeetings);
      if (isMeetings) {
        refreshList();
        renderTopControls();
      }
    });

    $('#mtgStartBtn').onclick = () => startNewMeeting();
    $('#mtgHeroStartBtn').onclick = () => startNewMeeting();
    $('#mtgPauseBtn').onclick = async () => {
      if (state.active.paused) await api.resume();
      else await api.pause();
      state.active = await api.getState();
      renderTopControls();
    };
    $('#mtgStopBtn').onclick = async () => {
      setStatus('Stopping and finishing transcription…');
      $('#mtgStopBtn').disabled = true;
      try {
        await api.stop();
      } catch (err) {
        setStatus('Stop failed: ' + err.message);
      } finally {
        $('#mtgStopBtn').disabled = false;
        state.active = await api.getState().catch(() => state.active);
        renderTopControls();
      }
    };

    $('#mtgDetectRec').onclick = async () => {
      if (state.callEndedHint && state.active.active) {
        state.callEndedHint = null;
        renderTopControls();
        $('#mtgStopBtn').click();
        return;
      }
      const p = state.pendingPrompt;
      if (p) startNewMeeting({ title: p.title, app: p.app, detectedSessionKey: p.sessionKey });
    };
    $('#mtgDetectDis').onclick = async () => {
      if (state.callEndedHint && state.active.active) {
        state.callEndedHint = null;
        renderTopControls();
        await api.keepRecording?.();
        return;
      }
      const key = state.pendingPrompt?.sessionKey;
      state.pendingPrompt = null;
      renderTopControls();
      if (key) await api.dismissPrompt(key);
    };

    // Search meetings list
    let searchT;
    $('#mtgSearch').oninput = e => {
      clearTimeout(searchT);
      state.query = e.target.value;
      searchT = setTimeout(refreshList, 180);
    };

    // Click meeting item / delete
    $('#mtgList').addEventListener('click', async e => {
      const del = e.target.closest('[data-del-mtg]');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.delMtg;
        try {
          await api.delete(id);
          if (state.selectedId === id) {
            state.selectedId = null;
            state.meeting = null;
            renderDetailShell();
          }
          await refreshList();
        } catch (err) {
          setStatus(err.message);
        }
        return;
      }
      const item = e.target.closest('[data-open-mtg]');
      if (item) openMeeting(item.dataset.openMtg);
    });

    // Inline Title editing (captures targetId so switching meetings never overwrites the wrong record)
    $('#mtgTitleInp').oninput = e => {
      if (!state.meeting) return;
      const targetId = state.meeting.id;
      const val = e.target.value;
      state.meeting.title = val;
      clearTimeout(titleSaveTimer);
      pendingTitleSave = { id: targetId, title: val.trim() };
      titleSaveTimer = setTimeout(async () => {
        const job = pendingTitleSave;
        titleSaveTimer = null;
        pendingTitleSave = null;
        if (!job || !job.title) return;
        try {
          const updated = await api.updateMeta(job.id, { title: job.title });
          if (state.selectedId === job.id) state.meeting = updated;
          await refreshList();
        } catch (err) {
          setStatus('Could not save title: ' + err.message);
        }
      }, 500);
    };

    // Live Notes auto-save (captures targetId so switching meetings never overwrites the wrong record)
    $('#mtgNotesArea').oninput = e => {
      if (!state.meeting) return;
      const targetId = state.meeting.id;
      const val = e.target.value;
      state.meeting.notes = val;
      $('#mtgNotesSaved').textContent = 'Saving…';
      clearTimeout(notesSaveTimer);
      pendingNotesSave = { id: targetId, notes: val };
      notesSaveTimer = setTimeout(async () => {
        const job = pendingNotesSave;
        notesSaveTimer = null;
        pendingNotesSave = null;
        if (!job) return;
        try {
          await api.updateMeta(job.id, { notes: job.notes });
          if (state.selectedId === job.id) $('#mtgNotesSaved').textContent = 'Saved';
        } catch (err) {
          if (state.selectedId === job.id) $('#mtgNotesSaved').textContent = 'Save failed';
          setStatus('Could not save notes: ' + err.message);
        }
      }, 550);
    };

    // Participants add / remove
    $('#mtgPartAdd').addEventListener('keydown', async e => {
      if (e.key !== 'Enter' || !state.meeting) return;
      e.preventDefault();
      const targetId = state.meeting.id;
      const name = e.target.value.trim();
      if (!name) return;
      e.target.value = '';
      const next = [...new Set([...(state.meeting.participants || []), name])];
      const updated = await api.updateMeta(targetId, { participants: next });
      if (state.selectedId === targetId) {
        state.meeting = updated;
        renderDetailShell();
      }
    });
    $('#mtgPartList').addEventListener('click', async e => {
      const rm = e.target.closest('[data-rm-part]');
      if (!rm || !state.meeting) return;
      const targetId = state.meeting.id;
      const target = rm.dataset.rmPart;
      const next = (state.meeting.participants || []).filter(p => p !== target);
      const updated = await api.updateMeta(targetId, { participants: next });
      if (state.selectedId === targetId) {
        state.meeting = updated;
        renderDetailShell();
      }
    });

    // Left sub-tabs (Notes / Summary / Ask)
    document.querySelectorAll('.mtg-subtab').forEach(btn => {
      btn.onclick = () => {
        state.leftTab = btn.dataset.mtab;
        renderLeftPane();
      };
    });

    // Summary generation & action item checkboxes
    $('#mtgGenSumBtn').onclick = async () => {
      if (!state.meeting || state.summarizing) return;
      const targetId = state.meeting.id;
      await flushPendingEdits();
      state.summarizing = true;
      renderLeftPane();
      try {
        const updated = await api.summarize(targetId);
        if (updated && state.selectedId === targetId) state.meeting = updated;
        await refreshList();
      } catch (err) {
        setStatus('Summary failed: ' + err.message);
      } finally {
        state.summarizing = false;
        renderDetailShell();
      }
    };

    $('#mtgSummaryBody').addEventListener('change', async e => {
      const idx = e.target.dataset?.actIdx;
      if (idx === undefined || !state.meeting) return;
      const targetId = state.meeting.id;
      const updated = await api.toggleAction(targetId, Number(idx), e.target.checked);
      if (state.selectedId === targetId) {
        state.meeting = updated;
        renderLeftPane();
      }
    });

    // Clickable timestamps in Summary & Q&A
    $('#mtgDetail').addEventListener('click', e => {
      const tsBtn = e.target.closest('[data-jump-sec]');
      if (tsBtn) {
        jumpToTimestamp(Number(tsBtn.dataset.jumpSec));
      }
    });

    // Ask This Meeting
    const submitQuestion = async q => {
      if (!state.meeting || !q.trim() || state.asking) return;
      const targetId = state.meeting.id;
      await flushPendingEdits();
      state.asking = true;
      renderLeftPane();
      try {
        const res = await api.ask(targetId, q.trim());
        if (res?.meeting && state.selectedId === targetId) {
          state.meeting = res.meeting;
          $('#mtgAskInp').value = '';
        }
      } catch (err) {
        setStatus('Ask failed: ' + err.message);
      } finally {
        state.asking = false;
        renderLeftPane();
      }
    };
    $('#mtgAskForm').onsubmit = e => {
      e.preventDefault();
      submitQuestion($('#mtgAskInp').value);
    };
    $('#mtgQaChips').addEventListener('click', e => {
      const c = e.target.closest('[data-ask-q]');
      if (c) submitQuestion(c.dataset.askQ);
    });

    // Export & Copy buttons (capture button ref BEFORE await since Event.currentTarget resets to null)
    const flashBtn = (btn, label) => {
      if (!btn) return;
      const orig = btn.textContent;
      btn.textContent = label;
      setTimeout(() => { btn.textContent = orig; }, 1400);
    };
    $('#mtgCopySumBtn').onclick = async e => {
      if (!state.meeting) return;
      const btn = e.currentTarget;
      try {
        const md = await api.exportText(state.meeting.id, 'summary');
        if (api.copyClipboard) api.copyClipboard(md);
        else await navigator.clipboard.writeText(md);
        flashBtn(btn, 'Copied!');
      } catch (err) {
        setStatus('Copy failed: ' + err.message);
      }
    };
    $('#mtgCopyMdBtn').onclick = async e => {
      if (!state.meeting) return;
      const btn = e.currentTarget;
      try {
        const md = await api.exportText(state.meeting.id, 'full');
        if (api.copyClipboard) api.copyClipboard(md);
        else await navigator.clipboard.writeText(md);
        flashBtn(btn, 'Copied!');
      } catch (err) {
        setStatus('Copy failed: ' + err.message);
      }
    };
    $('#mtgExportBtn').onclick = async e => {
      if (!state.meeting) return;
      const btn = e.currentTarget;
      try {
        const res = await api.exportFile(state.meeting.id);
        if (!res.canceled) flashBtn(btn, 'Exported!');
      } catch (err) {
        setStatus('Export failed: ' + err.message);
      }
    };

    // Speaker bar filter & inline rename
    $('#mtgSpeakerBar').addEventListener('click', e => {
      const ren = e.target.closest('[data-sp-rename]');
      if (ren) {
        e.stopPropagation();
        state.renamingSpeakerId = ren.dataset.spRename;
        renderSpeakerBar();
        setTimeout(() => { $('#mtgRenameInp')?.focus(); $('#mtgRenameInp')?.select(); }, 20);
        return;
      }
      const pill = e.target.closest('[data-sp-filter]');
      if (pill) {
        state.speakerFilter = pill.dataset.spFilter;
        renderSpeakerBar();
        renderTranscript();
      }
    });

    // Click speaker name directly inside transcript to rename inline
    $('#mtgTranscriptFeed').addEventListener('click', e => {
      const spBtn = e.target.closest('[data-sp-rename]');
      if (spBtn) {
        state.renamingSpeakerId = spBtn.dataset.spRename;
        renderSpeakerBar();
        setTimeout(() => { $('#mtgRenameInp')?.focus(); $('#mtgRenameInp')?.select(); }, 20);
        return;
      }
      if (e.target.id === 'mtgJumpLive') {
        state.autoScroll = true;
        renderTranscript(true);
      }
    });

    // Reassign single segment speaker
    $('#mtgTranscriptFeed').addEventListener('change', async e => {
      const segId = e.target.dataset?.reassignSeg;
      if (!segId || !state.meeting) return;
      const targetId = state.meeting.id;
      const updated = await api.reassignSegment(targetId, segId, e.target.value);
      if (state.selectedId === targetId) {
        state.meeting = updated;
        renderSpeakerBar();
        renderTranscript();
      }
    });

    // Smart auto-scroll pause when user scrolls up
    $('#mtgTranscriptFeed').addEventListener('scroll', e => {
      const el = e.currentTarget;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      state.autoScroll = nearBottom;
      const jump = $('#mtgJumpLive');
      if (jump) jump.classList.toggle('on', !nearBottom && state.active.active && state.active.meetingId === state.meeting?.id);
    });

    // Rename & Merge commit
    const commitRename = async () => {
      const spId = state.renamingSpeakerId;
      const name = $('#mtgRenameInp').value.trim();
      if (!state.meeting || !spId || !name) return;
      const targetId = state.meeting.id;
      const updated = await api.renameSpeaker(targetId, spId, name);
      if (state.selectedId === targetId) {
        state.meeting = updated;
        state.renamingSpeakerId = null;
        renderDetailShell();
      }
      refreshList();
    };
    $('#mtgRenameSave').onclick = commitRename;
    $('#mtgRenameInp').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
      if (e.key === 'Escape') { state.renamingSpeakerId = null; renderSpeakerBar(); }
    });
    $('#mtgRenameCancel').onclick = () => { state.renamingSpeakerId = null; renderSpeakerBar(); };

    $('#mtgMergeBtn').onclick = async () => {
      const srcId = state.renamingSpeakerId;
      const dstId = $('#mtgMergeSel').value;
      if (!state.meeting || !srcId || !dstId) return;
      const targetId = state.meeting.id;
      const updated = await api.mergeSpeakers(targetId, srcId, dstId);
      if (state.selectedId === targetId) {
        state.meeting = updated;
        state.renamingSpeakerId = null;
        if (state.speakerFilter === srcId) state.speakerFilter = 'all';
        renderDetailShell();
      }
      refreshList();
    };

    // AI Identify Speakers button
    $('#mtgIdSpeakersBtn').onclick = async e => {
      if (!state.meeting || state.identifying) return;
      const targetId = state.meeting.id;
      state.identifying = true;
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Identifying…';
      try {
        const res = await api.identifySpeakers(targetId);
        if (res?.meeting && state.selectedId === targetId) {
          state.meeting = res.meeting;
          renderDetailShell();
        }
        setStatus(res?.applied?.length
          ? `Identified ${res.applied.map(a => `${a.oldName} → ${a.newName}`).join(', ')}`
          : 'No additional speaker names found in transcript.');
      } catch (err) {
        setStatus('Speaker ID failed: ' + err.message);
      } finally {
        state.identifying = false;
        btn.disabled = false;
        btn.textContent = '✨ Identify Speakers';
      }
    };

    // Transcript search filter
    $('#mtgTrFilter').oninput = e => {
      state.transcriptQuery = e.target.value;
      renderTranscript();
    };
  }

  /* ---------- Coordinator Push Events ---------- */

  function subscribeEvents() {
    api.onEvent(async ev => {
      if (!ev || !ev.type) return;

      if (ev.type === 'usage' && ev.secs > 0) {
        window.__voxaBridge?.recordUsage?.(ev.secs, ev.t || Date.now());
        return;
      }

      if (ev.type === 'status') {
        setStatus(ev.message || '');
        return;
      }

      if (ev.type === 'detected') {
        state.pendingPrompt = ev.meeting;
        renderTopControls();
        return;
      }

      if (ev.type === 'prompt_cleared') {
        state.pendingPrompt = null;
        renderTopControls();
        return;
      }

      if (ev.type === 'call_ended_hint') {
        state.callEndedHint = { meetingId: ev.meetingId, app: ev.app };
        renderTopControls();
        return;
      }

      if (ev.type === 'call_ended_cleared') {
        state.callEndedHint = null;
        renderTopControls();
        return;
      }

      if (ev.type === 'capture_info') {
        state.active.captureDevices = ev.devices || {};
        renderTopControls();
        return;
      }

      if (ev.type === 'open_meeting') {
        document.querySelector('[data-v=meetings]')?.click();
        if (ev.meetingId) await openMeeting(ev.meetingId);
        return;
      }

      if (ev.type === 'started') {
        const seq = ++openSeq;
        await flushPendingEdits();
        state.active = await api.getState();
        state.pendingPrompt = null;
        state.callEndedHint = null;
        const stopBtn = $('#mtgStopBtn');
        if (stopBtn) stopBtn.disabled = false;
        renderTopControls();
        if (seq === openSeq) {
          state.selectedId = ev.meeting.id;
          state.meeting = ev.meeting;
          state.leftTab = 'notes';
          renderDetailShell();
        }
        await refreshList();
        return;
      }

      if (ev.type === 'paused' || ev.type === 'resumed') {
        state.active = await api.getState();
        renderTopControls();
        return;
      }

      if (ev.type === 'levels') {
        state.active.elapsedSec = ev.elapsedSec;
        state.active.pendingChunks = ev.pendingChunks;
        lastElapsedAt = Date.now();
        $('#mtgLiveTimer').textContent = fmtTime(ev.elapsedSec);
        $('#mtgMicFill').style.width = Math.min(100, Math.round((ev.micLevel || 0) * 100)) + '%';
        $('#mtgSysFill').style.width = Math.min(100, Math.round((ev.sysLevel || 0) * 100)) + '%';
        return;
      }

      if (ev.type === 'queue') {
        state.active.pendingChunks = ev.pendingChunks;
        renderTopControls();
        return;
      }

      if (ev.type === 'segments') {
        if (state.meeting && state.meeting.id === ev.meetingId) {
          state.meeting.segments = [...(state.meeting.segments || []), ...(ev.added || [])];
          state.meeting.segments.sort((a, b) => a.startSec - b.startSec);
          state.meeting.speakers = ev.speakers || state.meeting.speakers;
          renderSpeakerBar();
          renderTranscript();
          // Update word count in header
          const words = state.meeting.segments.reduce((a, s) => a + ((s.text.trim().match(/\S+/g) || []).length), 0);
          $('#mtgMetaLine').textContent = [
            state.meeting.app,
            fmtDateShort(state.meeting.createdAt),
            fmtDurShort(state.active.elapsedSec || state.meeting.durationSec),
            `${words.toLocaleString()} words`,
            `${Object.keys(state.meeting.speakers || {}).length} speakers`
          ].filter(Boolean).join(' · ');
        }
        return;
      }

      if (ev.type === 'speakers_updated') {
        if (state.meeting && state.meeting.id === ev.meetingId) {
          state.meeting.speakers = ev.speakers;
          renderSpeakerBar();
          renderTranscript();
        }
        return;
      }

      if (ev.type === 'finishing') {
        setStatus(ev.pendingChunks > 0 ? `Finishing ${ev.pendingChunks} remaining audio chunk(s)…` : 'Finalizing transcript…');
        return;
      }

      if (ev.type === 'summarizing') {
        state.active = await api.getState();
        const stopBtn = $('#mtgStopBtn');
        if (stopBtn) stopBtn.disabled = false;
        renderTopControls();
        if (state.meeting && state.meeting.id === ev.meetingId) {
          state.meeting.status = 'summarizing';
          state.leftTab = 'summary';
          renderLeftPane();
        }
        setStatus('Generating AI summary…');
        refreshList();
        return;
      }

      if (ev.type === 'stopped') {
        state.active = await api.getState();
        state.callEndedHint = null;
        const stopBtn = $('#mtgStopBtn');
        if (stopBtn) stopBtn.disabled = false;
        renderTopControls();
        if (ev.meeting) {
          if (state.selectedId === ev.meeting.id || !state.selectedId) {
            state.selectedId = ev.meeting.id;
            state.meeting = ev.meeting;
            if (ev.meeting.summary) state.leftTab = 'summary';
            renderDetailShell();
          }
        }
        if (ev.error) {
          setStatus('Stop warning: ' + ev.error);
          if ($('#mtgNotesSaved')) $('#mtgNotesSaved').textContent = 'Save failed';
        } else {
          setStatus('');
        }
        await refreshList();
        return;
      }

      if (ev.type === 'meeting_updated') {
        if (state.meeting && ev.meeting && state.meeting.id === ev.meeting.id) {
          state.meeting = ev.meeting;
          renderDetailShell();
        }
        refreshList();
      }
    });
  }

  /* ---------- Boot ---------- */

  async function init() {
    wireDomEvents();
    subscribeEvents();

    window.__voxaOnConfigLoaded = () => bindMeetingSettings();
    bindMeetingSettings();

    state.active = await api.getState().catch(() => state.active);
    state.pendingPrompt = state.active.pendingPrompt || null;
    renderTopControls();
    await refreshList();
    if (state.active.active && state.active.meetingId) {
      await openMeeting(state.active.meetingId);
    } else if (state.list.length > 0) {
      await openMeeting(state.list[0].id);
    } else {
      renderDetailShell();
    }

    // Smooth 1s timer tick during silence
    elapsedTick = setInterval(() => {
      if (state.active.active && !state.active.paused && Date.now() - lastElapsedAt > 900) {
        state.active.elapsedSec = (state.active.elapsedSec || 0) + 1;
        const el = $('#mtgLiveTimer');
        if (el) el.textContent = fmtTime(state.active.elapsedSec);
      }
    }, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
