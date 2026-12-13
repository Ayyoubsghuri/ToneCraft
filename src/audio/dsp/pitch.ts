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
  // octave-error repair: a frame an octave away from its local voiced median is folded back
  for (let f = 0; f < frames; f++) {
    if (!(sm[f] > 0)) continue;
    win.length = 0;
    for (let k = -12; k <= 12; k++) if (sm[f + k] > 0) win.push(sm[f + k]);
    win.sort((p, q) => p - q);
    const med = win[win.length >> 1];
    const r = sm[f] / med;
    if (r > 1.7 && r < 2.3) sm[f] /= 2;
    else if (r > 0.43 && r < 0.59) sm[f] *= 2;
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

/**
 * TD-PSOLA resynthesis applying a time-varying pitch ratio.
 *
 * - Analysis marks are locked to the real waveform: each next mark is one period after the
 *   previous one, refined by cross-correlation with the previous cycle, so grains are truly
 *   pitch-synchronous even when the f0 estimate is slightly off (no phasey "second voice").
 * - Only voiced segments are resynthesised; everything else (breaths, consonants, silence) is
 *   the untouched input, joined with short equal-power crossfades.
 * - At a ratio of 1 the synthesis marks coincide with the analysis marks, so an uncorrected
 *   note is reconstructed exactly.
 */
export function psola(x: Float32Array, fs: number, track: PitchTrack, semis: Float32Array): Float32Array {
  const n = x.length;
  const hop = track.hop;
  const F = track.f0.length;
  const frameAt = (t: number) => Math.min(F - 1, Math.max(0, Math.round(t / hop)));
  const out = x.slice();

  // voiced segments in samples
  const segs: [number, number][] = [];
  for (let i = 0; i < F; ) {
    if (!(track.f0[i] > 0)) {
      i++;
      continue;
    }
    let j = i;
    while (j < F && track.f0[j] > 0) j++;
    const a = i * hop;
    const b = Math.min(n, j * hop);
    // skip segments without any meaningful correction or too short to hold a few periods
    let maxCorr = 0;
    for (let k = i; k < j; k++) maxCorr = Math.max(maxCorr, Math.abs(semis[k]));
    if (b - a > fs * 0.03 && maxCorr > 0.005) segs.push([a, b]);
    i = j;
  }

  const periodAt = (t: number) => fs / track.f0[frameAt(t)];
  const ncc = (p: number, q: number, L: number) => {
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let k = 0; k < L; k++) {
      const u = x[p + k];
      const v = x[q + k];
      xy += u * v;
      xx += u * u;
      yy += v * v;
    }
    return xy / Math.sqrt(xx * yy + 1e-12);
  };

  const fade = Math.round(fs * 0.008);
  for (const [a, b] of segs) {
    // ---- analysis marks locked to the waveform
    const T0 = periodAt(a);
    let m0 = a;
    let best = -1;
    for (let k = a; k < Math.min(b, a + T0); k++) {
      if (Math.abs(x[k]) > best) {
        best = Math.abs(x[k]);
        m0 = k;
      }
    }
    const marks: number[] = [m0];
    while (true) {
      const prev = marks[marks.length - 1];
      const T = periodAt(prev);
      const guess = Math.round(prev + T);
      if (guess >= b) break;
      const L = Math.round(T);
      const r = Math.max(1, Math.round(T * 0.12));
      let bestK = guess;
      let bestC = -Infinity;
      if (prev - (L >> 1) >= 0 && guess + r + L < n) {
        for (let k = guess - r; k <= guess + r; k++) {
          const c = ncc(prev - (L >> 1), k - (L >> 1), L);
          if (c > bestC) {
            bestC = c;
            bestK = k;
          }
        }
      }
      marks.push(bestC > 0.3 ? bestK : guess);
    }
    if (marks.length < 3) continue;

    // ---- synthesis over [a, b)
    const len = b - a;
    const acc = new Float32Array(len);
    const wsum = new Float32Array(len);
    const addGrain = (src: number, dst: number, left: number, right: number) => {
      for (let k = -left; k < right; k++) {
        const si = src + k;
        const di = dst + k - a;
        if (si < 0 || si >= n || di < 0 || di >= len) continue;
        const w = k < 0 ? 0.5 + 0.5 * Math.cos((Math.PI * k) / left) : 0.5 + 0.5 * Math.cos((Math.PI * k) / right);
        acc[di] += x[si] * w;
        wsum[di] += w;
      }
    };
    let mi = 0;
    let ts = marks[0];
    while (ts < b) {
      while (mi + 1 < marks.length && Math.abs(marks[mi + 1] - ts) <= Math.abs(marks[mi] - ts)) mi++;
      const ta = marks[mi];
      const left = mi > 0 ? ta - marks[mi - 1] : marks[1] - marks[0];
      const right = mi + 1 < marks.length ? marks[mi + 1] - ta : left;
      const ratio = Math.pow(2, semis[frameAt(ts)] / 12);
      addGrain(ta, Math.round(ts), left, right);
      // next synthesis mark: the local analysis period scaled by the pitch ratio
      ts += right / ratio;
    }
    // the ends of the segment (before the first / after the last mark) keep the original
    for (let i = 0; i < len; i++) acc[i] = wsum[i] > 0.25 ? acc[i] / wsum[i] : x[a + i];

    // ---- crossfade into the untouched signal at both edges
    for (let i = 0; i < len; i++) {
      const e = Math.min(i, len - 1 - i);
      const g = e >= fade ? 1 : Math.sin(((e / fade) * Math.PI) / 2) ** 2;
      out[a + i] = x[a + i] * (1 - g) + acc[i] * g;
    }
  }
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
