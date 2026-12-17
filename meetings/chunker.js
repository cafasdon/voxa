'use strict';

const { EventEmitter } = require('events');
const { SAMPLE_RATE, computeRms, detectBleed } = require('./audio-dsp');

const FRAME_SAMPLES = 320; // 20 ms @ 16 kHz
const FRAME_SEC = FRAME_SAMPLES / SAMPLE_RATE;

function concatInt16(arrays) {
  let total = 0;
  for (let i = 0; i < arrays.length; i++) total += arrays[i].length;
  const out = new Int16Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    out.set(arrays[i], offset);
    offset += arrays[i].length;
  }
  return out;
}

class TrackVadState {
  constructor(track, opts = {}) {
    this.track = track;
    this.minSpeechSec = opts.minSpeechSec ?? 0.55;
    this.shortChunkHangoverFrames = Math.round((opts.shortChunkHangoverMs ?? 1500) / 20);
    this.silenceHangoverFrames = Math.round((opts.silenceHangoverMs ?? 650) / 20);
    this.coalesceTargetSec = opts.coalesceTargetSec ?? 7.0;
    this.softMaxSec = opts.softMaxSec ?? 8.5;
    this.softPauseFrames = Math.round((opts.softPauseMs ?? 200) / 20);
    this.hardMaxSec = opts.hardMaxSec ?? 12.0;
    this.overlapFrames = Math.round((opts.overlapMs ?? 350) / 20);
    this.preRollMax = Math.round((opts.preRollMs ?? 300) / 20);
    this.baseThreshold = track === 'sys' ? (opts.sysThreshold ?? 0.008) : (opts.micThreshold ?? 0.012);
    this.reset();
  }

  reset() {
    this.noiseFloor = this.track === 'sys' ? 0.002 : 0.005;
    this.inSpeech = false;
    this.preRoll = [];
    this.frames = [];
    this.startSec = 0;
    this.speechFrames = 0;
    this.trailingSilence = 0;
    this.bleedFrames = 0;
    this.bleedFramesAtLastVoice = 0;
    this.peakRms = 0;
  }

  push(frame, rms, nowSec, suppressedAsBleed) {
    const threshold = Math.max(this.baseThreshold, this.noiseFloor * (this.track === 'sys' ? 2.5 : 2.8));
    const isVoice = !suppressedAsBleed && rms >= threshold;

    if (!isVoice && !suppressedAsBleed) {
      // Slow adaptive noise-floor tracking
      const alpha = rms < this.noiseFloor ? 0.08 : 0.015;
      this.noiseFloor = Math.max(0.001, Math.min(0.032, this.noiseFloor * (1 - alpha) + rms * alpha));
    }

    if (!this.inSpeech) {
      if (isVoice) {
        this.inSpeech = true;
        this.frames = this.preRoll.slice();
        this.startSec = Math.max(0, nowSec - this.frames.length * FRAME_SEC);
        this.frames.push(frame);
        this.speechFrames = 1;
        this.trailingSilence = 0;
        this.bleedFrames = 0;
        this.bleedFramesAtLastVoice = 0;
        this.peakRms = rms;
        this.preRoll = [];
      } else {
        this.preRoll.push(frame);
        if (this.preRoll.length > this.preRollMax) this.preRoll.shift();
      }
      return null;
    }

    // Currently inside a speech segment
    this.frames.push(frame);
    if (isVoice) {
      this.speechFrames++;
      this.trailingSilence = 0;
      this.bleedFramesAtLastVoice = this.bleedFrames;
      if (rms > this.peakRms) this.peakRms = rms;
    } else {
      this.trailingSilence++;
      if (suppressedAsBleed) this.bleedFrames++;
    }

    const totalSec = this.frames.length * FRAME_SEC;

    // 1. Natural silence boundary (wait longer before splitting short <8s clips so
    //    multi-hour calls stay well under Groq's 20 RPM free-tier limit, while still
    //    flushing brief standalone replies within ~2s of silence)
    const neededHangover = totalSec < this.coalesceTargetSec
      ? this.shortChunkHangoverFrames
      : this.silenceHangoverFrames;
    if (this.trailingSilence >= neededHangover) {
      return this._finalize(nowSec, false);
    }

    // 2. Soft split on brief pause once chunk is long (>= 18s)
    if (totalSec >= this.softMaxSec && this.trailingSilence >= this.softPauseFrames) {
      return this._finalize(nowSec, false);
    }

    // 3. Hard cap at 26s (prevents hitting Groq 25 MB limit and keeps live transcript responsive)
    if (totalSec >= this.hardMaxSec) {
      return this._finalize(nowSec, true);
    }

    return null;
  }

