// Scale-aware pitch correction:
//   1. YIN fundamental-frequency tracking (FFT-accelerated difference function) on a 16 kHz copy.
//   2. Target-note computation with adjustable strength and retune speed.
//   3. TD-PSOLA (time-domain pitch-synchronous overlap-add) resynthesis at 48 kHz,
//      which shifts pitch while preserving timing and formants.

import { decimate } from './biquad';
import { FFT } from './fft';
import type { ScaleName } from '../params';

const SCALES: Record<ScaleName, number[]> = {
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

export interface PitchTrack {
  hop: number; // in samples at the original rate
  f0: Float32Array; // Hz, 0 = unvoiced
}

/** YIN pitch tracker. Returns f0 per hop (original-rate samples). */
export function trackPitch(x: Float32Array, fs: number, onProgress?: (p: number) => void): PitchTrack {
  const D = Math.max(1, Math.round(fs / 16000));
  const y = D > 1 ? decimate(x, fs, D) : x;
  const sr = fs / D;
  const W = 1024; // 64 ms integration window
  const hopD = 128; // 8 ms
  const tauMin = Math.floor(sr / 1000); // 1000 Hz
  const tauMax = Math.ceil(sr / 65); // 65 Hz
  const N = 2048;
  const fft = FFT.get(N);
  const frames = Math.max(0, Math.floor((y.length - W - tauMax) / hopD));
  const f0 = new Float32Array(frames);
  const ar = new Float64Array(N);
  const ai = new Float64Array(N);
  const br = new Float64Array(N);
  const bi = new Float64Array(N);
  const d = new Float64Array(tauMax + 1);
  const prefix = new Float64Array(y.length + 1);
  for (let i = 0; i < y.length; i++) prefix[i + 1] = prefix[i] + y[i] * y[i];

  let globalPeak = 0;
  for (let i = 0; i < y.length; i++) globalPeak = Math.max(globalPeak, Math.abs(y[i]));
  const energyGate = Math.pow(globalPeak * 0.02, 2) * W; // ~ -34 dB below peak

  for (let f = 0; f < frames; f++) {
    const s = f * hopD;
    const e0 = prefix[s + W] - prefix[s];
    if (e0 < energyGate) {
      f0[f] = 0;
      continue;
    }
    // r(tau) = sum_{j<W} y[s+j] * y[s+j+tau], via FFT cross-correlation
    ar.fill(0);
    ai.fill(0);
    br.fill(0);
    bi.fill(0);
    for (let j = 0; j < W; j++) ar[j] = y[s + j];
    for (let j = 0; j < W + tauMax && s + j < y.length; j++) br[j] = y[s + j];
    fft.forward(ar, ai);
    fft.forward(br, bi);
    for (let k = 0; k < N; k++) {
      // conj(A) * B
      const re = ar[k] * br[k] + ai[k] * bi[k];
      const im = ar[k] * bi[k] - ai[k] * br[k];
      ar[k] = re;
      ai[k] = im;
    }
    fft.inverse(ar, ai);
    // difference function and cumulative-mean normalisation
    let running = 0;
    d[0] = 1;
    let best = -1;
    for (let tau = 1; tau <= tauMax; tau++) {
      const eTau = prefix[s + tau + W] - prefix[s + tau];
      const diff = e0 + eTau - 2 * ar[tau];
      running += diff;
      d[tau] = running > 0 ? (diff * tau) / running : 1;
    }
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (d[tau] < 0.15) {
        while (tau + 1 < tauMax && d[tau + 1] < d[tau]) tau++;
        best = tau;
        break;
      }
    }
    if (best < 0) {
      f0[f] = 0;
      continue;
    }
    // parabolic interpolation
    const a = d[best - 1];
    const b = d[best];
    const c = d[best + 1];
    const den = a - 2 * b + c;
    const shift = den !== 0 ? (0.5 * (a - c)) / den : 0;
    f0[f] = sr / (best + Math.max(-1, Math.min(1, shift)));
    if (onProgress && (f & 511) === 0) onProgress(f / frames);
  }
  // 5-point median smoothing and removal of isolated voiced blips
  const sm = new Float32Array(frames);
  const win: number[] = [];
  for (let f = 0; f < frames; f++) {
    win.length = 0;
    for (let k = -2; k <= 2; k++) {
      const v = f0[f + k];
      if (v !== undefined) win.push(v);
    }
    win.sort((p, q) => p - q);
    sm[f] = f0[f] > 0 ? win[win.length >> 1] || f0[f] : 0;
  }
  return { hop: hopD * D, f0: sm };
}

const hzToMidi = (f: number) => 69 + 12 * Math.log2(f / 440);

/** Correction in semitones per pitch frame. */
export function correctionCurve(
  track: PitchTrack,
  fs: number,
  key: number,
  scale: ScaleName,
  strength: number,
  speedMs: number,
): Float32Array {
  const notes = SCALES[scale].map((n) => (n + key) % 12);
  const out = new Float32Array(track.f0.length);
  const frameSec = track.hop / fs;
  const alpha = speedMs <= 0 ? 1 : 1 - Math.exp(-frameSec / (speedMs / 1000));
  let smoothTarget = NaN;
  for (let i = 0; i < track.f0.length; i++) {
    const f = track.f0[i];
    if (f <= 0) {
      out[i] = 0;
      smoothTarget = NaN;
      continue;
    }
    const m = hzToMidi(f);
    // nearest scale note
    let target = m;
    let bestDist = Infinity;
    const base = Math.floor(m);
    for (let o = -2; o <= 2; o++) {
      const cand = base + o;
      if (notes.includes(((cand % 12) + 12) % 12)) {
        const dist = Math.abs(cand - m);
        if (dist < bestDist) {
          bestDist = dist;
          target = cand;
        }
      }
    }
    // retune speed: the target glides from the sung pitch toward the scale note
    const desired = target - m;
    smoothTarget = Number.isNaN(smoothTarget) ? desired * alpha : smoothTarget + (desired - smoothTarget) * alpha;
    out[i] = smoothTarget * strength;
  }
  return out;
}

