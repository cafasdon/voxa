'use strict';

const SAMPLE_RATE = 16000;

/**
 * Encode 16-bit mono PCM samples into a standard RIFF WAVE Buffer.
 */
function pcm16ToWav(samples, sampleRate = SAMPLE_RATE) {
  const n = samples.length;
  const dataBytes = n * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);            // PCM chunk size
  buf.writeUInt16LE(1, 20);             // PCM format
  buf.writeUInt16LE(1, 22);             // 1 channel (mono)
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);             // block align
  buf.writeUInt16LE(16, 34);            // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

/**
 * Normalized RMS energy in [0, 1] for an Int16Array slice.
 */
function computeRms(samples, start = 0, end = samples.length) {
  const len = Math.max(0, end - start);
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    const v = samples[i] / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / len);
}

/**
 * Zero-crossing rate in [0, 1].
 */
function computeZcr(samples, start = 0, end = samples.length) {
  const len = Math.max(0, end - start);
  if (len <= 1) return 0;
  let crossings = 0;
  let prev = samples[start] >= 0;
  for (let i = start + 1; i < end; i++) {
    const cur = samples[i] >= 0;
    if (cur !== prev) crossings++;
    prev = cur;
  }
  return crossings / (len - 1);
}

/**
 * Detect whether a mic frame is acoustic speaker bleed from the system audio track.
 * Checks normalized cross-correlation over a 0..80ms speaker-to-mic propagation delay window
 * plus an energy-dominance heuristic.
 *
 * @param {Int16Array} micFrame - Current mic frame (e.g. 320 samples = 20ms)
 * @param {Int16Array} sysHistory - Recent system samples ending at current frame (>= micFrame.length + maxLag)
 * @param {object} [opts]
 * @returns {{ isBleed: boolean, correlation: number, micRms: number, sysRms: number }}
 */
function detectBleed(micFrame, sysHistory, opts = {}) {
  const maxLagSamples = opts.maxLagSamples || 1280; // 80ms @ 16kHz
  const lagStep = opts.lagStep || 4;
  const corrThreshold = opts.corrThreshold || 0.34;

  const n = micFrame.length;
  const micRms = computeRms(micFrame);
  const sysLen = sysHistory.length;
  if (sysLen < n || micRms < 0.002) {
    return { isBleed: false, correlation: 0, micRms, sysRms: 0 };
  }

  // System energy over the full acoustic echo window (aligned with maxLagSamples)
  const winStart = Math.max(0, sysLen - n - maxLagSamples);
  const sysRms = computeRms(sysHistory, winStart, sysLen);

  // If system track is quiet, mic cannot be bleed
  if (sysRms < 0.012) {
    return { isBleed: false, correlation: 0, micRms, sysRms };
  }

  // If user is speaking much louder than the speaker playback, do not suppress crosstalk
  if (micRms > sysRms * 1.35 && micRms > 0.06) {
    return { isBleed: false, correlation: 0, micRms, sysRms };
  }

  // Precompute mic energy (mean-removed)
  let micMean = 0;
  for (let i = 0; i < n; i++) micMean += micFrame[i];
  micMean /= n;
  let micEnergy = 0;
  const micZero = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = micFrame[i] - micMean;
    micZero[i] = v;
    micEnergy += v * v;
  }
  if (micEnergy < 1e-6) {
    return { isBleed: false, correlation: 0, micRms, sysRms };
  }

  const maxLag = Math.min(maxLagSamples, sysLen - n);
  let bestCorr = 0;
  for (let lag = 0; lag <= maxLag; lag += lagStep) {
    const offset = sysLen - n - lag;
    let sysMean = 0;
    for (let i = 0; i < n; i++) sysMean += sysHistory[offset + i];
    sysMean /= n;

    let dot = 0;
    let sysEnergy = 0;
    for (let i = 0; i < n; i++) {
      const sv = sysHistory[offset + i] - sysMean;
      dot += micZero[i] * sv;
      sysEnergy += sv * sv;
    }
    if (sysEnergy < 1e-6) continue;
    const corr = Math.abs(dot) / Math.sqrt(micEnergy * sysEnergy);
    if (corr > bestCorr) bestCorr = corr;
  }

  const correlatedBleed = bestCorr >= corrThreshold && micRms <= sysRms * 1.15;
  const faintLeak = sysRms > 0.045 && micRms < sysRms * 0.24 && micRms < 0.04;
  return {
    isBleed: correlatedBleed || faintLeak,
    correlation: bestCorr,
    micRms,
    sysRms
  };
}

/* ---------- Pure JS FFT + Mel Filterbank + MFCC + Pitch Voice Fingerprint ---------- */

const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE / 2;
const MEL_BANDS = 20;
const NUM_MFCC = 12;

