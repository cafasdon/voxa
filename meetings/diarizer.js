'use strict';

const { SAMPLE_RATE, extractVoiceFingerprint, cosineSimilarity } = require('./audio-dsp');

const REMOTE_COLORS = [
  '#58c4ff',
  '#a78bfa',
  '#34d399',
  '#fbbf24',
  '#fb7185',
  '#38bdf8',
  '#c084fc',
  '#4ade80',
  '#f97316',
  '#2dd4bf'
];

/**
 * Dual-channel + online voiceprint speaker diarizer.
 *
 * - Local mic track ('mic') is deterministically assigned to 'me'.
 * - Remote system loopback track ('sys') extracts acoustic voiceprint embeddings
 *   (MFCC + pitch + spectral shape) per turn and clusters them online into
 *   remote_1, remote_2, ... with support for AI name attribution, manual rename,
 *   and speaker merging.
 */
class MeetingDiarizer {
  constructor(opts = {}) {
    this.meName = (opts.meName || 'Me').trim() || 'Me';
    this.maxRemoteSpeakers = opts.maxRemoteSpeakers || 10;
    this.sameSpeakerThreshold = opts.sameSpeakerThreshold ?? 0.74;
    this.continuityThreshold = opts.continuityThreshold ?? 0.66;
    this.voiceprintStore = opts.voiceprintStore || null;
    this.participants = Array.isArray(opts.participants) ? opts.participants.slice() : [];
    this.speakers = {
      me: {
        id: 'me',
        name: this.meName,
        track: 'mic',
        customName: false,
        color: '#ff2e93',
        segmentCount: 0
      }
    };
    this._centroids = new Map(); // speakerId -> { vec: Float32Array, weight: number }
    this._remoteSeq = 0;
    this._lastRemoteSpeakerId = null;
    this._lastRemoteEndSec = -999;
  }

  getSpeakers() {
    const out = {};
    for (const [id, sp] of Object.entries(this.speakers)) {
      const c = this._centroids.get(id);
      out[id] = {
        ...sp,
        ...(c ? { centroid: Array.from(c.vec, v => Number(v.toFixed(5))), centroidWeight: Number(c.weight.toFixed(2)) } : {})
      };
    }
    return out;
  }

  getCentroid(speakerId) {
    const c = this._centroids.get(speakerId);
    if (!c || !c.vec) return null;
    return Array.from(c.vec, v => Number(v.toFixed(5)));
  }

  _tryMatchVoiceprint(speakerId) {
    if (!this.voiceprintStore) return;
    const sp = this.speakers[speakerId];
    if (!sp || sp.track === 'mic' || sp.customName || sp.matchedVoiceprint) return;
    const c = this._centroids.get(speakerId);
    if (!c || !c.vec) return;
    const used = new Set(
      Object.values(this.speakers)
        .filter(s => s.id !== speakerId && !/^speaker\s*\d+$/i.test(s.name))
        .map(s => s.name.toLowerCase())
    );
    const match = this.voiceprintStore.matchCentroid(Array.from(c.vec), {
      participants: this.participants,
      excludeNames: used
    });
    if (match) {
      sp.name = match.name;
      sp.matchedVoiceprint = true;
    }
  }

