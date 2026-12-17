'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { cosineSimilarity } = require('./audio-dsp');

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameWithRetry(src, dst, retries = 6) {
  for (let i = 0; i < retries; i++) {
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || i === retries - 1) throw err;
      await new Promise(r => setTimeout(r, 35 * (i + 1)));
    }
  }
}

function isValidCentroid(vec) {
  return Array.isArray(vec) && vec.length >= 8 && vec.every(v => typeof v === 'number' && Number.isFinite(v));
}

function normalizeVec(vec) {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  return vec.map(v => Number((v / norm).toFixed(6)));
}

/**
 * Local persistent speaker voiceprint store (~/.voxa/voiceprints.json).
 * Learns acoustic centroids when users rename or confirm remote speakers so recurring
 * colleagues are recognised automatically across future meetings.
 */
class VoiceprintStore {
  constructor(voxaDir = path.join(os.homedir(), '.voxa')) {
    this.filePath = path.join(voxaDir, 'voiceprints.json');
    this.profiles = [];
    this._writeQueue = Promise.resolve();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.profiles)) {
        this.profiles = parsed.profiles
          .filter(p => p && p.name && isValidCentroid(p.centroid))
          .map(p => ({
            id: String(p.id || `vp_${crypto.randomBytes(4).toString('hex')}`),
            name: String(p.name).trim().slice(0, 64),
            centroid: normalizeVec(p.centroid),
            samples: Math.max(1, Number(p.samples) || 1),
            updatedAt: Number(p.updatedAt) || Date.now()
          }));
      }
    } catch {
      this.profiles = [];
    }
    return this.profiles;
  }

  _save() {
    const body = JSON.stringify({ version: 1, profiles: this.profiles }, null, 2);
    const run = async () => {
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
      try {
        await fs.promises.writeFile(tmp, body, 'utf8');
        await renameWithRetry(tmp, this.filePath);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw err;
      }
    };
    const next = this._writeQueue.then(run, run);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  listProfiles() {
    return this.profiles.map(p => ({
      id: p.id,
      name: p.name,
      samples: p.samples,
      updatedAt: p.updatedAt
    }));
  }

  getAllWithCentroids() {
    return this.profiles.map(p => ({ ...p, centroid: p.centroid.slice() }));
  }

  async enroll(name, centroid, weight = 1) {
    const clean = String(name || '').trim().slice(0, 64);
    if (!clean || /^speaker\s*\d+$/i.test(clean) || clean.toLowerCase() === 'me') return null;
    if (!isValidCentroid(centroid)) return null;

    const unit = normalizeVec(centroid);
    const w = Math.max(1, Math.min(20, Number(weight) || 1));
    const existing = this.profiles.find(p => p.name.toLowerCase() === clean.toLowerCase());
    if (existing && existing.centroid.length === unit.length) {
      const prevW = Math.min(40, existing.samples);
      const merged = existing.centroid.map((v, i) => (v * prevW + unit[i] * w) / (prevW + w));
      existing.centroid = normalizeVec(merged);
      existing.samples += w;
      existing.name = clean;
      existing.updatedAt = Date.now();
    } else if (existing) {
      existing.centroid = unit;
      existing.samples = w;
      existing.updatedAt = Date.now();
    } else {
      this.profiles.push({
        id: `vp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        name: clean,
        centroid: unit,
        samples: w,
        updatedAt: Date.now()
      });
    }
    this.profiles.sort((a, b) => b.updatedAt - a.updatedAt);
    await this._save();
    return this.listProfiles();
  }

  async deleteProfile(id) {
    const idx = this.profiles.findIndex(p => p.id === id);
    if (idx < 0) return false;
    this.profiles.splice(idx, 1);
    await this._save();
    return true;
  }

  /**
   * Match a remote speaker centroid against saved voice profiles.
   * Uses a slightly gentler threshold when the profile name appears in the meeting's participant list.
   */
  matchCentroid(centroid, { participants = [], excludeNames = new Set() } = {}) {
    if (!isValidCentroid(centroid) || this.profiles.length === 0) return null;
    const partLower = (participants || []).map(p => String(p || '').trim().toLowerCase()).filter(Boolean);
    const isParticipant = name => {
      const nl = name.toLowerCase();
      return partLower.some(p => p === nl || p.startsWith(nl + ' ') || nl.startsWith(p + ' '));
    };

    let best = null;
    let bestSim = -1;
    let secondSim = -1;

    for (const prof of this.profiles) {
      if (excludeNames.has(prof.name.toLowerCase())) continue;
      if (prof.centroid.length !== centroid.length) continue;
      const sim = cosineSimilarity(centroid, prof.centroid);
      const inParts = isParticipant(prof.name);
      const threshold = inParts ? 0.85 : 0.91;
      if (sim >= threshold && sim > bestSim) {
        secondSim = bestSim;
        bestSim = sim;
        best = prof;
      } else if (sim > secondSim) {
        secondSim = sim;
      }
    }
    // Require clear separation margin when multiple profiles are close
    if (best && secondSim > 0 && bestSim - secondSim < 0.025) {
      return null;
    }
    return best ? { id: best.id, name: best.name, similarity: Number(bestSim.toFixed(4)) } : null;
  }
}

module.exports = { VoiceprintStore };