// Precomputed radix-2 bit-reversal & twiddle tables
const BIT_REV = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  let x = i, r = 0;
  for (let b = 0; b < 9; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = r;
}
const COS_TBL = new Float64Array(HALF_FFT);
const SIN_TBL = new Float64Array(HALF_FFT);
for (let i = 0; i < HALF_FFT; i++) {
  const ang = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TBL[i] = Math.cos(ang);
  SIN_TBL[i] = Math.sin(ang);
}

const HAMMING = new Float32Array(400);
for (let i = 0; i < 400; i++) {
  HAMMING[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / 399);
}

function hzToMel(hz) { return 2595 * Math.log10(1 + hz / 700); }
function melToHz(mel) { return 700 * (Math.pow(10, mel / 2595) - 1); }

// Precompute Mel filterbank weights (20 bands, 120 Hz .. 7200 Hz @ 16 kHz)
const MEL_FILTERS = (() => {
  const lowMel = hzToMel(120);
  const highMel = hzToMel(7200);
  const points = new Float64Array(MEL_BANDS + 2);
  for (let i = 0; i < points.length; i++) {
    const m = lowMel + ((highMel - lowMel) * i) / (MEL_BANDS + 1);
    const hz = melToHz(m);
    points[i] = Math.floor(((FFT_SIZE + 1) * hz) / SAMPLE_RATE);
  }
  const filters = [];
  for (let m = 1; m <= MEL_BANDS; m++) {
    const left = Math.max(1, Math.floor(points[m - 1]));
    const center = Math.max(left + 1, Math.floor(points[m]));
    const right = Math.min(HALF_FFT - 1, Math.max(center + 1, Math.floor(points[m + 1])));
    const weights = [];
    for (let k = left; k <= right; k++) {
      let w = 0;
      if (k < center) w = (k - left) / (center - left);
      else if (k === center) w = 1;
      else w = (right - k) / (right - center);
      if (w > 0) weights.push([k, w]);
    }
    filters.push(weights);
  }
  return filters;
})();

// Precompute DCT-II matrix for c1..c12 (skipping c0 energy)
const DCT_MATRIX = (() => {
  const mat = [];
  const scale = Math.sqrt(2 / MEL_BANDS);
  for (let k = 1; k <= NUM_MFCC; k++) {
    const row = new Float64Array(MEL_BANDS);
    for (let n = 0; n < MEL_BANDS; n++) {
      row[n] = scale * Math.cos((Math.PI * k * (n + 0.5)) / MEL_BANDS);
    }
    mat.push(row);
  }
  return mat;
})();

function fftPowerSpectrum(frame, re, im, power) {
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < frame.length; i++) {
    re[BIT_REV[i]] = frame[i];
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      let tw = 0;
      for (let j = 0; j < half; j++) {
        const wr = COS_TBL[tw];
        const wi = SIN_TBL[tw];
        const u = i + j;
        const v = u + half;
        const tr = wr * re[v] - wi * im[v];
        const ti = wr * im[v] + wi * re[v];
        re[v] = re[u] - tr;
        im[v] = im[u] - ti;
        re[u] += tr;
        im[u] += ti;
        tw += step;
      }
    }
  }
  for (let k = 0; k < HALF_FFT; k++) {
    power[k] = (re[k] * re[k] + im[k] * im[k]) / FFT_SIZE;
  }
}

/**
 * Estimate fundamental frequency F0 (Hz) for a voiced frame via autocorrelation.
 * Range: 75 Hz (lag 213) .. 420 Hz (lag 38) @ 16 kHz.
 */
function estimatePitchHz(frame, sampleRate = SAMPLE_RATE) {
  const minLag = Math.floor(sampleRate / 420);
  const maxLag = Math.min(frame.length - 1, Math.floor(sampleRate / 75));
  let energy = 0;
  for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i];
  if (energy < 1e-6) return 0;

  let bestLag = 0;
  let bestNorm = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    const len = frame.length - lag;
    for (let i = 0; i < len; i++) {
      const a = frame[i];
      const b = frame[i + lag];
      dot += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    if (denom < 1e-8) continue;
    const norm = dot / denom;
    if (norm > bestNorm) {
      bestNorm = norm;
      bestLag = lag;
    }
  }
  // Require clear periodicity to treat as voiced pitch
  if (bestNorm < 0.42 || bestLag === 0) return 0;
  return sampleRate / bestLag;
}

/**
 * Extract an L2-normalized 28-dimensional acoustic speaker voiceprint from 16 kHz Int16 PCM:
 *   - 12 mean MFCCs (c1..c12, timbral vocal-tract envelope)
 *   - 12 std MFCCs (articulation variance)
 *   - 2 pitch features (weighted log-F0 mean & std)
 *   - 2 spectral shape features (centroid & high-to-low energy balance)
 *
 * Returns null if fewer than 6 active voiced frames exist.
 */