/** TD-PSOLA resynthesis applying a time-varying pitch ratio. */
export function psola(x: Float32Array, fs: number, track: PitchTrack, semis: Float32Array): Float32Array {
  const n = x.length;
  const hop = track.hop;
  const frameAt = (t: number) => Math.min(track.f0.length - 1, Math.max(0, Math.round(t / hop)));
  const unvoicedPeriod = Math.round(fs * 0.005);
  const periodAt = (t: number) => {
    const f = track.f0[frameAt(t)];
    return f > 0 ? fs / f : unvoicedPeriod;
  };
  const voicedAt = (t: number) => track.f0[frameAt(t)] > 0;

  // 1) analysis pitch marks, one local period apart. Grains only need to be pitch-synchronous
  //    (consecutive marks exactly one period apart), not aligned to a waveform feature —
  //    peak-picking jitters on real voices, so marks follow the (sub-sample accurate) f0 track.
  const marks: number[] = [];
  const markPeriod: number[] = [];
  for (let m = 0; m < n; ) {
    const T = periodAt(m);
    marks.push(Math.round(m));
    markPeriod.push(Math.max(16, Math.min(Math.round(T), Math.round(fs / 50))));
    m += T;
  }

  // 2) synthesis
  const out = new Float32Array(n);
  const wsum = new Float32Array(n);
  let mi = 0; // search pointer into marks
  let ts = 0;
  while (ts < n) {
    while (mi + 1 < marks.length && Math.abs(marks[mi + 1] - ts) <= Math.abs(marks[mi] - ts)) mi++;
    const ta = marks[mi];
    const T = markPeriod[mi];
    const voiced = voicedAt(ta) && voicedAt(ts);
    const ratio = voiced ? Math.pow(2, semis[frameAt(ts)] / 12) : 1;
    const centre = voiced ? Math.round(ts) : ta; // unvoiced: copy grains in place (perfect reconstruction)
    for (let k = -T; k < T; k++) {
      const si = ta + k;
      const di = centre + k;
      if (si < 0 || si >= n || di < 0 || di >= n) continue;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * k) / T);
      out[di] += x[si] * w;
      wsum[di] += w;
    }
    if (voiced) {
      ts += periodAt(ts) / ratio;
    } else {
      // advance to the next analysis mark after the current position
      while (mi + 1 < marks.length && marks[mi] <= ts) mi++;
      ts = marks[mi] > ts ? marks[mi] : n;
    }
  }
  for (let i = 0; i < n; i++) out[i] = wsum[i] > 0.15 ? out[i] / wsum[i] : out[i];
  return out;
}

export interface PitchResult {
  audio: Float32Array;
  hop: number;
  f0: Float32Array; // detected Hz per frame (0 = unvoiced)
  semis: Float32Array; // applied correction in semitones per frame
}

export function pitchCorrect(
  x: Float32Array,
  fs: number,
  opts: { key: number; scale: ScaleName; strength: number; speedMs: number },
  onProgress?: (p: number) => void,
): PitchResult {
  const track = trackPitch(x, fs, (p) => onProgress?.(p * 0.6));
  const semis = correctionCurve(track, fs, opts.key, opts.scale, opts.strength, opts.speedMs);
  onProgress?.(0.65);
  const audio = psola(x, fs, track, semis);
  onProgress?.(1);
  return { audio, hop: track.hop, f0: track.f0, semis };
}

/** Median detected pitch and the key/scale estimate via pitch-class histogram (Krumhansl profiles). */
export function estimateKey(x: Float32Array, fs: number): { key: number; scale: 'major' | 'minor'; confidence: number } {
  const track = trackPitch(x, fs);
  const hist = new Float64Array(12);
  for (const f of track.f0) if (f > 0) hist[((Math.round(hzToMidi(f)) % 12) + 12) % 12] += 1;
  const major = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const minor = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const corr = (a: number[], b: Float64Array) => {
    const ma = a.reduce((s, v) => s + v, 0) / 12;
    const mb = b.reduce((s, v) => s + v, 0) / 12;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < 12; i++) {
      num += (a[i] - ma) * (b[i] - mb);
      da += (a[i] - ma) ** 2;
      db += (b[i] - mb) ** 2;
    }
    return num / Math.sqrt(da * db || 1);
  };
  let best = { key: 0, scale: 'major' as 'major' | 'minor', confidence: -2 };
  for (let k = 0; k < 12; k++) {
    for (const [name, prof] of [
      ['major', major],
      ['minor', minor],
    ] as const) {
      const rot = prof.map((_, i) => prof[(i - k + 12) % 12]);
      const c = corr(rot, hist);
      if (c > best.confidence) best = { key: k, scale: name, confidence: c };
    }
  }
  return best;
}
