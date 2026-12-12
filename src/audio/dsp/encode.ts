// Export encoders: PCM WAV (16-bit TPDF-dithered / 24-bit / 32-bit float) and MP3 (LAME).

import { Mp3Encoder } from '@breezystack/lamejs';

export type WavDepth = 16 | 24 | 32;

export function encodeWav(channels: Float32Array[], fs: number, depth: WavDepth): ArrayBuffer {
  const nch = channels.length;
  const len = channels[0].length;
  const bps = depth / 8;
  const dataBytes = len * nch * bps;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, depth === 32 ? 3 : 1, true);
  v.setUint16(22, nch, true);
  v.setUint32(24, fs, true);
  v.setUint32(28, fs * nch * bps, true);
  v.setUint16(32, nch * bps, true);
  v.setUint16(34, depth, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nch; c++) {
      const s = channels[c][i];
      if (depth === 32) {
        v.setFloat32(o, s, true);
      } else if (depth === 24) {
        const q = Math.max(-8388608, Math.min(8388607, Math.round(s * 8388607)));
        v.setUint8(o, q & 0xff);
        v.setUint8(o + 1, (q >> 8) & 0xff);
        v.setUint8(o + 2, (q >> 16) & 0xff);
      } else {
        const dither = (Math.random() - Math.random()) / 32768; // TPDF, ±1 LSB
        v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round((s + dither) * 32767))), true);
      }
      o += bps;
    }
  }
  return buf;
}

export function encodeMp3(
  channels: Float32Array[],
  fs: number,
  kbps: number,
  onProgress?: (p: number) => void,
): Uint8Array {
  const nch = Math.min(2, channels.length);
  const enc = new Mp3Encoder(nch, fs, kbps);
  const len = channels[0].length;
  const block = 1152 * 8;
  const parts: Uint8Array[] = [];
  const toI16 = (src: Float32Array, start: number, end: number) => {
    const out = new Int16Array(end - start);
    for (let i = start; i < end; i++) out[i - start] = Math.max(-32768, Math.min(32767, Math.round(src[i] * 32767)));
    return out;
  };
  for (let s = 0; s < len; s += block) {
    const e = Math.min(len, s + block);
    const l = toI16(channels[0], s, e);
    const chunk = nch === 2 ? enc.encodeBuffer(l, toI16(channels[1], s, e)) : enc.encodeBuffer(l);
    if (chunk.length) parts.push(new Uint8Array(chunk));
    if (onProgress && (s / block) % 16 === 0) onProgress(s / len);
  }
  const tail = enc.flush();
  if (tail.length) parts.push(new Uint8Array(tail));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  onProgress?.(1);
  return out;
}
