'use strict';

(() => {
  const api = window.voxaMeetings;
  if (!api) return;

  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function safeColor(c) {
    return /^#[0-9a-fA-F]{3,8}$/.test(String(c || '')) ? c : '#58c4ff';
  }

  function cleanErr(err) {
    return String(err?.message || err || 'Error').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
  }

  function isGroqSettingsError(msg) {
    return /\b(groq|api key|in settings|speech engine)\b/i.test(String(msg || ''));
  }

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
    stoppingId: null,
    asking: false,
    identifying: false,
    translating: false,
    summarizing: false,
    summaryError: null,
    askError: null,
    renderDevices: [],
    calAccounts: [],
    upcoming: [],
    calBusy: false,
    calConfirmRemoveId: null,
    mview: 'meetings',
    askAllTurns: [],
    askAllBusy: false,
    globalActions: [],
    voiceprints: [],
    scratchNotes: [],
    spRecording: false,
    mcpConfig: null
  };

  let notesSaveTimer = null;
  let pendingNotesSave = null;
  let titleSaveTimer = null;
  let pendingTitleSave = null;
  let openSeq = 0;
  let elapsedTick = null;
  let lastElapsedAt = 0;
  let settingsBound = false;
  let configLoaded = false;
  let confirmDeleteId = null;
  let confirmDeleteTimer = null;
  let calConfirmRemoveTimer = null;
  let flashTimer = null;
  let flashedEl = null;
  let devRefTimer = null;
  let renameReturnFocus = null;
  const flashTimers = new WeakMap();

  async function flushPendingEdits() {
    let hadError = false;
    const jobs = [];
    if (titleSaveTimer) {
      clearTimeout(titleSaveTimer);
      titleSaveTimer = null;
    }
    if (pendingTitleSave) {
      const job = pendingTitleSave;
      pendingTitleSave = null;
      if (job.title) {
        jobs.push(api.updateMeta(job.id, { title: job.title }).catch(err => {
          const msg = cleanErr(err);
          if (/no longer exists|not found|ENOENT/i.test(msg)) return;
          hadError = true;
          if (!pendingTitleSave) pendingTitleSave = job;
          setStatus('Could not save title: ' + msg, true);
        }));
      }
    }
    if (notesSaveTimer) {
      clearTimeout(notesSaveTimer);
      notesSaveTimer = null;
    }
    if (pendingNotesSave) {
      const job = pendingNotesSave;
      pendingNotesSave = null;
      jobs.push(api.updateMeta(job.id, { notes: job.notes }).then(
        () => {
          if (state.selectedId === job.id && !pendingNotesSave) {
            const el = $('#mtgNotesSaved');
            if (el) el.textContent = 'Saved';
          }
        },
        err => {
          const msg = cleanErr(err);
          if (/no longer exists|not found|ENOENT/i.test(msg)) return;
          hadError = true;
          if (!pendingNotesSave) pendingNotesSave = job;
          if (state.selectedId === job.id) {
            const el = $('#mtgNotesSaved');
            if (el) el.textContent = 'Save failed';
          }
          setStatus('Could not save notes: ' + msg, true);
        }
      ));
    }
    if (jobs.length) await Promise.all(jobs);
    return { hadError };
  }

  function fmtTime(sec) {
    const n = Number(sec);
    const s = Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = x => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function fmtDateShort(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
      ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function fmtDurShort(sec) {
    const n = Number(sec);
    const s = Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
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
    const TS = '\\d{1,2}:\\d{2}(?::\\d{2})?';
    const bracketRe = new RegExp(`\\[(${TS}(?:\\s*(?:[–—-]|to)\\s*${TS})?(?:\\s*,\\s*${TS}(?:\\s*(?:[–—-]|to)\\s*${TS})?)*)\\]`, 'gi');
    const itemRe = new RegExp(`^(${TS})(?:\\s*(?:[–—-]|to)\\s*(${TS}))?$`, 'i');
    return esc(text).replace(bracketRe, (_, inner) => {
      const parts = inner.split(/\s*,\s*/);
      return parts.map(part => {
        const m = part.match(itemRe);
        if (!m) return `[${part}]`;
        const sec = parseTimestampSec(m[1]);
        const label = m[2] ? `${m[1]}–${m[2]}` : m[1];
        return `<button type="button" class="mtg-ts-link" data-jump-sec="${sec}">[${label}]</button>`;
      }).join(' ');
    });
  }

  function formatQaAnswer(text) {
    return linkifyTimestamps(text).replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  }

  function setStatus(msg, isError = false, opts = {}) {
    const el = $('#mtgStatusMsg');
    if (!el) return;
    const text = msg || '';
    el.classList.toggle('err', Boolean(isError && text));
    el.textContent = text;
    if (isError && text && (opts.showSettings || isGroqSettingsError(text))) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mtg-btn sm';
      btn.dataset.openSettings = '1';
      btn.textContent = 'Open Settings';
      el.appendChild(btn);
    }
  }

  function countActiveSpeakers(m) {
    const list = Object.values(m?.speakers || {});
    const active = list.filter(s => (s.segmentCount || 0) > 0).length;
    if (active > 0) return active;
    if ((m?.segments || []).length > 0) {
      const ids = new Set(m.segments.map(s => s.speakerId).filter(Boolean));
      if (ids.size > 0) return ids.size;
    }
    return list.some(s => s.id === 'me') ? 1 : list.length;
  }

  function renderMetaLine(m, overrideDurSec) {
    const words = (m.segments || []).reduce((acc, s) => acc + ((String(s.text || '').trim().match(/\S+/g) || []).length), 0);
    const spCount = countActiveSpeakers(m);
    const dur = overrideDurSec != null ? overrideDurSec : m.durationSec;
    const metaParts = [
      m.app || null,
      fmtDateShort(m.createdAt),
      fmtDurShort(dur),
      `${words.toLocaleString()} word${words === 1 ? '' : 's'}`,
      `${spCount} speaker${spCount === 1 ? '' : 's'}`
    ].filter(Boolean);
    const el = $('#mtgMetaLine');
    if (el) el.textContent = metaParts.join(' · ');
  }

  function clearRenameBar(restoreFocus = false) {
    const prevSpId = state.renamingSpeakerId;
    state.renamingSpeakerId = null;
    const rBar = $('#mtgRenameBar');
    if (rBar) rBar.classList.remove('on');
    const rInp = $('#mtgRenameInp');
    if (rInp) {
      rInp.dataset.mid = '';
      rInp.dataset.spid = '';
      rInp.value = '';
    }
    const mergeSel = $('#mtgMergeSel');
    if (mergeSel) {
      mergeSel.dataset.sig = '';
      mergeSel.value = '';
    }
    const returnEl = renameReturnFocus;
    renameReturnFocus = null;
    if (restoreFocus) {
      if (returnEl && document.contains(returnEl)) {
        returnEl.focus();
      } else if (prevSpId) {
        const fallback = document.querySelector(`#mtgSpeakerBar [data-sp-rename="${CSS.escape(prevSpId)}"]`);
        if (fallback) fallback.focus();
      }
    }
  }

  function resetMeetingViewState() {
    state.speakerFilter = 'all';
    state.transcriptQuery = '';
    state.autoScroll = true;
    state.summaryError = null;
    state.askError = null;
    clearRenameBar(false);
    const trFilter = $('#mtgTrFilter');
    if (trFilter) trFilter.value = '';
    const partAdd = $('#mtgPartAdd');
    if (partAdd) partAdd.value = '';
    const askInp = $('#mtgAskInp');
    if (askInp) askInp.value = '';
  }

  function clearConfirmDelete() {
    if (confirmDeleteTimer) {
      clearTimeout(confirmDeleteTimer);
      confirmDeleteTimer = null;
    }
    confirmDeleteId = null;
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
      stopBtn.disabled = Boolean(state.stoppingId && state.stoppingId === state.active.meetingId);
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
      stopBtn.disabled = false;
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
      const isConfirming = confirmDeleteId === item.id;
      const statusBadge = isRec
        ? '<span class="mtg-badge rec">● Live</span>'
        : item.status === 'summarizing'
          ? '<span class="mtg-badge sum">Summarizing…</span>'
          : '';
      const appBadge = item.app ? `<span class="mtg-badge">${esc(item.app)}</span>` : '';
      const preview = item.matchSnippet || item.summaryPreview || '';
      return `
        <div class="mtg-item ${isSel ? 'active' : ''}">
          <button type="button" class="mtg-item-main" data-open-mtg="${esc(item.id)}" aria-current="${isSel ? 'true' : 'false'}">
            <span class="mtg-item-title">${esc(item.title)}</span>
            ${preview ? `<span class="mtg-item-preview">${esc(preview)}</span>` : ''}
            <span class="mtg-item-meta">
              <span>${esc(fmtDateShort(item.createdAt))}</span>
              <span>· ${esc(fmtDurShort(item.durationSec))}</span>
              ${appBadge}${statusBadge}
            </span>
          </button>
          ${!isRec ? `<button type="button" class="mtg-item-del${isConfirming ? ' confirming' : ''}" data-del-mtg="${esc(item.id)}" title="${isConfirming ? 'Click again to delete' : 'Delete meeting'}" aria-label="${isConfirming ? 'Confirm delete meeting' : 'Delete meeting'}">${isConfirming ? 'Confirm?' : '✕'}</button>` : ''}
        </div>`;
    }).join('');
  }

  function renderDetailHeaderAndLeft() {
    const hero = $('#mtgEmptyHero');
    const detail = $('#mtgDetail');
    const m = state.meeting;
    if (!m) {
      hero.style.display = 'grid';
      detail.style.display = 'none';
      syncMeetingAudioPlayer(null);
      return false;
    }
    hero.style.display = 'none';
    detail.style.display = 'flex';

    const titleInp = $('#mtgTitleInp');
    const switchedMeeting = titleInp.dataset.mid !== m.id;
    const hasPendingTitle = Boolean(pendingTitleSave && pendingTitleSave.id === m.id);
    if (switchedMeeting || (document.activeElement !== titleInp && !hasPendingTitle)) {
      titleInp.value = hasPendingTitle ? pendingTitleSave.title : (m.title || 'Untitled Meeting');
      titleInp.dataset.mid = m.id;
    }

    const copySumBtn = $('#mtgCopySumBtn');
    if (copySumBtn) {
      copySumBtn.disabled = !m.summary;
      copySumBtn.title = m.summary ? 'Copy summary as Markdown' : 'Generate a summary first';
    }
    const copyTrBtn = $('#mtgCopyTrBtn');
    if (copyTrBtn) {
      const hasSegs = Boolean(m.segments && m.segments.length);
      copyTrBtn.disabled = !hasSegs;
      copyTrBtn.title = hasSegs ? 'Copy transcript' : 'No transcript lines yet';
    }

    renderMetaLine(m);

    // Participants chips
    const parts = m.participants || [];
    $('#mtgPartList').innerHTML = parts.map(p =>
      `<span class="mtg-part-chip">${esc(p)}<button type="button" data-rm-part="${esc(p)}" title="Remove" aria-label="Remove participant ${esc(p)}">✕</button></span>`
    ).join('');

    // Notes textarea: always update when switching to a different meeting even if previously focused
    const notesEl = $('#mtgNotesArea');
    const hasPendingNotes = Boolean(pendingNotesSave && pendingNotesSave.id === m.id);
    if (notesEl.dataset.mid !== m.id || (document.activeElement !== notesEl && !hasPendingNotes)) {
      notesEl.value = hasPendingNotes ? pendingNotesSave.notes : (m.notes || '');
      notesEl.dataset.mid = m.id;
      const savedEl = $('#mtgNotesSaved');
      if (savedEl && !hasPendingNotes) savedEl.textContent = 'Saved';
    }

    renderLeftPane();
    return true;
  }

  function renderDetailShell() {
    if (!renderDetailHeaderAndLeft()) return;
    renderSpeakerBar();
    renderTranscript();
  }

  function renderLeftPane() {
    document.querySelectorAll('.mtg-subtab').forEach(btn => {
      const on = btn.dataset.mtab === state.leftTab;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#mtgTabNotes').style.display = state.leftTab === 'notes' ? 'flex' : 'none';
    $('#mtgTabSummary').style.display = state.leftTab === 'summary' ? 'flex' : 'none';
    $('#mtgTabAsk').style.display = state.leftTab === 'ask' ? 'flex' : 'none';

    const m = state.meeting;
    if (!m) return;

    const copySumBtn = $('#mtgCopySumBtn');
    if (copySumBtn) {
      copySumBtn.disabled = !m.summary;
      copySumBtn.title = m.summary ? 'Copy summary as Markdown' : 'Generate a summary first';
    }

    // Summary pane
    const sumBox = $('#mtgSummaryBody');
    const sumBtn = $('#mtgGenSumBtn');
    const busySum = state.summarizing || m.status === 'summarizing';
    if (sumBtn) {
      sumBtn.disabled = busySum;
      sumBtn.textContent = busySum ? 'Summarizing…' : (m.summary ? 'Regenerate' : 'Generate Summary');
    }
    const sumErrHtml = state.summaryError
      ? `<div class="mtg-err-box" role="alert"><span>${esc(state.summaryError)}</span>${isGroqSettingsError(state.summaryError) ? '<button type="button" class="mtg-btn sm" data-open-settings="1">Open Settings</button>' : ''}</div>`
      : '';
    if (busySum) {
      sumBox.innerHTML = '<div class="empty">Generating structured summary with Groq openai/gpt-oss-120b…</div>';
    } else if (!m.summary) {
      sumBox.innerHTML = sumErrHtml + '<div class="empty">No summary yet. Stop recording to auto-summarize, or click <b>Generate Summary</b> anytime.</div>';
    } else {
      const s = m.summary;
      let html = sumErrHtml;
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
          <div class="mtg-action-item ${a.done ? 'done' : ''}">
            <input type="checkbox" data-act-idx="${idx}" aria-label="${esc(a.task)}" ${a.done ? 'checked' : ''}>
            <span class="mtg-action-txt">
              ${a.owner && a.owner !== 'Unassigned' ? `<span class="mtg-owner">${esc(a.owner)}</span>` : ''}
              ${linkifyTimestamps(a.task)}
              ${a.due ? `<span class="mtg-due">(${esc(a.due)})</span>` : ''}
            </span>
          </div>`).join('')}</div>`;
      }
      if (s.model) {
        html += `<div class="mute small" style="font-size:12px">Generated with ${esc(s.model)}</div>`;
      }
      sumBox.innerHTML = html || '<div class="empty">Summary was empty.</div>';
    }

    // Ask pane
    const qaList = $('#mtgQaList');
    const qa = m.qa || [];
    const askErrHtml = state.askError
      ? `<div class="mtg-err-box" role="alert"><span>${esc(state.askError)}</span>${isGroqSettingsError(state.askError) ? '<button type="button" class="mtg-btn sm" data-open-settings="1">Open Settings</button>' : ''}</div>`
      : '';
    if (!qa.length) {
      qaList.innerHTML = '<div class="mute small">Ask anything about this meeting. Answers are grounded in the transcript and notes with clickable timestamp citations.</div>' + askErrHtml;
    } else {
      qaList.innerHTML = qa.map(item => `
        <div class="mtg-qa-turn">
          <div class="mtg-qa-q">${esc(item.q)}</div>
          <div class="mtg-qa-a">${formatQaAnswer(item.a)}</div>
        </div>`).join('') + askErrHtml;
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
    const allOn = state.speakerFilter === 'all';
    let html = `<button type="button" class="mtg-sp-pill ${allOn ? 'on' : ''}" data-sp-filter="all" aria-pressed="${allOn ? 'true' : 'false'}">All</button>`;
    for (const sp of speakers) {
      const on = state.speakerFilter === sp.id;
      html += `
        <span class="mtg-sp-chip ${on ? 'on' : ''}">
          <button type="button" class="mtg-sp-pill ${on ? 'on' : ''}" data-sp-filter="${esc(sp.id)}" aria-pressed="${on ? 'true' : 'false'}">
            <span class="mtg-sp-dot" style="background:${safeColor(sp.color)}"></span>
            <span>${esc(sp.name)}</span>
          </button>
          <button type="button" class="mtg-sp-edit" data-sp-rename="${esc(sp.id)}" title="Rename or merge speaker" aria-label="Rename speaker ${esc(sp.name)}">✎</button>
        </span>`;
    }
    bar.innerHTML = html;

    // Rename bar
    const rBar = $('#mtgRenameBar');
    const rSp = state.renamingSpeakerId ? m.speakers?.[state.renamingSpeakerId] : null;
    if (rSp) {
      rBar.classList.add('on');
      const rInp = $('#mtgRenameInp');
      if (rInp.dataset.mid !== m.id || rInp.dataset.spid !== rSp.id) {
        rInp.dataset.mid = m.id;
        rInp.dataset.spid = rSp.id;
        rInp.value = rSp.name;
      }
      const mergeSel = $('#mtgMergeSel');
      const others = speakers.filter(s => s.id !== rSp.id);
      if (rSp.id !== 'me' && others.length) {
        mergeSel.style.display = 'inline-block';
        $('#mtgMergeBtn').style.display = 'inline-flex';
        const sig = `${m.id}|${rSp.id}|${others.map(o => `${o.id}:${o.name}`).join(',')}`;
        if (mergeSel.dataset.sig !== sig) {
          const prevVal = mergeSel.value;
          mergeSel.dataset.sig = sig;
          mergeSel.innerHTML = `<option value="">Merge into…</option>` +
            others.map(o => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('');
          if (prevVal && others.some(o => o.id === prevVal)) mergeSel.value = prevVal;
        }
      } else {
        mergeSel.style.display = 'none';
        $('#mtgMergeBtn').style.display = 'none';
        mergeSel.dataset.sig = '';
      }
    } else {
      clearRenameBar(false);
    }
  }

  function renderTranscript(forceScroll = false) {
    const m = state.meeting;
    const feed = $('#mtgTranscriptFeed');
    if (!m || !feed) return;

    const sameMeeting = feed.dataset.mid === m.id;
    const prevScrollTop = sameMeeting ? feed.scrollTop : 0;
    feed.dataset.mid = m.id;

    const speakers = m.speakers || {};
    const speakerList = Object.values(speakers);
    const q = state.transcriptQuery.trim().toLowerCase();
    const segs = (m.segments || []).filter(seg => {
      if (state.speakerFilter !== 'all' && seg.speakerId !== state.speakerFilter) return false;
      if (q) {
        const spName = (speakers[seg.speakerId]?.name || '').toLowerCase();
        if (!String(seg.text || '').toLowerCase().includes(q) && !spName.includes(q)) return false;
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

    const showJump = !state.autoScroll && state.active.active && state.active.meetingId === m.id;
    feed.innerHTML = segs.map(seg => {
      const sp = speakers[seg.speakerId] || { name: seg.speakerId, color: '#58c4ff' };
      const startSec = Number.isFinite(Number(seg.startSec)) ? Number(seg.startSec) : 0;
      const reassignSel = speakerList.length > 1
        ? `<select class="mtg-seg-reassign" data-reassign-seg="${esc(seg.id)}" title="Reassign speaker" aria-label="Reassign speaker">${speakerList.map(s => `<option value="${esc(s.id)}"${s.id === seg.speakerId ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select>`
        : '';
      const trBadge = seg.translatedTo
        ? `<span class="mtg-seg-tr" title="${esc(seg.originalText ? `Original (${String(seg.translatedFrom || 'auto').toUpperCase()}): ${seg.originalText}` : 'Translated')}">${esc(String(seg.translatedFrom || 'auto').toUpperCase())} → ${esc(String(seg.translatedTo).toUpperCase())}</span>`
        : '';
      return `
        <div class="mtg-seg" data-seg-id="${esc(seg.id)}" data-seg-sec="${startSec}">
          <div class="mtg-seg-head">
            <button type="button" class="mtg-seg-sp" data-sp-rename="${esc(seg.speakerId)}" style="color:${safeColor(sp.color)}" title="Click to rename speaker">${esc(sp.name)}</button>
            <span class="mtg-seg-time">${fmtTime(startSec)}</span>
            ${trBadge}
            ${reassignSel}
          </div>
          <p class="mtg-seg-txt">${esc(seg.text)}</p>
        </div>`;
    }).join('') + `<button type="button" class="mtg-jump-live${showJump ? ' on' : ''}" id="mtgJumpLive">↓ Jump to live</button>`;

    if (forceScroll || (state.autoScroll && state.active.active && state.active.meetingId === m.id)) {
      feed.scrollTop = feed.scrollHeight;
    } else {
      feed.scrollTop = prevScrollTop;
    }
  }

  function jumpToTimestamp(targetSec) {
    // Sync optional saved meeting audio player if present
    const audioEl = $('#mtgAudioEl');
    if (audioEl && audioEl.src && Number.isFinite(targetSec) && targetSec >= 0) {
      try {
        audioEl.currentTime = targetSec;
        audioEl.play?.().catch?.(() => {});
      } catch {}
    }
    const feed = $('#mtgTranscriptFeed');
    if (!feed || !Number.isFinite(targetSec) || targetSec < 0) return;
    // Clear filters if needed so timestamp is visible
    if (state.speakerFilter !== 'all' || state.transcriptQuery) {
      state.speakerFilter = 'all';
      state.transcriptQuery = '';
      const filt = $('#mtgTrFilter');
      if (filt) filt.value = '';
      renderSpeakerBar();
      renderTranscript();
    }
    const nodes = [...feed.querySelectorAll('.mtg-seg')];
    if (!nodes.length) return;
    let best = nodes[0];
    let bestDiff = Infinity;
    for (const el of nodes) {
      const s = Number.isFinite(Number(el.dataset.segSec)) ? Number(el.dataset.segSec) : 0;
      const diff = Math.abs(s - targetSec);
      if (diff < bestDiff) { bestDiff = diff; best = el; }
    }
    state.autoScroll = false;
    const jump = $('#mtgJumpLive');
    if (jump) jump.classList.toggle('on', Boolean(state.active.active && state.active.meetingId === state.meeting?.id));
    feed.scrollTo({ top: Math.max(0, best.offsetTop - feed.clientHeight / 2), behavior: 'smooth' });
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (flashedEl && flashedEl !== best) {
      flashedEl.classList.remove('flash');
    }
    best.classList.remove('flash');
    void best.offsetWidth;
    best.classList.add('flash');
    flashedEl = best;
    flashTimer = setTimeout(() => {
      best.classList.remove('flash');
      if (flashedEl === best) flashedEl = null;
      flashTimer = null;
    }, 1800);
  }

  /* ---------- Data Actions ---------- */

  async function refreshList() {
    state.list = await api.list(state.query).catch(() => []);
    renderList();
  }

  async function openMeeting(id) {
    clearConfirmDelete();
    // Advance openSeq & selectedId BEFORE flushing so rapid navigation D never loses to slower flush of C
    const seq = ++openSeq;
    state.selectedId = id || null;
    await flushPendingEdits();
    if (seq !== openSeq) return;
    if (!id) {
      state.meeting = null;
      resetMeetingViewState();
      renderList();
      renderDetailShell();
      return;
    }
    try {
      const m = await api.get(id);
      if (seq !== openSeq || state.selectedId !== id) return;
      state.meeting = m;
      resetMeetingViewState();
      renderList();
      renderDetailShell();
      syncMeetingAudioPlayer(m);
      const emailBox = $('#mtgEmailBox');
      if (emailBox) emailBox.style.display = 'none';
    } catch (err) {
      if (seq === openSeq) {
        state.selectedId = state.meeting?.id || null;
        renderList();
        setStatus('Could not load meeting: ' + cleanErr(err), true);
      }
    }
  }

  async function startNewMeeting(opts = {}) {
    clearConfirmDelete();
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
      setStatus('Could not start meeting: ' + cleanErr(err), true);
    }
  }

  function syncConfigToMain() {
    if (!configLoaded && !window.__voxaConfigLoaded) return;
    configLoaded = true;
    const b = window.__voxaBridge;
    if (!b) return;
    const data = b.getState();
    api.syncConfig(data.cfg, data.dict).catch(() => {});
  }

  /* ---------- Settings Wiring ---------- */

  async function loadAudioDevicesForSettings(interactive = false) {
    const sel = $('#mtgRenderSel');
    const refBtn = $('#mtgDevRef');
    if (interactive && refBtn) {
      if (!refBtn.dataset.origLabel) refBtn.dataset.origLabel = refBtn.textContent;
      if (devRefTimer) { clearTimeout(devRefTimer); devRefTimer = null; }
      refBtn.disabled = true;
      refBtn.textContent = 'Refreshing…';
    }
    try {
      const devs = await api.listDevices();
      state.renderDevices = devs?.renders || [];
      if (sel) {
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
      if (interactive && refBtn) {
        const n = state.renderDevices.length;
        refBtn.textContent = `${n} output${n === 1 ? '' : 's'} found`;
        devRefTimer = setTimeout(() => {
          refBtn.textContent = refBtn.dataset.origLabel || 'Refresh system audio devices';
          devRefTimer = null;
        }, 2500);
      }
    } catch (err) {
      if (interactive && refBtn) {
        refBtn.textContent = 'Refresh failed';
        devRefTimer = setTimeout(() => {
          refBtn.textContent = refBtn.dataset.origLabel || 'Refresh system audio devices';
          devRefTimer = null;
        }, 2500);
      }
    } finally {
      if (interactive && refBtn) refBtn.disabled = false;
    }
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
      meetingOutputLang: 'auto',
      meetingSummaryTemplate: 'executive',
      meetingCustomTemplate: '',
      meetingSaveAudio: false,
      meetingRenderDevice: ''
    };
    for (const [k, v] of Object.entries(defaults)) {
      if (cfg[k] === undefined) cfg[k] = v;
    }

    const syncVal = (sel, key) => {
      const el = $(sel);
      if (el) el.value = cfg[key] ?? '';
    };
    const syncChk = (sel, key, defVal = true) => {
      const el = $(sel);
      if (el) el.checked = defVal ? cfg[key] !== false : Boolean(cfg[key]);
    };

    syncVal('#mtgDetect', 'meetingDetect');
    syncVal('#mtgMeName', 'meetingMeName');
    syncVal('#mtgRenderSel', 'meetingRenderDevice');
    syncVal('#mtgOutLang', 'meetingOutputLang');
    syncVal('#mtgSumTpl', 'meetingSummaryTemplate');
    syncVal('#mtgCustomTpl', 'meetingCustomTemplate');
    syncChk('#mtgFloat', 'meetingFloat', true);
    syncChk('#mtgHideShare', 'meetingHideFromShare', true);
    syncChk('#mtgBleed', 'meetingBleedSuppress', true);
    syncChk('#mtgAutoSum', 'meetingAutoSummarize', true);
    syncChk('#mtgSaveAudio', 'meetingSaveAudio', false);

    if (!settingsBound) {
      settingsBound = true;
      const bindVal = (sel, key) => {
        const el = $(sel);
        if (!el) return;
        el.onchange = () => {
          b.getState().cfg[key] = el.value.trim();
          b.save();
          syncConfigToMain();
        };
      };
      const bindChk = (sel, key) => {
        const el = $(sel);
        if (!el) return;
        el.onchange = () => {
          b.getState().cfg[key] = el.checked;
          b.save();
          syncConfigToMain();
        };
      };

      bindVal('#mtgDetect', 'meetingDetect');
      bindVal('#mtgMeName', 'meetingMeName');
      bindVal('#mtgRenderSel', 'meetingRenderDevice');
      bindVal('#mtgOutLang', 'meetingOutputLang');
      bindVal('#mtgSumTpl', 'meetingSummaryTemplate');
      bindVal('#mtgCustomTpl', 'meetingCustomTemplate');
      bindChk('#mtgFloat', 'meetingFloat');
      bindChk('#mtgHideShare', 'meetingHideFromShare');
      bindChk('#mtgBleed', 'meetingBleedSuppress');
      bindChk('#mtgAutoSum', 'meetingAutoSummarize');
      bindChk('#mtgSaveAudio', 'meetingSaveAudio');

      const refBtn = $('#mtgDevRef');
      if (refBtn) refBtn.onclick = () => loadAudioDevicesForSettings(true);

      // Sync immediately (0 ms delay) whenever core Voxa settings or dictionary change
      window.__voxaOnConfigChanged = () => syncConfigToMain();
    }

    loadAudioDevicesForSettings(false);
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
        if (state.mview === 'actions') refreshGlobalActions();
      } else if (btn.dataset.v === 'scratchpad') {
        refreshScratchpad();
      } else if (btn.dataset.v === 'settings') {
        refreshVoiceprints();
        refreshMcpCard();
      }
    });

    $('#mtgStartBtn').onclick = () => startNewMeeting();
    $('#mtgHeroStartBtn').onclick = () => startNewMeeting();
    $('#mtgPauseBtn').onclick = async () => {
      try {
        if (state.active.paused) await api.resume();
        else await api.pause();
        state.active = await api.getState();
        renderTopControls();
      } catch (err) {
        setStatus('Pause/resume failed: ' + cleanErr(err), true);
      }
    };
    $('#mtgStopBtn').onclick = async () => {
      const stoppingId = state.active.meetingId;
      state.stoppingId = stoppingId;
      setStatus('Stopping and finishing transcription…');
      $('#mtgStopBtn').disabled = true;
      try {
        await flushPendingEdits();
        await api.stop();
      } catch (err) {
        setStatus('Stop failed: ' + cleanErr(err), true);
      } finally {
        if (state.stoppingId === stoppingId) state.stoppingId = null;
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
      if (p) {
        startNewMeeting({
          title: p.title,
          app: p.app,
          participants: p.participants || [],
          calendarEventId: p.calendarEventId || '',
          calendarAccount: p.calendarAccount || '',
          detectedSessionKey: p.sessionKey
        });
      }
    };
    $('#mtgDetectDis').onclick = async () => {
      if (state.callEndedHint && state.active.active) {
        state.callEndedHint = null;
        renderTopControls();
        await api.keepRecording?.().catch(() => {});
        return;
      }
      const key = state.pendingPrompt?.sessionKey;
      state.pendingPrompt = null;
      renderTopControls();
      if (key) await api.dismissPrompt(key).catch(() => {});
    };

    // Search meetings list
    let searchT;
    $('#mtgSearch').oninput = e => {
      clearTimeout(searchT);
      state.query = e.target.value;
      searchT = setTimeout(refreshList, 180);
    };

    // Click meeting item / 2-click inline delete confirmation
    $('#mtgList').addEventListener('click', async e => {
      const del = e.target.closest('[data-del-mtg]');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.delMtg;
        if (confirmDeleteId !== id) {
          confirmDeleteId = id;
          clearTimeout(confirmDeleteTimer);
          confirmDeleteTimer = setTimeout(() => {
            if (confirmDeleteId === id) {
              confirmDeleteId = null;
              renderList();
            }
          }, 3000);
          renderList();
          return;
        }
        clearConfirmDelete();
        // Cancel armed save timers for the deleted meeting
        if (pendingTitleSave && pendingTitleSave.id === id) {
          clearTimeout(titleSaveTimer);
          titleSaveTimer = null;
          pendingTitleSave = null;
        }
        if (pendingNotesSave && pendingNotesSave.id === id) {
          clearTimeout(notesSaveTimer);
          notesSaveTimer = null;
          pendingNotesSave = null;
        }
        try {
          await api.delete(id);
          await refreshList();
          if (state.selectedId === id) {
            openSeq++;
            state.renamingSpeakerId = null;
            state.speakerFilter = 'all';
            state.transcriptQuery = '';
            const nextId = state.list.length > 0 ? state.list[0].id : null;
            if (nextId) {
              await openMeeting(nextId);
            } else {
              state.selectedId = null;
              state.meeting = null;
              renderDetailShell();
            }
          }
        } catch (err) {
          setStatus('Delete failed: ' + cleanErr(err), true);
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
          if (state.selectedId === job.id && state.meeting) {
            state.meeting.title = updated.title;
            state.meeting.hasCustomTitle = updated.hasCustomTitle;
          }
          await refreshList();
        } catch (err) {
          const msg = cleanErr(err);
          if (!/no longer exists|not found|ENOENT/i.test(msg)) {
            if (!pendingTitleSave) pendingTitleSave = job;
            setStatus('Could not save title: ' + msg, true);
          }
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
          if (state.selectedId === job.id && !pendingNotesSave) {
            $('#mtgNotesSaved').textContent = 'Saved';
          }
        } catch (err) {
          const msg = cleanErr(err);
          if (!/no longer exists|not found|ENOENT/i.test(msg)) {
            if (!pendingNotesSave) pendingNotesSave = job;
            if (state.selectedId === job.id) $('#mtgNotesSaved').textContent = 'Save failed';
            setStatus('Could not save notes: ' + msg, true);
          }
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
      try {
        await flushPendingEdits();
        const next = [...new Set([...(state.meeting?.participants || []), name])];
        const updated = await api.updateMeta(targetId, { participants: next });
        if (state.selectedId === targetId) {
          state.meeting = updated;
          renderDetailShell();
        }
      } catch (err) {
        setStatus('Could not add participant: ' + cleanErr(err), true);
      }
    });
    $('#mtgPartList').addEventListener('click', async e => {
      const rm = e.target.closest('[data-rm-part]');
      if (!rm || !state.meeting) return;
      const targetId = state.meeting.id;
      const target = rm.dataset.rmPart;
      try {
        await flushPendingEdits();
        const next = (state.meeting?.participants || []).filter(p => p !== target);
        const updated = await api.updateMeta(targetId, { participants: next });
        if (state.selectedId === targetId) {
          state.meeting = updated;
          renderDetailShell();
        }
      } catch (err) {
        setStatus('Could not remove participant: ' + cleanErr(err), true);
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
      state.summaryError = null;
      state.leftTab = 'summary';
      renderLeftPane();
      try {
        const tpl = $('#mtgSumTpl')?.value || 'executive';
        const updated = await api.summarize(targetId, { template: tpl });
        if (updated && state.selectedId === targetId) state.meeting = updated;
        await refreshList();
      } catch (err) {
        const msg = cleanErr(err);
        state.summaryError = msg;
        setStatus('Summary failed: ' + msg, true);
      } finally {
        state.summarizing = false;
        renderDetailShell();
      }
    };

    $('#mtgSummaryBody').addEventListener('change', async e => {
      const idx = e.target.dataset?.actIdx;
      if (idx === undefined || !state.meeting) return;
      const targetId = state.meeting.id;
      try {
        const updated = await api.toggleAction(targetId, Number(idx), e.target.checked);
        if (state.selectedId === targetId) {
          state.meeting = updated;
          renderLeftPane();
        }
      } catch (err) {
        setStatus('Could not update action item: ' + cleanErr(err), true);
      }
    });

    // Clickable timestamps & Open Settings inline link inside detail pane
    $('#mtgDetail').addEventListener('click', e => {
      const tsBtn = e.target.closest('[data-jump-sec]');
      if (tsBtn) {
        jumpToTimestamp(Number(tsBtn.dataset.jumpSec));
        return;
      }
      const setBtn = e.target.closest('[data-open-settings]');
      if (setBtn) {
        document.querySelector('[data-v=settings]')?.click();
      }
    });

    // Ask This Meeting
    const submitQuestion = async q => {
      if (!state.meeting || !q.trim() || state.asking) return;
      const targetId = state.meeting.id;
      await flushPendingEdits();
      state.asking = true;
      state.askError = null;
      renderLeftPane();
      try {
        const res = await api.ask(targetId, q.trim());
        if (res?.meeting && state.selectedId === targetId) {
          state.meeting = res.meeting;
          $('#mtgAskInp').value = '';
        }
      } catch (err) {
        const msg = cleanErr(err);
        state.askError = msg;
        setStatus('Ask failed: ' + msg, true);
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

    // Export & Copy buttons (capture button ref BEFORE await; store origLabel once to prevent "Copied!" lock)
    const flashBtn = (btn, label) => {
      if (!btn) return;
      if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
      const prev = flashTimers.get(btn);
      if (prev) clearTimeout(prev);
      btn.textContent = label;
      flashTimers.set(btn, setTimeout(() => {
        btn.textContent = btn.dataset.origLabel;
        flashTimers.delete(btn);
      }, 1400));
    };
    const copyMode = async (btn, mode) => {
      if (!state.meeting) return;
      try {
        const md = await api.exportText(state.meeting.id, mode);
        if (api.copyClipboard) api.copyClipboard(md);
        else await navigator.clipboard.writeText(md);
        flashBtn(btn, 'Copied!');
      } catch (err) {
        setStatus('Copy failed: ' + cleanErr(err), true);
      }
    };
    $('#mtgCopySumBtn').onclick = e => copyMode(e.currentTarget, 'summary');
    const copyTrBtn = $('#mtgCopyTrBtn');
    if (copyTrBtn) copyTrBtn.onclick = e => copyMode(e.currentTarget, 'transcript');
    $('#mtgCopyMdBtn').onclick = e => copyMode(e.currentTarget, 'full');
    $('#mtgExportBtn').onclick = async e => {
      if (!state.meeting) return;
      const btn = e.currentTarget;
      try {
        const res = await api.exportFile(state.meeting.id);
        if (!res.canceled) flashBtn(btn, 'Exported!');
      } catch (err) {
        setStatus('Export failed: ' + cleanErr(err), true);
      }
    };

    const closeRenameBar = (restoreFocus = false) => {
      const prevSpId = state.renamingSpeakerId;
      const returnEl = renameReturnFocus;
      state.renamingSpeakerId = null;
      renameReturnFocus = null;
      renderSpeakerBar();
      if (restoreFocus) {
        if (returnEl && document.contains(returnEl)) {
          returnEl.focus();
        } else if (prevSpId) {
          const fallback = document.querySelector(`#mtgSpeakerBar [data-sp-rename="${CSS.escape(prevSpId)}"]`);
          if (fallback) fallback.focus();
        }
      }
    };

    const openRenameBar = (spId, triggerEl) => {
      renameReturnFocus = triggerEl || document.activeElement;
      state.renamingSpeakerId = spId;
      renderSpeakerBar();
      setTimeout(() => { $('#mtgRenameInp')?.focus(); $('#mtgRenameInp')?.select(); }, 20);
    };

    // Speaker bar filter & inline rename
    $('#mtgSpeakerBar').addEventListener('click', e => {
      const ren = e.target.closest('[data-sp-rename]');
      if (ren) {
        e.stopPropagation();
        openRenameBar(ren.dataset.spRename, ren);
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
        openRenameBar(spBtn.dataset.spRename, spBtn);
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
      try {
        const updated = await api.reassignSegment(targetId, segId, e.target.value);
        if (state.selectedId === targetId) {
          state.meeting = updated;
          renderSpeakerBar();
          renderTranscript();
        }
      } catch (err) {
        setStatus('Reassign failed: ' + cleanErr(err), true);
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
      try {
        const updated = await api.renameSpeaker(targetId, spId, name);
        if (state.selectedId === targetId) {
          state.meeting = updated;
          closeRenameBar(true);
          renderDetailShell();
        }
        refreshList();
      } catch (err) {
        setStatus('Rename failed: ' + cleanErr(err), true);
      }
    };
    $('#mtgRenameSave').onclick = commitRename;
    $('#mtgRenameInp').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
    });
    $('#mtgRenameBar').addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); closeRenameBar(true); }
    });
    $('#mtgRenameCancel').onclick = () => closeRenameBar(true);

    $('#mtgMergeBtn').onclick = async () => {
      const srcId = state.renamingSpeakerId;
      const dstId = $('#mtgMergeSel').value;
      if (!state.meeting || !srcId || !dstId) return;
      const targetId = state.meeting.id;
      try {
        const updated = await api.mergeSpeakers(targetId, srcId, dstId);
        if (state.selectedId === targetId) {
          state.meeting = updated;
          if (state.speakerFilter === srcId) state.speakerFilter = 'all';
          closeRenameBar(true);
          renderDetailShell();
        }
        refreshList();
      } catch (err) {
        setStatus('Merge failed: ' + cleanErr(err), true);
      }
    };

    // Unify / translate transcript into one language button
    const trBtn = $('#mtgTranslateBtn');
    if (trBtn) {
      trBtn.onclick = async e => {
        if (!state.meeting || state.translating) return;
        const targetId = state.meeting.id;
        state.translating = true;
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Translating…';
        try {
          const cfg = window.__voxaBridge?.getState()?.cfg || {};
          const explicit = cfg.meetingOutputLang && cfg.meetingOutputLang !== 'original' ? cfg.meetingOutputLang : 'auto';
          const res = await api.unifyLanguage(targetId, explicit);
          if (res?.meeting && state.selectedId === targetId) {
            state.meeting = res.meeting;
            renderDetailShell();
          }
          setStatus(res?.translatedCount > 0
            ? `Unified ${res.translatedCount} line${res.translatedCount === 1 ? '' : 's'} into ${String(res.targetLang || '').toUpperCase()}.`
            : 'Transcript is already in a single language.');
        } catch (err) {
          setStatus('Translation failed: ' + cleanErr(err), true);
        } finally {
          state.translating = false;
          btn.disabled = false;
          btn.textContent = '🌐 Unify Language';
        }
      };
    }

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
        setStatus('Speaker ID failed: ' + cleanErr(err), true);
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
        if (state.stoppingId === ev.meeting.id) state.stoppingId = null;
        renderTopControls();
        if (seq === openSeq) {
          state.selectedId = ev.meeting.id;
          state.meeting = ev.meeting;
          state.leftTab = 'notes';
          resetMeetingViewState();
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
          renderMetaLine(state.meeting, state.active.elapsedSec || state.meeting.durationSec);
        }
        return;
      }

      if (ev.type === 'speakers_updated') {
        if (state.meeting && state.meeting.id === ev.meetingId) {
          state.meeting.speakers = ev.speakers;
          renderSpeakerBar();
          renderTranscript();
        }
        refreshVoiceprints();
        return;
      }

      if (ev.type === 'finishing') {
        setStatus(ev.pendingChunks > 0 ? `Finishing ${ev.pendingChunks} remaining audio chunk(s)…` : 'Finalizing transcript…');
        return;
      }

      if (ev.type === 'summarizing') {
        state.active = await api.getState();
        if (state.stoppingId === ev.meetingId) state.stoppingId = null;
        renderTopControls();
        if (state.meeting && state.meeting.id === ev.meetingId) {
          state.meeting.status = 'summarizing';
          state.summaryError = null;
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
        if (!ev.meeting || state.stoppingId === ev.meeting.id) state.stoppingId = null;
        renderTopControls();
        if (ev.meeting) {
          if (state.selectedId === ev.meeting.id || !state.selectedId) {
            state.selectedId = ev.meeting.id;
            state.meeting = ev.meeting;
            if (ev.meeting.summary) state.leftTab = 'summary';
            renderDetailShell();
            syncMeetingAudioPlayer(ev.meeting);
          }
        }
        if (ev.error) {
          setStatus('Stop warning: ' + cleanErr(ev.error), true);
          if (ev.saveError && ev.meeting && state.selectedId === ev.meeting.id && $('#mtgNotesSaved')) {
            $('#mtgNotesSaved').textContent = 'Save failed';
          }
        } else {
          setStatus('');
        }
        await refreshList();
        return;
      }

      if (ev.type === 'meeting_updated') {
        if (state.meeting && ev.meeting && state.meeting.id === ev.meeting.id) {
          const prev = state.meeting;
          const prevSegs = prev.segments || [];
          const nextSegs = ev.meeting.segments || [];
          const sameSegs = prevSegs.length === nextSegs.length &&
            prevSegs.every((s, i) => s.id === nextSegs[i].id && s.text === nextSegs[i].text && s.speakerId === nextSegs[i].speakerId && s.translatedTo === nextSegs[i].translatedTo);
          const sameTranscript = sameSegs &&
            JSON.stringify(prev.speakers || {}) === JSON.stringify(ev.meeting.speakers || {});
          state.meeting = ev.meeting;
          if (sameTranscript) {
            // Update header, participants, notes, and summary without rebuilding transcript (preserves scroll/selection)
            renderDetailHeaderAndLeft();
          } else {
            renderDetailShell();
          }
        }
        refreshList();
      }

      if (ev.type === 'calendar_updated') {
        state.calAccounts = Array.isArray(ev.accounts) ? ev.accounts : state.calAccounts;
        state.upcoming = Array.isArray(ev.upcoming) ? ev.upcoming : state.upcoming;
        renderUpcoming();
        renderCalendarAccounts();
      }
    });
  }

  /* ---------- Multi-Account Calendar UI ---------- */

  const CAL_PROVIDER_LABELS = {
    ics: 'ICS URL',
    google: 'Google',
    microsoft: 'Microsoft 365',
    caldav: 'CalDAV',
    outlook_local: 'Outlook Desktop'
  };

  function fmtUpcomingTime(ev) {
    const now = Date.now();
    if (ev.allDay) return 'All day';
    if (ev.isLive) return '● Now';
    const diffMin = Math.round((ev.startMs - now) / 60000);
    if (diffMin > 0 && diffMin < 60) return `In ${diffMin}m`;
    const d = new Date(ev.startMs);
    const today = new Date();
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    const timeStr = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return sameDay ? timeStr : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${timeStr}`;
  }

  function renderUpcoming() {
    const wrap = $('#mtgUpcomingWrap');
    const list = $('#mtgUpcomingList');
    if (!wrap || !list) return;
    if (!state.calAccounts.length && !state.upcoming.length) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'grid';
    const items = state.upcoming.slice(0, 6);
    if (!items.length) {
      list.innerHTML = '<div class="mute small" style="font-size:12px;padding:2px">No upcoming meetings in the next 48h.</div>';
      return;
    }
    list.innerHTML = items.map(ev => {
      const attTxt = ev.participants?.length ? ` · ${ev.participants.length} guest${ev.participants.length === 1 ? '' : 's'}` : '';
      const joinBtn = ev.joinUrl
        ? `<button type="button" class="mtg-btn primary sm" data-up-join="${esc(ev.id)}" title="Open meeting link and start recording">↗ Join &amp; Record</button>`
        : '';
      return `
        <div class="mtg-up-item ${ev.isLive ? 'live' : ''}">
          <div class="mtg-up-top">
            <span class="mtg-up-dot" style="background:${safeColor(ev.accountColor)}"></span>
            <span class="mtg-up-time">${esc(fmtUpcomingTime(ev))}</span>
            <span>${esc(ev.appHint || ev.accountLabel)}${esc(attTxt)}</span>
          </div>
          <div class="mtg-up-title" title="${esc(ev.title)}">${esc(ev.title)}</div>
          <div class="mtg-up-acts">
            ${joinBtn}
            <button type="button" class="mtg-btn sm" data-up-rec="${esc(ev.id)}">● Record</button>
            <button type="button" class="mtg-btn sm" data-up-brief="${esc(ev.id)}" title="Pre-meeting brief from related past meetings">📋 Brief</button>
          </div>
        </div>`;
    }).join('');
  }

  function setCalFormMsg(msg, isError = false) {
    const el = $('#calFormMsg');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('err', Boolean(isError && msg));
  }

  function updateCalProviderFields() {
    const prov = $('#calProvider')?.value || 'ics';
    const show = (sel, on) => { const el = $(sel); if (el) el.style.display = on ? 'grid' : 'none'; };
    show('#calFieldsIcs', prov === 'ics');
    show('#calFieldsOAuth', prov === 'google' || prov === 'microsoft');
    show('#calFieldsCalDav', prov === 'caldav');
    show('#calFieldsOutlook', prov === 'outlook_local');
    const gSec = $('#calGoogleSecretWrap');
    if (gSec) gSec.style.display = prov === 'google' ? 'grid' : 'none';
    const msTen = $('#calMsTenantWrap');
    if (msTen) msTen.style.display = prov === 'microsoft' ? 'grid' : 'none';
    const addBtn = $('#calAddBtn');
    if (addBtn && !state.calBusy) {
      if (prov === 'google') addBtn.textContent = 'Connect Google Account';
      else if (prov === 'microsoft') addBtn.textContent = 'Connect Microsoft 365 Account';
      else if (prov === 'caldav') addBtn.textContent = 'Connect CalDAV Account';
      else if (prov === 'outlook_local') addBtn.textContent = 'Connect Local Outlook';
      else addBtn.textContent = '+ Add ICS Calendar';
    }
  }

  function renderCalendarAccounts() {
    const box = $('#calAccList');
    if (!box) return;
    if (!state.calAccounts.length) {
      box.innerHTML = '<div class="empty" style="padding:14px;font-size:13px">No calendar accounts connected yet. Add one below to see upcoming meetings and auto-populate titles &amp; speakers.</div>';
      return;
    }
    box.innerHTML = state.calAccounts.map(acc => {
      const provLabel = CAL_PROVIDER_LABELS[acc.provider] || acc.provider;
      const detail = acc.email || acc.maskedUrl || acc.username || acc.serverUrl || '';
      const syncInfo = acc.lastSyncAt
        ? `Synced · ${acc.eventCount} upcoming`
        : 'Not synced yet';
      const isConfirm = state.calConfirmRemoveId === acc.id;
      const subcals = (acc.calendars || []).length > 1
        ? `<div class="cal-subcals">${acc.calendars.map(c => `
            <label class="cal-subcal-chip">
              <input type="checkbox" data-cal-sub="${esc(acc.id)}" data-cal-sub-id="${esc(c.id)}" ${c.selected ? 'checked' : ''}>
              <span>${esc(c.name)}</span>
            </label>`).join('')}</div>`
        : '';
      const reconnBtn = (acc.provider === 'google' || acc.provider === 'microsoft')
        ? `<button type="button" class="mtg-btn sm" data-cal-reconn="${esc(acc.id)}">Reconnect</button>`
        : '';
      return `
        <div class="cal-acc-card">
          <div class="cal-acc-head">
            <div class="cal-acc-id">
              <span class="mtg-up-dot" style="background:${safeColor(acc.color)}"></span>
              <span class="cal-acc-name">${esc(acc.label)}</span>
              <span class="mtg-badge">${esc(provLabel)}</span>
            </div>
            <div class="cal-acc-acts">
              <button type="button" class="mtg-btn sm" data-cal-sync="${esc(acc.id)}">↻ Sync</button>
              ${reconnBtn}
              <button type="button" class="mtg-btn sm${isConfirm ? ' danger' : ''}" data-cal-rm="${esc(acc.id)}">${isConfirm ? 'Confirm remove?' : 'Remove'}</button>
            </div>
          </div>
          <div class="cal-acc-meta">
            ${detail ? `<span>${esc(detail)}</span><span>·</span>` : ''}
            <span>${esc(syncInfo)}</span>
          </div>
          ${acc.lastError ? `<div class="cal-acc-err">${esc(acc.lastError)}</div>` : ''}
          <div class="cal-acc-togs">
            <label><input type="checkbox" data-cal-tog="${esc(acc.id)}" data-cal-field="enabled" ${acc.enabled ? 'checked' : ''}>Enabled</label>
            <label><input type="checkbox" data-cal-tog="${esc(acc.id)}" data-cal-field="autoMatch" ${acc.autoMatch ? 'checked' : ''}>Auto-match title &amp; attendees</label>
            <label><input type="checkbox" data-cal-tog="${esc(acc.id)}" data-cal-field="promptAtStart" ${acc.promptAtStart ? 'checked' : ''}>Prompt at start</label>
          </div>
          ${subcals}
        </div>`;
    }).join('');
  }

  async function refreshCalendars() {
    if (!api.calendar) return;
    try {
      const [accounts, upcoming] = await Promise.all([
        api.calendar.listAccounts(),
        api.calendar.getUpcoming()
      ]);
      state.calAccounts = Array.isArray(accounts) ? accounts : [];
      state.upcoming = Array.isArray(upcoming) ? upcoming : [];
      renderUpcoming();
      renderCalendarAccounts();
    } catch {}
  }

  function wireCalendarEvents() {
    if (!api.calendar) return;

    const upList = $('#mtgUpcomingList');
    if (upList) {
      upList.addEventListener('click', async e => {
        const briefBtn = e.target.closest('[data-up-brief]');
        if (briefBtn) {
          const ev = state.upcoming.find(x => x.id === briefBtn.dataset.upBrief);
          if (ev) openPreMeetingBrief(ev);
          return;
        }
        const recBtn = e.target.closest('[data-up-rec]');
        const joinBtn = e.target.closest('[data-up-join]');
        const targetId = recBtn?.dataset.upRec || joinBtn?.dataset.upJoin;
        if (!targetId) return;
        const ev = state.upcoming.find(x => x.id === targetId);
        if (!ev) return;
        if (joinBtn && ev.joinUrl) {
          api.calendar.openJoinUrl(ev.joinUrl).catch(err => setStatus('Could not open meeting link: ' + cleanErr(err), true));
        }
        startNewMeeting({
          title: ev.title,
          app: ev.appHint || '',
          participants: ev.participants || [],
          calendarEventId: ev.id,
          calendarAccount: ev.accountLabel || ''
        });
      });
    }

    const upSync = $('#mtgUpSyncBtn');
    if (upSync) {
      upSync.onclick = async () => {
        upSync.disabled = true;
        try { await api.calendar.syncAll(); }
        catch (err) { setStatus('Calendar sync failed: ' + cleanErr(err), true); }
        finally { upSync.disabled = false; }
      };
    }
    const upCfg = $('#mtgUpCfgBtn');
    if (upCfg) {
      upCfg.onclick = () => {
        document.querySelector('[data-v=settings]')?.click();
        $('#calAccList')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      };
    }

    const provSel = $('#calProvider');
    if (provSel) provSel.onchange = updateCalProviderFields;
    updateCalProviderFields();

    const addCard = $('#calAddCard');
    if (addCard) {
      addCard.addEventListener('click', e => {
        const pre = e.target.closest('[data-caldav-preset]');
        if (!pre) return;
        const kind = pre.dataset.caldavPreset;
        const urlEl = $('#calDavUrl');
        const lblEl = $('#calLabel');
        if (kind === 'icloud') {
          if (urlEl) urlEl.value = 'https://caldav.icloud.com';
          if (lblEl && !lblEl.value.trim()) lblEl.value = 'Apple iCloud';
        } else if (kind === 'fastmail') {
          if (urlEl) urlEl.value = 'https://caldav.fastmail.com';
          if (lblEl && !lblEl.value.trim()) lblEl.value = 'Fastmail';
        } else if (kind === 'nextcloud') {
          if (urlEl) urlEl.value = 'https://your-server.example/remote.php/dav/';
          if (lblEl && !lblEl.value.trim()) lblEl.value = 'Nextcloud';
        }
      });
    }

    const syncAllBtn = $('#calSyncAllBtn');
    if (syncAllBtn) {
      syncAllBtn.onclick = async () => {
        syncAllBtn.disabled = true;
        setCalFormMsg('Syncing calendars…');
        try {
          await api.calendar.syncAll();
          setCalFormMsg('Calendars synced.');
        } catch (err) {
          setCalFormMsg('Sync failed: ' + cleanErr(err), true);
        } finally {
          syncAllBtn.disabled = false;
        }
      };
    }

    const cancelOAuthBtn = $('#calCancelOAuthBtn');
    if (cancelOAuthBtn) {
      cancelOAuthBtn.onclick = () => api.calendar.cancelOAuth().catch(() => {});
    }

    const addBtn = $('#calAddBtn');
    if (addBtn) {
      addBtn.onclick = async () => {
        if (state.calBusy) return;
        const provider = $('#calProvider')?.value || 'ics';
        const payload = {
          provider,
          label: $('#calLabel')?.value?.trim() || '',
          autoMatch: $('#calAutoMatch')?.checked !== false,
          promptAtStart: Boolean($('#calPromptStart')?.checked)
        };
        if (provider === 'ics') {
          payload.icsUrl = $('#calIcsUrl')?.value?.trim() || '';
          payload.email = $('#calIcsEmail')?.value?.trim() || '';
        } else if (provider === 'google' || provider === 'microsoft') {
          payload.clientId = $('#calClientId')?.value?.trim() || '';
          payload.clientSecret = $('#calClientSecret')?.value?.trim() || '';
          payload.tenant = $('#calMsTenant')?.value?.trim() || 'common';
        } else if (provider === 'caldav') {
          payload.serverUrl = $('#calDavUrl')?.value?.trim() || '';
          payload.username = $('#calDavUser')?.value?.trim() || '';
          payload.password = $('#calDavPass')?.value || '';
        }

        state.calBusy = true;
        addBtn.disabled = true;
        const isOAuth = provider === 'google' || provider === 'microsoft';
        if (cancelOAuthBtn) cancelOAuthBtn.style.display = isOAuth ? 'inline-flex' : 'none';
        setCalFormMsg(isOAuth ? 'Finish sign-in in your browser…' : 'Connecting and syncing calendar…');
        try {
          await api.calendar.addAccount(payload);
          if ($('#calLabel')) $('#calLabel').value = '';
          if ($('#calIcsUrl')) $('#calIcsUrl').value = '';
          if ($('#calDavPass')) $('#calDavPass').value = '';
          if ($('#calClientSecret')) $('#calClientSecret').value = '';
          setCalFormMsg('Calendar connected and synced.');
          await refreshCalendars();
        } catch (err) {
          setCalFormMsg(cleanErr(err), true);
        } finally {
          state.calBusy = false;
          addBtn.disabled = false;
          if (cancelOAuthBtn) cancelOAuthBtn.style.display = 'none';
          updateCalProviderFields();
        }
      };
    }

    const accList = $('#calAccList');
    if (accList) {
      accList.addEventListener('click', async e => {
        const syncBtn = e.target.closest('[data-cal-sync]');
        if (syncBtn) {
          const id = syncBtn.dataset.calSync;
          syncBtn.disabled = true;
          try { await api.calendar.syncAccount(id); }
          catch (err) { setCalFormMsg(cleanErr(err), true); }
          finally { syncBtn.disabled = false; }
          return;
        }
        const reconnBtn = e.target.closest('[data-cal-reconn]');
        if (reconnBtn) {
          const id = reconnBtn.dataset.calReconn;
          const acc = state.calAccounts.find(a => a.id === id);
          if (!acc) return;
          setCalFormMsg('Finish re-authentication in your browser…');
          if (cancelOAuthBtn) cancelOAuthBtn.style.display = 'inline-flex';
          try {
            await api.calendar.addAccount({ provider: acc.provider, existingAccountId: acc.id, clientId: acc.clientId, tenant: acc.tenant });
            setCalFormMsg('Account reconnected.');
            await refreshCalendars();
          } catch (err) {
            setCalFormMsg(cleanErr(err), true);
          } finally {
            if (cancelOAuthBtn) cancelOAuthBtn.style.display = 'none';
          }
          return;
        }
        const rmBtn = e.target.closest('[data-cal-rm]');
        if (rmBtn) {
          const id = rmBtn.dataset.calRm;
          if (state.calConfirmRemoveId !== id) {
            state.calConfirmRemoveId = id;
            clearTimeout(calConfirmRemoveTimer);
            renderCalendarAccounts();
            calConfirmRemoveTimer = setTimeout(() => {
              if (state.calConfirmRemoveId === id) {
                state.calConfirmRemoveId = null;
                calConfirmRemoveTimer = null;
                renderCalendarAccounts();
              }
            }, 3000);
            return;
          }
          state.calConfirmRemoveId = null;
          clearTimeout(calConfirmRemoveTimer);
          calConfirmRemoveTimer = null;
          try {
            await api.calendar.removeAccount(id);
            await refreshCalendars();
          } catch (err) {
            setCalFormMsg(cleanErr(err), true);
          }
        }
      });

      accList.addEventListener('change', async e => {
        const tog = e.target.closest('[data-cal-tog]');
        if (tog) {
          const id = tog.dataset.calTog;
          const field = tog.dataset.calField;
          try {
            await api.calendar.updateAccount(id, { [field]: tog.checked });
          } catch (err) {
            setCalFormMsg(cleanErr(err), true);
            await refreshCalendars();
          }
          return;
        }
        const sub = e.target.closest('[data-cal-sub]');
        if (sub) {
          const id = sub.dataset.calSub;
          const checked = [...accList.querySelectorAll(`[data-cal-sub="${CSS.escape(id)}"]:checked`)]
            .map(el => el.dataset.calSubId);
          try {
            await api.calendar.updateAccount(id, { selectedCalendarIds: checked });
          } catch (err) {
            setCalFormMsg(cleanErr(err), true);
            await refreshCalendars();
          }
        }
      });
    }
  }

  /* ---------- Boot ---------- */

  async function init() {
    wireDomEvents();
    wireCalendarEvents();
    wireWisprExtras();
    subscribeEvents();

    window.__voxaOnConfigLoaded = () => {
      configLoaded = true;
      bindMeetingSettings();
    };
    if (window.__voxaConfigLoaded) {
      configLoaded = true;
      bindMeetingSettings();
    } else {
      // Bind UI controls without syncing default un-loaded config to main until boot2 finishes
      bindMeetingSettings();
    }

    state.active = await api.getState().catch(() => state.active);
    state.pendingPrompt = state.active.pendingPrompt || null;
    renderTopControls();
    await refreshList();
    refreshCalendars();
    refreshVoiceprints();
    refreshMcpCard();
    refreshScratchpad();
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

  /* ---------- Cross-Meeting Ask, Global Actions, Catch-Up, Pre-Brief, Audio, Import, Voiceprints, Scratchpad, MCP ---------- */

  async function syncMeetingAudioPlayer(m) {
    const bar = $('#mtgAudioBar');
    const el = $('#mtgAudioEl');
    if (!bar || !el) return;
    if (!m || !m.audioFile || !api.getAudioPath) {
      bar.style.display = 'none';
      if (typeof el.removeAttribute === 'function') el.removeAttribute('src');
      else el.src = '';
      return;
    }
    try {
      const fp = await api.getAudioPath(m.id);
      if (fp && state.selectedId === m.id) {
        el.src = 'file:///' + fp.replace(/\\/g, '/');
        bar.style.display = 'block';
      } else {
        bar.style.display = 'none';
      }
    } catch {
      bar.style.display = 'none';
    }
  }

  function switchMeetingView(view) {
    state.mview = view;
    document.querySelectorAll('.mtg-mode-tab').forEach(btn => {
      const on = btn.dataset.mview === view;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const grid = $('#mtgMainGrid');
    const askAll = $('#mtgAskAllView');
    const acts = $('#mtgActionsView');
    if (grid) grid.style.display = view === 'meetings' ? 'grid' : 'none';
    if (askAll) askAll.style.display = view === 'askall' ? 'grid' : 'none';
    if (acts) acts.style.display = view === 'actions' ? 'grid' : 'none';
    if (view === 'actions') refreshGlobalActions();
    if (view === 'askall') renderAskAll();
  }

  function renderAskAll() {
    const list = $('#mtgAskAllList');
    if (!list) return;
    if (!state.askAllTurns.length) {
      list.innerHTML = '<div class="empty">Ask any question across your entire meeting history — summaries, decisions, notes, and transcripts.</div>';
      return;
    }
    list.innerHTML = state.askAllTurns.map(t => {
      const srcs = (t.sources || []).length
        ? `<div class="mtg-gact-meta" style="margin-top:6px"><span>Sources:</span>${t.sources.map(s => `<button type="button" class="mtg-src-link" data-jump-mtg="${esc(s.id)}">${esc(s.title)}</button>`).join('')}</div>`
        : '';
      return `
        <div class="mtg-qa-turn">
          <div class="mtg-qa-q">${esc(t.q)}</div>
          <div class="mtg-qa-a">${formatQaAnswer(t.a)}${srcs}</div>
        </div>`;
    }).join('');
    list.scrollTop = list.scrollHeight;
  }

  async function refreshGlobalActions() {
    if (!api.listActionItems) return;
    const onlyOpen = Boolean($('#mtgActOnlyOpen')?.checked);
    try {
      state.globalActions = await api.listActionItems({ onlyOpen });
    } catch {
      state.globalActions = [];
    }
    const box = $('#mtgGlobalActionsList');
    if (!box) return;
    if (!state.globalActions.length) {
      box.innerHTML = `<div class="empty">${onlyOpen ? 'No open action items across your meetings.' : 'No action items extracted yet.'}</div>`;
      return;
    }
    box.innerHTML = state.globalActions.map(a => `
      <div class="mtg-gact-row ${a.done ? 'done' : ''}">
        <input type="checkbox" data-gact-mid="${esc(a.meetingId)}" data-gact-idx="${a.index}" ${a.done ? 'checked' : ''} aria-label="${esc(a.task)}">
        <div class="mtg-gact-main">
          <div>${a.owner && a.owner !== 'Unassigned' ? `<span class="mtg-owner">${esc(a.owner)}</span> ` : ''}${esc(a.task)}${a.due ? ` <span class="mtg-due">(${esc(a.due)})</span>` : ''}</div>
          <div class="mtg-gact-meta">
            <button type="button" class="mtg-src-link" data-jump-mtg="${esc(a.meetingId)}">${esc(a.meetingTitle)}</button>
            <span>${esc(fmtDateShort(a.createdAt))}</span>
          </div>
        </div>
      </div>`).join('');
  }

  async function openPreMeetingBrief(ev) {
    if (!api.preBrief) return;
    const box = $('#mtgBriefBox');
    const titleEl = $('#mtgBriefTitle');
    const bodyEl = $('#mtgBriefBody');
    if (!box || !bodyEl) return;
    if (titleEl) titleEl.textContent = `📋 Pre-Meeting Brief · ${ev.title}`;
    bodyEl.innerHTML = '<span class="mute">Preparing brief from related past meetings…</span>';
    box.style.display = 'grid';
    try {
      const res = await api.preBrief(ev);
      let html = '';
      if (res.brief) {
        html += `<div style="margin-bottom:10px">${formatQaAnswer(res.brief)}</div>`;
      } else if (res.aiError) {
        html += `<div class="mtg-err-box" style="margin-bottom:8px">${esc(res.aiError)}</div>`;
      }
      if (res.openActionItems?.length) {
        html += `<div style="margin-bottom:8px"><strong>Open action items with these attendees:</strong><ul style="margin:4px 0 0;padding-left:18px">${res.openActionItems.map(a => `<li>${esc(a.owner)}: ${esc(a.task)} <button type="button" class="mtg-src-link" data-jump-mtg="${esc(a.meetingId)}">${esc(a.meetingTitle)}</button></li>`).join('')}</ul></div>`;
      }
      if (res.related?.length) {
        html += `<div><strong>Related past meetings:</strong> ${res.related.map(r => `<button type="button" class="mtg-src-link" data-jump-mtg="${esc(r.id)}">${esc(r.title)}</button>`).join(' ')}</div>`;
      }
      bodyEl.innerHTML = html || '<span class="mute">No prior meetings with these attendees or topic yet.</span>';
    } catch (err) {
      bodyEl.innerHTML = `<span class="err">${esc(cleanErr(err))}</span>`;
    }
  }

  async function refreshVoiceprints() {
    if (!api.listVoiceprints) return;
    const box = $('#vpList');
    if (!box) return;
    try {
      state.voiceprints = await api.listVoiceprints();
    } catch {
      state.voiceprints = [];
    }
    if (!state.voiceprints.length) {
      box.innerHTML = '<span class="mute small">No saved voice profiles yet. Rename any remote speaker in a meeting to enrol their voice automatically.</span>';
      return;
    }
    box.innerHTML = state.voiceprints.map(vp => `
      <span class="vp-chip">
        <span>${esc(vp.name)}</span>
        <span class="mute" style="font-size:11px">(${Math.round(vp.samples || 1)} sample${Math.round(vp.samples || 1) === 1 ? '' : 's'})</span>
        <button type="button" data-vp-del="${esc(vp.id)}" title="Delete voice profile" aria-label="Delete voice profile ${esc(vp.name)}">✕</button>
      </span>`).join('');
  }

  async function refreshMcpCard() {
    if (!api.getMcpConfig) return;
    const pre = $('#mcpJsonPre');
    const lbl = $('#mcpPathLbl');
    if (!pre) return;
    try {
      state.mcpConfig = await api.getMcpConfig();
      pre.textContent = state.mcpConfig.configJson || '';
      if (lbl) lbl.textContent = state.mcpConfig.scriptPath || '';
    } catch {}
  }

  async function refreshScratchpad() {
    if (!api.scratchpad) return;
    const q = $('#spSearch')?.value || '';
    try {
      state.scratchNotes = await api.scratchpad.list(q);
    } catch {
      state.scratchNotes = [];
    }
    const list = $('#spList');
    if (!list) return;
    if (!state.scratchNotes.length) {
      list.innerHTML = `<div class="empty">${q ? 'No matching notes.' : 'No voice scratchpad notes yet. Click Record Voice Note above to capture a thought.'}</div>`;
      return;
    }
    list.innerHTML = state.scratchNotes.map(n => `
      <div class="sp-card">
        <div class="sp-card-head">
          <strong>${esc(n.title)}</strong>
          <div class="mtg-header-acts">
            <span class="mute small" style="font-size:12px">${esc(fmtDateShort(n.updatedAt || n.createdAt))}</span>
            <button type="button" class="mtg-btn sm" data-sp-copy="${esc(n.id)}">Copy</button>
            <button type="button" class="mtg-btn sm" data-sp-del="${esc(n.id)}" aria-label="Delete note">✕</button>
          </div>
        </div>
        <p class="sp-card-txt">${esc(n.text)}</p>
      </div>`).join('');
  }

  function wireWisprExtras() {
    // Mode tabs (Meetings / Ask All / Action Items)
    document.querySelectorAll('.mtg-mode-tab').forEach(btn => {
      btn.onclick = () => switchMeetingView(btn.dataset.mview);
    });

    // Clickable meeting source links across Ask All, Global Actions, and Pre-Brief
    $('#v-meetings')?.addEventListener('click', e => {
      const jump = e.target.closest('[data-jump-mtg]');
      if (jump) {
        switchMeetingView('meetings');
        openMeeting(jump.dataset.jumpMtg);
      }
    });

    // Import Recording / Transcript button
    const impBtn = $('#mtgImportBtn');
    if (impBtn && api.importDialog) {
      impBtn.onclick = async () => {
        impBtn.disabled = true;
        setStatus('Importing file…');
        try {
          const res = await api.importDialog();
          if (!res.canceled && res.meeting) {
            await refreshList();
            switchMeetingView('meetings');
            await openMeeting(res.meeting.id);
            setStatus(`Imported "${res.meeting.title}" (${res.meeting.segments.length} lines).`);
          } else {
            setStatus('');
          }
        } catch (err) {
          setStatus('Import failed: ' + cleanErr(err), true);
        } finally {
          impBtn.disabled = false;
        }
      };
    }

    // Live Catch-Up button
    const cuBtn = $('#mtgCatchUpBtn');
    const cuBox = $('#mtgCatchUpBox');
    if (cuBtn && api.catchUp) {
      cuBtn.onclick = async () => {
        const id = state.active.meetingId || state.meeting?.id;
        if (!id) return;
        cuBtn.disabled = true;
        cuBtn.textContent = 'Catching up…';
        try {
          const res = await api.catchUp(id, 300);
          if ($('#mtgCatchUpBody')) $('#mtgCatchUpBody').innerHTML = formatQaAnswer(res.recap || '');
          if (cuBox) cuBox.style.display = 'grid';
        } catch (err) {
          setStatus('Catch-up failed: ' + cleanErr(err), true);
        } finally {
          cuBtn.disabled = false;
          cuBtn.textContent = '⚡ Catch Me Up';
        }
      };
    }
    $('#mtgCatchUpClose')?.addEventListener('click', () => { if (cuBox) cuBox.style.display = 'none'; });
    $('#mtgCatchUpBody')?.addEventListener('click', e => {
      const tsBtn = e.target.closest('[data-jump-sec]');
      if (tsBtn) jumpToTimestamp(Number(tsBtn.dataset.jumpSec));
    });
    $('#mtgBriefClose')?.addEventListener('click', () => { const b = $('#mtgBriefBox'); if (b) b.style.display = 'none'; });

    // Follow-Up Email Draft button (copy-only, never sent)
    const emBtn = $('#mtgEmailBtn');
    const emBox = $('#mtgEmailBox');
    if (emBtn && api.draftEmail) {
      emBtn.onclick = async () => {
        if (!state.meeting) return;
        const targetId = state.meeting.id;
        emBtn.disabled = true;
        emBtn.textContent = 'Drafting…';
        try {
          const res = await api.draftEmail(targetId);
          if ($('#mtgEmailTxt')) $('#mtgEmailTxt').value = res.email || '';
          if (emBox) emBox.style.display = 'grid';
        } catch (err) {
          setStatus('Follow-up draft failed: ' + cleanErr(err), true);
        } finally {
          emBtn.disabled = false;
          emBtn.textContent = '✉ Follow-Up';
        }
      };
    }
    $('#mtgEmailCopyBtn')?.addEventListener('click', e => {
      const txt = $('#mtgEmailTxt')?.value || '';
      if (!txt) return;
      if (api.copyClipboard) api.copyClipboard(txt);
      else navigator.clipboard.writeText(txt).catch(() => {});
      const btn = e.currentTarget;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy Draft'; }, 1400);
    });
    $('#mtgEmailCloseBtn')?.addEventListener('click', () => { if (emBox) emBox.style.display = 'none'; });

    // Cross-Meeting Ask All
    const submitAskAll = async q => {
      const clean = String(q || '').trim();
      if (!clean || state.askAllBusy || !api.askAll) return;
      state.askAllBusy = true;
      const btn = $('#mtgAskAllBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Searching…'; }
      try {
        const res = await api.askAll(clean);
        state.askAllTurns.push({ q: clean, a: res.answer || '', sources: res.sources || [] });
        if ($('#mtgAskAllInp')) $('#mtgAskAllInp').value = '';
        renderAskAll();
      } catch (err) {
        setStatus('Ask All failed: ' + cleanErr(err), true);
      } finally {
        state.askAllBusy = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Ask All'; }
      }
    };
    const askAllForm = $('#mtgAskAllForm');
    if (askAllForm) askAllForm.onsubmit = e => { e.preventDefault(); submitAskAll($('#mtgAskAllInp')?.value); };
    $('#mtgAskAllChips')?.addEventListener('click', e => {
      const c = e.target.closest('[data-askall-q]');
      if (c) submitAskAll(c.dataset.askallQ);
    });

    // Global Action Items toggle & refresh
    $('#mtgActOnlyOpen')?.addEventListener('change', refreshGlobalActions);
    $('#mtgActRefreshBtn')?.addEventListener('click', refreshGlobalActions);
    $('#mtgGlobalActionsList')?.addEventListener('change', async e => {
      const mid = e.target.dataset?.gactMid;
      const idx = e.target.dataset?.gactIdx;
      if (!mid || idx === undefined) return;
      try {
        await api.toggleAction(mid, Number(idx), e.target.checked);
        await refreshGlobalActions();
      } catch (err) {
        setStatus('Could not update action item: ' + cleanErr(err), true);
      }
    });

    // Voiceprints delete in Settings
    $('#vpList')?.addEventListener('click', async e => {
      const btn = e.target.closest('[data-vp-del]');
      if (!btn || !api.deleteVoiceprint) return;
      try {
        await api.deleteVoiceprint(btn.dataset.vpDel);
        await refreshVoiceprints();
      } catch {}
    });

    // MCP copy buttons in Settings
    $('#mcpCopyJsonBtn')?.addEventListener('click', e => {
      if (!state.mcpConfig?.configJson) return;
      if (api.copyClipboard) api.copyClipboard(state.mcpConfig.configJson);
      else navigator.clipboard.writeText(state.mcpConfig.configJson).catch(() => {});
      const b = e.currentTarget;
      b.textContent = 'Copied!';
      setTimeout(() => { b.textContent = 'Copy MCP Config JSON'; }, 1400);
    });
    $('#mcpCopyCmdBtn')?.addEventListener('click', e => {
      if (!state.mcpConfig?.command) return;
      if (api.copyClipboard) api.copyClipboard(state.mcpConfig.command);
      else navigator.clipboard.writeText(state.mcpConfig.command).catch(() => {});
      const b = e.currentTarget;
      b.textContent = 'Copied!';
      setTimeout(() => { b.textContent = 'Copy Command'; }, 1400);
    });

    // Voice Scratchpad tab
    const spRecBtn = $('#spRecBtn');
    const spStatus = $('#spStatus');
    if (spRecBtn) {
      spRecBtn.onclick = async () => {
        const b = window.__voxaBridge;
        if (!b?.startScratchpadRec) return;
        if (!state.spRecording) {
          try {
            await b.startScratchpadRec();
            state.spRecording = true;
            spRecBtn.textContent = '■ Stop & Save Voice Note';
            if (spStatus) spStatus.textContent = 'Listening… speak your note, then click Stop.';
          } catch (err) {
            if (spStatus) spStatus.textContent = 'Error: ' + cleanErr(err);
          }
        } else {
          state.spRecording = false;
          spRecBtn.disabled = true;
          spRecBtn.textContent = 'Transcribing…';
          if (spStatus) spStatus.textContent = 'Transcribing & cleaning note…';
          try {
            const text = await b.stopScratchpadRec();
            if (text && api.scratchpad) {
              await api.scratchpad.add({ text });
              await refreshScratchpad();
              if (spStatus) spStatus.textContent = 'Voice note saved.';
            } else {
              if (spStatus) spStatus.textContent = 'No speech detected.';
            }
          } catch (err) {
            if (spStatus) spStatus.textContent = 'Error: ' + cleanErr(err);
          } finally {
            spRecBtn.disabled = false;
            spRecBtn.textContent = '● Record Voice Note';
          }
        }
      };
    }
    const spSaveBtn = $('#spSaveBtn');
    if (spSaveBtn && api.scratchpad) {
      spSaveBtn.onclick = async () => {
        const ta = $('#spDraft');
        const text = ta?.value?.trim() || '';
        if (!text) return;
        try {
          await api.scratchpad.add({ text });
          if (ta) ta.value = '';
          if (spStatus) spStatus.textContent = 'Saved.';
          await refreshScratchpad();
        } catch (err) {
          if (spStatus) spStatus.textContent = 'Save failed: ' + cleanErr(err);
        }
      };
    }
    let spSearchT;
    const spSearch = $('#spSearch');
    if (spSearch) {
      spSearch.oninput = () => {
        clearTimeout(spSearchT);
        spSearchT = setTimeout(refreshScratchpad, 180);
      };
    }
    $('#spList')?.addEventListener('click', async e => {
      const cpy = e.target.closest('[data-sp-copy]');
      if (cpy) {
        const note = state.scratchNotes.find(n => n.id === cpy.dataset.spCopy);
        if (note) {
          if (api.copyClipboard) api.copyClipboard(note.text);
          else navigator.clipboard.writeText(note.text).catch(() => {});
          cpy.textContent = 'Copied!';
          setTimeout(() => { cpy.textContent = 'Copy'; }, 1400);
        }
        return;
      }
      const del = e.target.closest('[data-sp-del]');
      if (del && api.scratchpad) {
        await api.scratchpad.delete(del.dataset.spDel).catch(() => {});
        await refreshScratchpad();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
