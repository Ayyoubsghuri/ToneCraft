// Breath control: uses RNNoise's per-10 ms voice-activity probability to find frames that
// contain no singing (breaths, lip noise, room tone between phrases) and turns them down
// smoothly. Voiced frames are untouched.

export function breathControl(x: Float32Array, vad: Float32Array, fs: number, reductionDb: number): Float32Array {
  if (reductionDb <= 0) return x;
  const F = 480; // RNNoise frame
  const floor = Math.pow(10, -reductionDb / 20);
  // target gain per frame: fully open when vad >= 0.6, fully reduced when vad <= 0.15
  const tgt = new Float32Array(vad.length);
  for (let f = 0; f < vad.length; f++) {
    const v = Math.min(1, Math.max(0, (vad[f] - 0.15) / 0.45));
    tgt[f] = floor + (1 - floor) * v;
  }
  // look-ahead: open 30 ms before voice starts so consonant onsets survive
  const look = 3;
  const opened = new Float32Array(vad.length);
  for (let f = 0; f < vad.length; f++) {
    let m = tgt[f];
    for (let k = 1; k <= look && f + k < vad.length; k++) m = Math.max(m, tgt[f + k]);
    opened[f] = m;
  }
  const out = new Float32Array(x.length);
  const atk = Math.exp(-1 / (0.005 * fs));
  const rel = Math.exp(-1 / (0.08 * fs));
  let g = 1;
  for (let i = 0; i < x.length; i++) {
    const t = opened[Math.min(opened.length - 1, Math.floor(i / F))] ?? 1;
    g = t > g ? atk * g + (1 - atk) * t : rel * g + (1 - rel) * t;
    out[i] = x[i] * g;
  }
  return out;
}
