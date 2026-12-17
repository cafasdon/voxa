'use strict';

const fs = require('fs');
const path = require('path');
const { SAMPLE_RATE } = require('./audio-dsp');

/**
 * Lightweight incremental 16 kHz mono 16-bit PCM WAV recorder for optional local meeting playback.
 * Writes a placeholder 44-byte RIFF header at start and patches exact byte sizes on close.
 */
class MeetingAudioRecorder {
  constructor(filePath) {
    this.filePath = filePath;
    this.fd = null;
    this.dataBytes = 0;
    this.closed = false;
    this._rem = Buffer.alloc(0);
  }

  appendStreamBytes(bytes) {
    if (this.closed || this.fd === null || !bytes || bytes.length === 0) return;
    const combined = this._rem.length ? Buffer.concat([this._rem, bytes]) : bytes;
    const usable = Math.floor(combined.length / 4) * 4;
    if (usable > 0) {
      this._rem = combined.subarray(usable);
      this.appendInterleavedStereo(combined.subarray(0, usable));
    } else {
      this._rem = combined;
    }
  }

  open() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.fd = fs.openSync(this.filePath, 'w');
    const hdr = this._buildHeader(0);
    fs.writeSync(this.fd, hdr, 0, 44, 0);
    this.dataBytes = 0;
    this.closed = false;
  }

  /**
   * Append synchronized interleaved stereo Int16 (L=mic, R=sys) mixed down cleanly to mono 16 kHz PCM.
   */
  appendInterleavedStereo(buf) {
    if (this.closed || this.fd === null || !buf || buf.length < 4) return;
    const pairs = Math.floor(buf.length / 4);
    const mono = Buffer.allocUnsafe(pairs * 2);
    for (let i = 0; i < pairs; i++) {
      const mic = buf.readInt16LE(i * 4);
      const sys = buf.readInt16LE(i * 4 + 2);
      // Soft-sum preserving full clarity when one channel is silent and avoiding clipping on overlap
      let mixed = mic + sys;
      if (mixed > 32767) mixed = 32767;
      else if (mixed < -32768) mixed = -32768;
      mono.writeInt16LE(mixed, i * 2);
    }
    try {
      fs.writeSync(this.fd, mono, 0, mono.length);
      this.dataBytes += mono.length;
    } catch {}
  }

  close() {
    if (this.closed || this.fd === null) return this.dataBytes > 0 ? this.filePath : '';
    this.closed = true;
    const fd = this.fd;
    this.fd = null;
    try {
      const hdr = this._buildHeader(this.dataBytes);
      fs.writeSync(fd, hdr, 0, 44, 0);
    } catch {}
    try { fs.closeSync(fd); } catch {}
    if (this.dataBytes === 0) {
      try { fs.unlinkSync(this.filePath); } catch {}
      return '';
    }
    return this.filePath;
  }

  _buildHeader(dataSize) {
    const hdr = Buffer.alloc(44);
    const capped = Math.min(0x7FFFFFF0, Math.max(0, dataSize));
    hdr.write('RIFF', 0);
    hdr.writeUInt32LE(36 + capped, 4);
    hdr.write('WAVE', 8);
    hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);               // PCM
    hdr.writeUInt16LE(1, 22);               // mono
    hdr.writeUInt32LE(SAMPLE_RATE, 24);     // 16000 Hz
    hdr.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
    hdr.writeUInt16LE(2, 32);               // block align
    hdr.writeUInt16LE(16, 34);              // bits per sample
    hdr.write('data', 36);
    hdr.writeUInt32LE(capped, 40);
    return hdr;
  }
}

module.exports = { MeetingAudioRecorder };
