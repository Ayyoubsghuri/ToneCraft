// ITU-R BS.1770-4 / EBU R128 loudness measurement: integrated LUFS, loudness range,
// max momentary / short-term loudness, sample peak and 4x-oversampled true peak.

import { type BiquadCoefs, filter } from './biquad';

export interface LoudnessReport {
  integrated: number; // LUFS
  lra: number; // LU
  maxMomentary: number; // LUFS
  maxShortTerm: number; // LUFS
  samplePeak: number; // dBFS
  truePeak: number; // dBTP
  rms: number; // dBFS
}

function kShelf(fs: number): BiquadCoefs {
  const G = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / fs);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

function kHighpass(fs: number): BiquadCoefs {
  const f0 = 38.13547087602444;
  const Q = 0.5003270373238773;
  const K = Math.tan((Math.PI * f0) / fs);
  const a0 = 1 + K / Q + K * K;
  return { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 };
}

export function kWeight(x: Float32Array, fs: number): Float32Array {
  return filter(filter(x, kShelf(fs)), kHighpass(fs));
}

const toLufs = (ms: number) => -0.691 + 10 * Math.log10(Math.max(ms, 1e-20));

/** Mean-square block series (summed over channels) with the given window/step in seconds. */
function blockPowers(prefix: Float64Array, fs: number, win: number, step: number): number[] {
  const W = Math.round(win * fs);
  const S = Math.round(step * fs);
  const n = prefix.length - 1;
  const out: number[] = [];
  for (let s = 0; s + W <= n; s += S) out.push((prefix[s + W] - prefix[s]) / W);
  if (out.length === 0 && n > 0) out.push(prefix[n] / n);
  return out;
}

function gatedMean(powers: number[], relGate: number): number {
  const abs = powers.filter((p) => toLufs(p) > -70);
  if (!abs.length) return -Infinity;
  const ungated = abs.reduce((a, b) => a + b, 0) / abs.length;
  const thr = toLufs(ungated) + relGate;
  const rel = abs.filter((p) => toLufs(p) > thr);
  if (!rel.length) return -Infinity;
  return toLufs(rel.reduce((a, b) => a + b, 0) / rel.length);
}

// 4x oversampling interpolation filter (windowed sinc, 24 taps per phase).
const OS = 4;
const TAPS_PER_PHASE = 24;
const osTaps: Float64Array[] = (() => {
  const N = OS * TAPS_PER_PHASE;
  const h = new Float64Array(N);
  const c = (N - 1) / 2;
  for (let i = 0; i < N; i++) {
    const t = (i - c) / OS;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (N - 1));
    h[i] = sinc * w;
  }
  const phases: Float64Array[] = [];
  for (let p = 0; p < OS; p++) {
    const ph = new Float64Array(TAPS_PER_PHASE);
    let sum = 0;
    for (let k = 0; k < TAPS_PER_PHASE; k++) {
      ph[k] = h[k * OS + p];
      sum += ph[k];
    }
    for (let k = 0; k < TAPS_PER_PHASE; k++) ph[k] /= sum; // unity DC gain per phase
    phases.push(ph);
  }
  return phases;
})();

export function truePeak(x: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
  }
  // Only examine the neighbourhood of loud samples (inter-sample peaks can exceed sample peaks by ~3 dB max)
  const thr = peak * 0.5;
  for (let n = TAPS_PER_PHASE; n < x.length; n++) {
    if (Math.abs(x[n - TAPS_PER_PHASE / 2]) < thr && Math.abs(x[n - TAPS_PER_PHASE / 2 - 1]) < thr) continue;
    for (let p = 0; p < OS; p++) {
      const ph = osTaps[p];
      let y = 0;
      for (let k = 0; k < TAPS_PER_PHASE; k++) y += ph[k] * x[n - k];
      const a = Math.abs(y);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

export function measureLoudness(channels: Float32Array[], fs: number): LoudnessReport {
  const len = channels[0]?.length ?? 0;
  const prefix = new Float64Array(len + 1);
  let sp = 0;
  let tp = 0;
  let sq = 0;
  for (const ch of channels) {
    const k = kWeight(ch, fs);
    let acc = 0;
    for (let i = 0; i < len; i++) {
      acc += k[i] * k[i];
      prefix[i + 1] += acc;
      const a = Math.abs(ch[i]);
      if (a > sp) sp = a;
      sq += ch[i] * ch[i];
    }
    tp = Math.max(tp, truePeak(ch));
  }
  // prefix currently holds per-channel cumulative sums added together — that's the channel sum we need.
  const m = blockPowers(prefix, fs, 0.4, 0.1);
  const st = blockPowers(prefix, fs, 3, 0.1);
  const integrated = gatedMean(m, -10);
  // LRA (EBU Tech 3342)
  let lra = 0;
  const stAbs = st.filter((p) => toLufs(p) > -70);
  if (stAbs.length > 2) {
    const ung = toLufs(stAbs.reduce((a, b) => a + b, 0) / stAbs.length);
    const rel = stAbs
      .filter((p) => toLufs(p) > ung - 20)
      .map(toLufs)
      .sort((a, b) => a - b);
    if (rel.length > 2) {
      const q = (f: number) => rel[Math.min(rel.length - 1, Math.round(f * (rel.length - 1)))];
      lra = q(0.95) - q(0.1);
    }
  }
  const db = (v: number) => 20 * Math.log10(Math.max(v, 1e-12));
  return {
    integrated,
    lra,
    maxMomentary: m.length ? Math.max(...m.map(toLufs)) : -Infinity,
    maxShortTerm: st.length ? Math.max(...st.map(toLufs)) : -Infinity,
    samplePeak: db(sp),
    truePeak: db(tp),
    rms: 10 * Math.log10(Math.max(sq / Math.max(1, len * channels.length), 1e-24)),
  };
}