  /**
   * Assign a speaker ID to a single audio turn on track 'mic' or 'sys'.
   */
  assignTurn({ track, pcm, startSec, endSec }) {
    if (track === 'mic') {
      this.speakers.me.segmentCount++;
      return 'me';
    }

    const durationSec = Math.max(0, (endSec - startSec) || (pcm ? pcm.length / SAMPLE_RATE : 0));
    const vec = pcm && pcm.length >= SAMPLE_RATE * 0.45 ? extractVoiceFingerprint(pcm, SAMPLE_RATE) : null;
    const gapSec = startSec - this._lastRemoteEndSec;

    // First remote speaker ever
    if (this._remoteSeq === 0) {
      const id = this._createRemoteSpeaker(vec, durationSec);
      this.speakers[id].segmentCount++;
      this._lastRemoteSpeakerId = id;
      this._lastRemoteEndSec = endSec;
      return id;
    }

    // If audio is too short/unvoiced for a reliable voiceprint, inherit recent speaker
    if (!vec) {
      const fallback = (this._lastRemoteSpeakerId && gapSec < 12) ? this._lastRemoteSpeakerId : 'remote_1';
      if (this.speakers[fallback]) this.speakers[fallback].segmentCount++;
      this._lastRemoteSpeakerId = fallback;
      this._lastRemoteEndSec = Math.max(this._lastRemoteEndSec, endSec);
      return fallback;
    }

    // Compare against all known remote centroids
    let bestId = null;
    let bestSim = -1;
    for (const [id, c] of this._centroids.entries()) {
      if (!this.speakers[id]) continue;
      const sim = cosineSimilarity(vec, c.vec);
      if (sim > bestSim) {
        bestSim = sim;
        bestId = id;
      }
    }

    // Slight continuity bias if continuing right after the same speaker (< 0.6s pause)
    const isImmediateContinuation = bestId && bestId === this._lastRemoteSpeakerId && gapSec >= -0.5 && gapSec < 0.6;
    const threshold = isImmediateContinuation ? this.continuityThreshold : this.sameSpeakerThreshold;

    let chosenId;
    const canCreateNew = this._centroids.size < this.maxRemoteSpeakers && durationSec >= 1.1;
    if (bestId && (bestSim >= threshold || !canCreateNew)) {
      chosenId = bestId;
      this._updateCentroid(chosenId, vec, durationSec);
    } else {
      chosenId = this._createRemoteSpeaker(vec, durationSec);
    }

    this.speakers[chosenId].segmentCount++;
    this._lastRemoteSpeakerId = chosenId;
    this._lastRemoteEndSec = Math.max(this._lastRemoteEndSec, endSec);
    return chosenId;
  }

  /**
   * Assign speakers to Whisper verbose_json sub-segments from a single chunk.
   * Slices the chunk PCM by each sub-segment's [start, end] offsets so multi-speaker
   * remote chunks split cleanly between speakers.
   */
  assignWhisperSegments(chunk, whisperSegments) {
    if (!Array.isArray(whisperSegments) || whisperSegments.length === 0) return [];

    if (chunk.track === 'mic') {
      const text = whisperSegments.map(s => s.text.trim()).filter(Boolean).join(' ').trim();
      if (!text) return [];
      const first = whisperSegments[0];
      const last = whisperSegments[whisperSegments.length - 1];
      const speakerId = this.assignTurn({
        track: 'mic',
        pcm: chunk.pcm,
        startSec: chunk.startSec + (first.start || 0),
        endSec: chunk.startSec + (last.end || chunk.durationSec)
      });
      return [{
        speakerId,
        track: 'mic',
        startSec: chunk.startSec + (first.start || 0),
        endSec: chunk.startSec + (last.end || chunk.durationSec),
        text
      }];
    }

    // For remote 'sys' track: evaluate each Whisper segment's voiceprint, then coalesce
    // adjacent segments attributed to the same speaker with small pauses (< 1.5s).
    const tagged = [];
    for (const seg of whisperSegments) {
      const text = (seg.text || '').trim();
      if (!text) continue;
      const relStart = Math.max(0, Number(seg.start) || 0);
      const relEnd = Math.min(chunk.durationSec, Math.max(relStart + 0.1, Number(seg.end) || chunk.durationSec));
      const sIdx = Math.min(chunk.pcm.length, Math.floor(relStart * SAMPLE_RATE));
      const eIdx = Math.min(chunk.pcm.length, Math.ceil(relEnd * SAMPLE_RATE));
      const slice = eIdx - sIdx >= SAMPLE_RATE * 0.45 ? chunk.pcm.subarray(sIdx, eIdx) : chunk.pcm;

      const speakerId = this.assignTurn({
        track: 'sys',
        pcm: slice,
        startSec: chunk.startSec + relStart,
        endSec: chunk.startSec + relEnd
      });

      const prev = tagged[tagged.length - 1];
      if (prev && prev.speakerId === speakerId && (chunk.startSec + relStart - prev.endSec) < 1.8) {
        prev.endSec = Math.max(prev.endSec, chunk.startSec + relEnd);
        prev.text = `${prev.text} ${text}`.replace(/\s+/g, ' ').trim();
      } else {
        tagged.push({
          speakerId,
          track: 'sys',
          startSec: chunk.startSec + relStart,
          endSec: chunk.startSec + relEnd,
          text
        });
      }
    }
    return tagged;
  }