  flush(nowSec) {
    if (!this.inSpeech || this.frames.length === 0) {
      this.reset();
      return null;
    }
    return this._finalize(nowSec, false);
  }

  _finalize(nowSec, keepOverlap) {
    // Trim excessive trailing silence while keeping ~200ms natural tail
    const keepTail = 10;
    const trimFrames = Math.max(0, this.trailingSilence - keepTail);
    const emitCount = Math.max(0, this.frames.length - trimFrames);
    const speechSec = this.speechFrames * FRAME_SEC;
    const totalFrames = this.frames.length;

    let chunk = null;
    const mostlyBleed = this.bleedFramesAtLastVoice > this.speechFrames * 1.5;
    if (emitCount > 0 && speechSec >= this.minSpeechSec && !mostlyBleed) {
      const slice = this.frames.slice(0, emitCount);
      const pcm = concatInt16(slice);
      const durationSec = pcm.length / SAMPLE_RATE;
      chunk = {
        track: this.track,
        startSec: this.startSec,
        endSec: this.startSec + durationSec,
        durationSec,
        speechSec,
        rms: computeRms(pcm),
        peakRms: this.peakRms,
        pcm
      };
    }

    if (keepOverlap && totalFrames > this.overlapFrames) {
      const overlap = this.frames.slice(totalFrames - this.overlapFrames);
      this.frames = overlap;
      this.startSec = Math.max(0, nowSec - overlap.length * FRAME_SEC);
      this.speechFrames = Math.round(overlap.length * 0.5);
      this.trailingSilence = 0;
      this.bleedFrames = 0;
      this.bleedFramesAtLastVoice = 0;
      this.inSpeech = true;
    } else {
      this.inSpeech = false;
      this.frames = [];
      this.speechFrames = 0;
      this.trailingSilence = 0;
      this.bleedFrames = 0;
      this.bleedFramesAtLastVoice = 0;
      this.peakRms = 0;
      this.preRoll = [];
    }

    return chunk;
  }
}

/**
 * Splits synchronized dual-channel 16 kHz PCM frames (mic + sys) into clean speech chunks
 * with acoustic bleed/echo suppression and level telemetry.
 */
