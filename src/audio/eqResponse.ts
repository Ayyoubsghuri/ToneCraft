// Magnitude response of the vocal EQ, computed with the exact BiquadFilterNode formulas
// from the Web Audio specification — so the drawn curve is what the filters really do.

import type { EqParams } from './params';

type Coefs = [number, number, number, number, number, number]; // b0 b1 b2 a0 a1 a2

function coefs(type: 'highpass' | 'lowshelf' | 'peaking' | 'highshelf', fs: number, f0: number, q: number, g: number): Coefs {
  const w = (2 * Math.PI * f0) / fs;
  const c = Math.cos(w);
  const s = Math.sin(w);
  const A = Math.pow(10, g / 40);
  if (type === 'highpass') {
    const a = s / (2 * Math.pow(10, q / 20)); // Q in dB for low/high-pass
    return [(1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + a, -2 * c, 1 - a];
  }
  if (type === 'peaking') {
    const a = s / (2 * q);
    return [1 + a * A, -2 * c, 1 - a * A, 1 + a / A, -2 * c, 1 - a / A];
  }
  const aS = (s / 2) * Math.SQRT2; // shelf slope S = 1
  const k = 2 * aS * Math.sqrt(A);
  if (type === 'lowshelf')
    return [A * (A + 1 - (A - 1) * c + k), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - k), A + 1 + (A - 1) * c + k, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - k];
  return [A * (A + 1 + (A - 1) * c + k), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - k), A + 1 - (A - 1) * c + k, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - k];
}

function magDb([b0, b1, b2, a0, a1, a2]: Coefs, f: number, fs: number) {
  const w = (2 * Math.PI * f) / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2);
  const dr = a0 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di) + 1e-30);
}

export const HPF_Q_DB = -3.0103; // Butterworth (Q = 1/√2) expressed in dB

export function eqResponse(eq: EqParams, freqs: Float32Array, fs = 48000): Float32Array {
  const filters = [
    coefs('highpass', fs, eq.lowCut, HPF_Q_DB, 0),
    coefs('lowshelf', fs, eq.lowFreq, 0, eq.lowGain),
    coefs('peaking', fs, eq.mudFreq, 1.2, eq.mudGain),
    coefs('peaking', fs, eq.presenceFreq, 0.9, eq.presenceGain),
    coefs('highshelf', fs, eq.airFreq, 0, eq.airGain),
  ];
  const out = new Float32Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) for (const f of filters) out[i] += magDb(f, freqs[i], fs);
  return out;
}
