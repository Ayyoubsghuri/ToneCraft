// RBJ audio-EQ-cookbook biquads for offline (worker-side) processing.

export interface BiquadCoefs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export function lowpass(fs: number, f: number, q = Math.SQRT1_2): BiquadCoefs {
  const w = (2 * Math.PI * f) / fs;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  const a0 = 1 + al;
  return { b0: (1 - c) / 2 / a0, b1: (1 - c) / a0, b2: (1 - c) / 2 / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 };
}

export function highpass(fs: number, f: number, q = Math.SQRT1_2): BiquadCoefs {
  const w = (2 * Math.PI * f) / fs;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  const a0 = 1 + al;
  return { b0: (1 + c) / 2 / a0, b1: -(1 + c) / a0, b2: (1 + c) / 2 / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 };
}

export function bandpass(fs: number, f: number, q: number): BiquadCoefs {
  const w = (2 * Math.PI * f) / fs;
  const al = Math.sin(w) / (2 * q);
  const c = Math.cos(w);
  const a0 = 1 + al;
  return { b0: al / a0, b1: 0, b2: -al / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 };
}

/** Process a signal through a biquad (Direct Form II transposed). Returns a new array. */
export function filter(x: Float32Array, c: BiquadCoefs, out = new Float32Array(x.length)): Float32Array {
  let z1 = 0;
  let z2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = b0 * xi + z1;
    z1 = b1 * xi - a1 * y + z2;
    z2 = b2 * xi - a2 * y;
    out[i] = y;
  }
  return out;
}

/** Anti-aliased integer decimation (4th-order Butterworth-ish low-pass, then pick). */
export function decimate(x: Float32Array, fs: number, factor: number): Float32Array {
  const cut = (fs / factor) * 0.42;
  const y = filter(filter(x, lowpass(fs, cut, 0.5412)), lowpass(fs, cut, 1.3066));
  const out = new Float32Array(Math.floor(y.length / factor));
  for (let i = 0; i < out.length; i++) out[i] = y[i * factor];
  return out;
}
