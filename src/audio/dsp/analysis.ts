// Vocal analysis used by the "Smart Assist": long-term average spectrum on voiced
// frames, dynamic range statistics and sibilance measurement. The result is mapped to
// EQ / compressor / de-esser settings — deterministic DSP measurements, not guesses.

import { FFT, hann } from './fft';

export interface VocalAnalysis {
  bands: Record<'boom' | 'mud' | 'body' | 'presence' | 'sibilance' | 'air', number>; // dB relative to 1 kHz-ish mid band
  levelP50: number; // dBFS, short-term RMS median on voiced frames
  levelP90: number;
  sibilanceExcess: number; // dB: 98th-percentile sibilance-band ratio
  noiseFloor: number; // dBFS 10th percentile of all frames
  crest: number; // dB
}

const BANDS: Record<keyof VocalAnalysis['bands'], [number, number]> = {
  boom: [80, 180],
  mud: [200, 500],
  body: [500, 1600],
  presence: [2000, 5000],
  sibilance: [5000, 9000],
  air: [10000, 16000],
};

export function analyzeVocal(x: Float32Array, fs: number, vad?: Float32Array): VocalAnalysis {
  const N = 2048;
  const hop = 1024;
  const fft = FFT.get(N);
  const w = hann(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const bandPow: Record<string, number> = {};
  for (const k of Object.keys(BANDS)) bandPow[k] = 0;
  const levels: number[] = [];
  const allLevels: number[] = [];
  const sibRatios: number[] = [];
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const binHz = fs / N;
  for (let s = 0; s + N < x.length; s += hop) {
    let e = 0;
    for (let i = 0; i < N; i++) {
      const v = x[s + i];
      e += v * v;
      re[i] = v * w[i];
      im[i] = 0;
    }
    const lvl = 10 * Math.log10(e / N + 1e-20);
    allLevels.push(lvl);
    const vf = vad ? vad[Math.floor((s + N / 2) / 480)] ?? 0 : 1;
    if (vf < 0.5 || lvl < 20 * Math.log10(peak + 1e-9) - 40) continue;
    levels.push(lvl);
    fft.forward(re, im);
    let total = 0;
    let sib = 0;
    for (let k = 1; k < N / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const f = k * binHz;
      total += p;
      if (f >= 5000 && f < 10000) sib += p;
      for (const [name, [lo, hi]] of Object.entries(BANDS)) if (f >= lo && f < hi) bandPow[name] += p / (hi - lo);
    }
    sibRatios.push(10 * Math.log10((sib + 1e-20) / (total + 1e-20)));
  }
  const ref = bandPow.body || 1e-20;
  const bands = Object.fromEntries(
    Object.entries(bandPow).map(([k, v]) => [k, 10 * Math.log10((v + 1e-30) / ref)]),
  ) as VocalAnalysis['bands'];
  const pct = (arr: number[], q: number) => {
    if (!arr.length) return -60;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  };
  return {
    bands,
    levelP50: pct(levels, 0.5),
    levelP90: pct(levels, 0.9),
    sibilanceExcess: pct(sibRatios, 0.98),
    noiseFloor: pct(allLevels, 0.1),
    crest: 20 * Math.log10(peak + 1e-9) - pct(levels, 0.5),
  };
}