function extractVoiceFingerprint(samples, sampleRate = SAMPLE_RATE) {
  const frameLen = 400; // 25ms
  const hopLen = 160;   // 10ms
  if (!samples || samples.length < frameLen * 2) return null;

  // Compute overall energy to set an adaptive voiced-frame gate
  const overallRms = computeRms(samples);
  if (overallRms < 0.006) return null;
  const frameGate = Math.max(0.008, overallRms * 0.32);

  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const power = new Float64Array(HALF_FFT);
  const frame = new Float32Array(frameLen);
  const logMel = new Float64Array(MEL_BANDS);

  const mfccSum = new Float64Array(NUM_MFCC);
  const mfccSq = new Float64Array(NUM_MFCC);
  let activeFrames = 0;

  let pitchLogSum = 0;
  let pitchLogSq = 0;
  let voicedFrames = 0;

  let centroidSum = 0;
  let balanceSum = 0;

  // Limit processing to at most 8 seconds evenly sampled for speed
  const totalFrames = Math.floor((samples.length - frameLen) / hopLen) + 1;
  const frameStride = totalFrames > 600 ? Math.ceil(totalFrames / 600) : 1;

  for (let fi = 0; fi < totalFrames; fi += frameStride) {
    const start = fi * hopLen;
    let sumSq = 0;
    for (let i = 0; i < frameLen; i++) {
      const s = samples[start + i] / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    if (rms < frameGate) continue;

    // Pre-emphasis (0.97) + Hamming window for vocal tract MFCCs
    let prev = samples[start] / 32768;
    const rawFrame = new Float32Array(frameLen);
    rawFrame[0] = prev;
    frame[0] = prev * HAMMING[0];
    for (let i = 1; i < frameLen; i++) {
      const cur = samples[start + i] / 32768;
      rawFrame[i] = cur;
      frame[i] = (cur - 0.97 * prev) * HAMMING[i];
      prev = cur;
    }

    fftPowerSpectrum(frame, re, im, power);

    // Mel band log energies
    for (let m = 0; m < MEL_BANDS; m++) {
      let e = 1e-10;
      const weights = MEL_FILTERS[m];
      for (let j = 0; j < weights.length; j++) {
        e += power[weights[j][0]] * weights[j][1];
      }
      logMel[m] = Math.log(e);
    }

    // DCT-II -> MFCC c1..c12
    for (let k = 0; k < NUM_MFCC; k++) {
      let val = 0;
      const row = DCT_MATRIX[k];
      for (let m = 0; m < MEL_BANDS; m++) val += row[m] * logMel[m];
      mfccSum[k] += val;
      mfccSq[k] += val * val;
    }

    // Spectral centroid & band ratio
    let pSum = 1e-10;
    let weightedFreq = 0;
    let lowE = 1e-10;
    let highE = 1e-10;
    const binHz = sampleRate / FFT_SIZE;
    for (let k = 2; k < HALF_FFT; k++) {
      const p = power[k];
      const hz = k * binHz;
      pSum += p;
      weightedFreq += hz * p;
      if (hz < 1200) lowE += p;
      else highE += p;
    }
    centroidSum += (weightedFreq / pSum) / 4000;
    balanceSum += Math.log(highE / lowE);

    // Estimate F0 pitch on un-preemphasized frame
    const f0 = estimatePitchHz(rawFrame, sampleRate);
    if (f0 > 0) {
      const lf = Math.log2(f0 / 150); // centered around 150 Hz
      pitchLogSum += lf;
      pitchLogSq += lf * lf;
      voicedFrames++;
    }

    activeFrames++;
  }

  if (activeFrames < 6) return null;

  const vec = new Float32Array(NUM_MFCC * 2 + 4);
  for (let k = 0; k < NUM_MFCC; k++) {
    const mean = mfccSum[k] / activeFrames;
    const variance = Math.max(0, mfccSq[k] / activeFrames - mean * mean);
    // Cepstral weighting: dampen phoneme-sensitive c1, keep c2..c12 as primary speaker cue
    vec[k] = mean * (k === 0 ? 0.225 : 0.45);
    vec[NUM_MFCC + k] = Math.sqrt(variance) * 0.055;
  }

  const pitchMean = voicedFrames >= 3 ? pitchLogSum / voicedFrames : 0;
  const pitchVar = voicedFrames >= 3 ? Math.max(0, pitchLogSq / voicedFrames - pitchMean * pitchMean) : 0;
  // Pitch is a major speaker differentiator (e.g. male ~110Hz vs female ~210Hz)
  vec[NUM_MFCC * 2] = pitchMean * 3.6;
  vec[NUM_MFCC * 2 + 1] = Math.sqrt(pitchVar) * 0.25;
  vec[NUM_MFCC * 2 + 2] = (centroidSum / activeFrames) * 1.4;
  vec[NUM_MFCC * 2 + 3] = (balanceSum / activeFrames) * 0.35;

  // L2 normalize
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm < 1e-8) return null;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na * nb);
  return denom < 1e-9 ? 0 : dot / denom;
}

module.exports = {
  SAMPLE_RATE,
  pcm16ToWav,
  computeRms,
  computeZcr,
  detectBleed,
  extractVoiceFingerprint,
  cosineSimilarity
};
