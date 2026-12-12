// Automatic vocal ↔ instrumental alignment.
// A phone recording made over a beat playing on speakers captures the beat's "bleed".
// We locate it with weighted GCC-PHAT cross-correlation (robust to the phone mic's
// colouring and to the voice on top), giving sample-accurate offset estimation.

import { decimate } from './biquad';
import { FFT, nextPow2 } from './fft';

export interface SyncResult {
  offset: number; // seconds: beat time at which vocal sample 0 sits
  confidence: number; // peak-to-noise ratio of the correlation; > ~6 is reliable
}

export function detectOffset(vocal: Float32Array, beat: Float32Array, fs: number, maxVocalSec = 60): SyncResult {
  const D = 8; // 48 kHz -> 6 kHz
  const sr = fs / D;
  const v = decimate(vocal.subarray(0, Math.min(vocal.length, Math.round(maxVocalSec * fs))), fs, D);
  const b = decimate(beat, fs, D);
  const N = nextPow2(v.length + b.length);
  const fft = FFT.get(N);
  const vr = new Float64Array(N);
  const vi = new Float64Array(N);
  const br = new Float64Array(N);
  const bi = new Float64Array(N);
  vr.set(v);
  br.set(b);
  fft.forward(vr, vi);
  fft.forward(br, bi);
  const beta = 0.75; // partial whitening (PHAT-beta)
  const lo = Math.floor((80 / sr) * N);
  const hi = Math.floor((2800 / sr) * N);
  for (let k = 0; k < N; k++) {
    const kk = k <= N / 2 ? k : N - k;
    if (kk < lo || kk > hi) {
      vr[k] = 0;
      vi[k] = 0;
      continue;
    }
    // conj(V) * B
    const re = vr[k] * br[k] + vi[k] * bi[k];
    const im = vr[k] * bi[k] - vi[k] * br[k];
    const mag = Math.pow(Math.hypot(re, im), beta) || 1;
    vr[k] = re / mag;
    vi[k] = im / mag;
  }
  fft.inverse(vr, vi);
  // c[k] peaks at k = offset (beat time of vocal sample 0); negative lags wrap around.
  const maxNeg = Math.min(Math.round(20 * sr), N / 2);
  let best = 0;
  let bestV = -Infinity;
  let sum = 0;
  let sum2 = 0;
  let cnt = 0;
  const consider = (lag: number, idx: number) => {
    const val = vr[idx];
    sum += Math.abs(val);
    sum2 += val * val;
    cnt++;
    if (val > bestV) {
      bestV = val;
      best = lag;
    }
  };
  for (let lag = 0; lag < b.length; lag++) consider(lag, lag);
  for (let lag = -1; lag >= -maxNeg; lag--) consider(lag, N + lag);
  const mean = sum / cnt;
  const std = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
  // refine with parabolic interpolation
  const idx = (lag: number) => (lag >= 0 ? lag : N + lag);
  const a = vr[idx(best - 1)];
  const c = vr[idx(best + 1)];
  const den = a - 2 * bestV + c;
  const frac = den !== 0 ? (0.5 * (a - c)) / den : 0;
  return { offset: (best + Math.max(-0.5, Math.min(0.5, frac))) / sr, confidence: (bestV - mean) / (std || 1) };
}