  renameSpeaker(speakerId, newName, isCustom = true) {
    const sp = this.speakers[speakerId];
    const clean = String(newName || '').trim();
    if (!sp || !clean) return false;
    sp.name = clean;
    if (isCustom) sp.customName = true;
    return true;
  }

  /**
   * Apply AI-inferred speaker names without overriding manually renamed speakers.
   * Returns list of updated { speakerId, oldName, newName }.
   */
  applyAiNames(nameMap) {
    const updated = [];
    if (!nameMap || typeof nameMap !== 'object') return updated;
    const usedNames = new Set(
      Object.values(this.speakers).filter(s => s.customName).map(s => s.name.toLowerCase())
    );
    for (const [id, rawName] of Object.entries(nameMap)) {
      const sp = this.speakers[id];
      if (!sp || sp.track === 'mic' || sp.customName) continue;
      const clean = String(rawName || '').trim();
      if (!clean || clean.length > 48 || /^speaker\s*\d+$/i.test(clean)) continue;
      if (usedNames.has(clean.toLowerCase())) continue;
      const oldName = sp.name;
      sp.name = clean;
      usedNames.add(clean.toLowerCase());
      updated.push({ speakerId: id, oldName, newName: clean });
    }
    return updated;
  }

  /**
   * Merge sourceSpeakerId into targetSpeakerId (e.g., user confirms Speaker 3 is Sarah).
   */
  mergeSpeakers(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return false;
    if (!this.speakers[sourceId] || !this.speakers[targetId]) return false;
    if (sourceId === 'me') return false;

    const srcC = this._centroids.get(sourceId);
    const dstC = this._centroids.get(targetId);
    if (srcC && dstC) {
      const total = srcC.weight + dstC.weight;
      const merged = new Float32Array(dstC.vec.length);
      let normSq = 0;
      for (let i = 0; i < merged.length; i++) {
        merged[i] = (dstC.vec[i] * dstC.weight + srcC.vec[i] * srcC.weight) / total;
        normSq += merged[i] * merged[i];
      }
      const norm = Math.sqrt(normSq) || 1;
      for (let i = 0; i < merged.length; i++) merged[i] /= norm;
      this._centroids.set(targetId, { vec: merged, weight: total });
    } else if (srcC && !dstC && targetId !== 'me') {
      this._centroids.set(targetId, srcC);
    }

    this.speakers[targetId].segmentCount += this.speakers[sourceId].segmentCount;
    this._centroids.delete(sourceId);
    delete this.speakers[sourceId];
    if (this._lastRemoteSpeakerId === sourceId) this._lastRemoteSpeakerId = targetId;
    return true;
  }

  _createRemoteSpeaker(vec, durationSec = 1) {
    this._remoteSeq++;
    const id = `remote_${this._remoteSeq}`;
    const color = REMOTE_COLORS[(this._remoteSeq - 1) % REMOTE_COLORS.length];
    this.speakers[id] = {
      id,
      name: `Speaker ${this._remoteSeq}`,
      track: 'sys',
      customName: false,
      color,
      segmentCount: 0
    };
    if (vec) {
      this._centroids.set(id, { vec: new Float32Array(vec), weight: Math.max(0.5, durationSec) });
      this._tryMatchVoiceprint(id);
    }
    return id;
  }

  _updateCentroid(id, vec, durationSec = 1) {
    const w = Math.max(0.5, durationSec);
    const existing = this._centroids.get(id);
    if (!existing) {
      this._centroids.set(id, { vec: new Float32Array(vec), weight: w });
      this._tryMatchVoiceprint(id);
      return;
    }
    const alpha = Math.max(0.08, Math.min(0.5, w / (existing.weight + w)));
    let normSq = 0;
    for (let i = 0; i < existing.vec.length; i++) {
      existing.vec[i] = existing.vec[i] * (1 - alpha) + vec[i] * alpha;
      normSq += existing.vec[i] * existing.vec[i];
    }
    const norm = Math.sqrt(normSq) || 1;
    for (let i = 0; i < existing.vec.length; i++) existing.vec[i] /= norm;
    existing.weight += w;
    this._tryMatchVoiceprint(id);
  }
}

module.exports = {
  MeetingDiarizer,
  REMOTE_COLORS
};
