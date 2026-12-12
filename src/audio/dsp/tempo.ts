// Tempo estimation of the instrumental from its spectral-flux onset envelope.

import { decimate } from './biquad';
import { FFT, hann } from './fft';

export function estimateBpm(x: Float32Array, fs: number): { bpm: number; confidence: number } {
  const D = 4;
  const y = decimate(x.subarray(0, Math.min(x.length, fs * 90)), fs, D);
  const sr = fs / D;
  const N = 1024;
  const hop = 256;
  const fft = FFT.get(N);
  const w = hann(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  let prev = new Float64Array(N / 2);
  const env: number[] = [];
  for (let s = 0; s + N < y.length; s += hop) {
    for (let i = 0; i < N; i++) {
      re[i] = y[s + i] * w[i];
      im[i] = 0;
    }
    fft.forward(re, im);
    const cur = new Float64Array(N / 2);
    let flux = 0;
    for (let k = 1; k < N / 2; k++) {
      cur[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
      const d = cur[k] - prev[k];
      if (d > 0) flux += d;
    }
    prev = cur;
    env.push(flux);
  }
  if (env.length < 64) return { bpm: 120, confidence: 0 };
  // remove local mean
  const fr = sr / hop;
  const k = Math.round(fr * 0.5);
  const e = env.map((v, i) => {
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, i - k); j < Math.min(env.length, i + k); j++) {
      s += env[j];
      c++;
    }
    return Math.max(0, v - s / c);
  });
  let bestBpm = 120;
  let bestScore = -Infinity;
  let total = 0;
  let count = 0;
  for (let bpm = 70; bpm <= 180; bpm += 0.5) {
    const lag = (60 / bpm) * fr;
    let score = 0;
    for (const mult of [1, 2, 4]) {
      const L = lag * mult;
      const l0 = Math.floor(L);
      const f = L - l0;
      let acc = 0;
      for (let i = 0; i + l0 + 1 < e.length; i++) acc += e[i] * (e[i + l0] * (1 - f) + e[i + l0 + 1] * f);
      score += acc / mult;
    }
    // mild log-Gaussian prior around 110 BPM
    score *= Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 0.9, 2));
    total += score;
    count++;
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  return { bpm: Math.round(bestBpm * 2) / 2, confidence: bestScore / (total / count) };
}
