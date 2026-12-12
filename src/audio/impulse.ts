// Synthetic stereo impulse response for the convolution reverb: early reflections plus
// an exponentially decaying, decorrelated noise tail whose high frequencies are damped
// progressively over time (like air & wall absorption in a real room).

export function createImpulse(ctx: BaseAudioContext, decay: number, damping: number, seed = 1): AudioBuffer {
  const fs = ctx.sampleRate;
  const len = Math.max(1, Math.round(fs * Math.min(8, decay * 1.15 + 0.1)));
  const ir = ctx.createBuffer(2, len, fs);
  let s = seed * 9301 + 49297;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x3fffffff - 1;
  };
  const fHigh = 15000;
  const fLow = 15000 * (1 - damping) + 700 * damping;
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / fs;
      const env = Math.exp((-6.9 * t) / decay); // -60 dB at t = decay
      const fc = fHigh * Math.pow(fLow / fHigh, Math.min(1, t / decay));
      const a = 1 - Math.exp((-2 * Math.PI * fc) / fs);
      lp += a * (rand() - lp);
      const fadeIn = Math.min(1, t / 0.004);
      d[i] = lp * env * fadeIn;
    }
    // early reflections (different pattern per side for width)
    const taps = c === 0 ? [0.0071, 0.0113, 0.0187, 0.0251, 0.0337, 0.0419] : [0.0083, 0.0129, 0.0171, 0.0273, 0.0311, 0.0457];
    taps.forEach((tt, k) => {
      const i = Math.round(tt * fs);
      if (i < len) d[i] += (k % 2 ? -1 : 1) * 0.45 * Math.pow(0.82, k);
    });
    let e = 0;
    for (let i = 0; i < len; i++) e += d[i] * d[i];
    const norm = 1 / Math.sqrt(e || 1);
    for (let i = 0; i < len; i++) d[i] *= norm * 0.6;
  }
  return ir;
}