class DualTrackChunker extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.bleedSuppression = opts.bleedSuppression !== false;
    this.micVad = new TrackVadState('mic', opts);
    this.sysVad = new TrackVadState('sys', opts);
    this.sysHistoryLen = FRAME_SAMPLES + 1280; // 100ms rolling sys buffer for echo cross-correlation
    this.sysHistory = new Int16Array(this.sysHistoryLen);
    this.elapsedSamples = 0;
    this.chunkSeq = 0;
    this.frameCounter = 0;
    this.lastMicLevel = 0;
    this.lastSysLevel = 0;
  }

  setBleedSuppression(enabled) {
    this.bleedSuppression = Boolean(enabled);
  }

  /**
   * Process a synchronized interleaved stereo Int16 Buffer (L=mic, R=sys) of arbitrary length.
   */
  pushInterleavedBuffer(buf) {
    const samplePairs = Math.floor(buf.length / 4);
    let offsetPairs = 0;
    while (offsetPairs < samplePairs) {
      const take = Math.min(FRAME_SAMPLES, samplePairs - offsetPairs);
      if (take < FRAME_SAMPLES) {
        // Carry over partial frame if any
        this._pending = Buffer.concat([
          this._pending || Buffer.alloc(0),
          buf.subarray(offsetPairs * 4)
        ]);
        break;
      }
      const mic = new Int16Array(FRAME_SAMPLES);
      const sys = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const byteIdx = (offsetPairs + i) * 4;
        mic[i] = buf.readInt16LE(byteIdx);
        sys[i] = buf.readInt16LE(byteIdx + 2);
      }
      this.pushFrame(mic, sys);
      offsetPairs += FRAME_SAMPLES;
    }
  }

  /**
   * Process raw incoming TCP byte chunks with arbitrary alignment.
   */
  pushStreamBytes(bytes) {
    const combined = this._pending && this._pending.length
      ? Buffer.concat([this._pending, bytes])
      : bytes;
    const frameBytes = FRAME_SAMPLES * 4;
    const fullBytes = Math.floor(combined.length / frameBytes) * frameBytes;
    if (fullBytes > 0) {
      this._pending = combined.subarray(fullBytes);
      this.pushInterleavedBuffer(combined.subarray(0, fullBytes));
    } else {
      this._pending = combined;
    }
  }

  /**
   * Process one aligned 20ms frame (320 samples per channel).
   */
  pushFrame(micFrame, sysFrame) {
    const nowSec = this.elapsedSamples / SAMPLE_RATE;
    this.elapsedSamples += micFrame.length;
    this.frameCounter++;

    // Update rolling sys history for bleed detection
    const shift = sysFrame.length;
    if (shift < this.sysHistoryLen) {
      this.sysHistory.copyWithin(0, shift);
      this.sysHistory.set(sysFrame, this.sysHistoryLen - shift);
    } else {
      this.sysHistory.set(sysFrame.subarray(shift - this.sysHistoryLen));
    }

    const micRms = computeRms(micFrame);
    const sysRms = computeRms(sysFrame);

    let isBleed = false;
    if (this.bleedSuppression && micRms >= 0.008) {
      const bleed = detectBleed(micFrame, this.sysHistory);
      isBleed = bleed.isBleed;
    }

    const micChunk = this.micVad.push(micFrame, micRms, nowSec, isBleed);
    if (micChunk) {
      micChunk.id = `chk_${++this.chunkSeq}`;
      this.emit('chunk', micChunk);
    }

    const sysChunk = this.sysVad.push(sysFrame, sysRms, nowSec, false);
    if (sysChunk) {
      sysChunk.id = `chk_${++this.chunkSeq}`;
      this.emit('chunk', sysChunk);
    }

    // Smooth visual levels (~16 fps -> every 3rd 20ms frame)
    const visualMic = isBleed ? 0 : Math.min(1, Math.sqrt(micRms) * 2.2);
    const visualSys = Math.min(1, Math.sqrt(sysRms) * 2.2);
    this.lastMicLevel = this.lastMicLevel * 0.45 + visualMic * 0.55;
    this.lastSysLevel = this.lastSysLevel * 0.45 + visualSys * 0.55;

    if (this.frameCounter % 3 === 0) {
      this.emit('levels', {
        micLevel: Number(this.lastMicLevel.toFixed(3)),
        sysLevel: Number(this.lastSysLevel.toFixed(3)),
        micActive: this.micVad.inSpeech,
        sysActive: this.sysVad.inSpeech,
        micBleed: isBleed,
        elapsedSec: this.elapsedSamples / SAMPLE_RATE
      });
    }
  }

  flush() {
    const nowSec = this.elapsedSamples / SAMPLE_RATE;
    const micChunk = this.micVad.flush(nowSec);
    if (micChunk) {
      micChunk.id = `chk_${++this.chunkSeq}`;
      this.emit('chunk', micChunk);
    }
    const sysChunk = this.sysVad.flush(nowSec);
    if (sysChunk) {
      sysChunk.id = `chk_${++this.chunkSeq}`;
      this.emit('chunk', sysChunk);
    }
    this._pending = null;
  }

  reset() {
    this.micVad.reset();
    this.sysVad.reset();
    this.sysHistory.fill(0);
    this.elapsedSamples = 0;
    this.frameCounter = 0;
    this._pending = null;
  }
}

module.exports = {
  DualTrackChunker,
  TrackVadState,
  FRAME_SAMPLES
};
