// Neural noise suppression with RNNoise (Xiph / Jean-Marc Valin's recurrent-network
// denoiser) compiled to WebAssembly. Runs fully on-device inside the DSP worker.

import { Rnnoise } from '@shiguredo/rnnoise-wasm';

let rnnoisePromise: Promise<Rnnoise> | null = null;
const getRnnoise = () => (rnnoisePromise ??= Rnnoise.load());

/** Measured algorithmic latency of the RNNoise build, in samples (two 10 ms frames, measured). */
export const RNNOISE_LATENCY = 960;

export interface DenoiseResult {
  audio: Float32Array;
  /** Voice-activity probability per 10 ms frame (0..1). */
  vad: Float32Array;
}

/**
 * Denoise a 48 kHz mono signal. `amount` blends between the dry input (0) and
 * the fully denoised output (1). Latency is compensated so the output is sample-aligned.
 */
export async function denoise(
  input: Float32Array,
  amount: number,
  onProgress?: (p: number) => void,
): Promise<DenoiseResult> {
  const rn = await getRnnoise();
  const F = rn.frameSize; // 480 @ 48 kHz
  const state = rn.createDenoiseState();
  const L = RNNOISE_LATENCY;
  const total = input.length + L;
  const frames = Math.ceil(total / F);
  const wet = new Float32Array(frames * F);
  const vad = new Float32Array(frames);
  const frame = new Float32Array(F);
  try {
    for (let f = 0; f < frames; f++) {
      const off = f * F;
      for (let i = 0; i < F; i++) {
        const idx = off + i;
        frame[i] = idx < input.length ? input[idx] * 32768 : 0;
      }
      vad[f] = state.processFrame(frame);
      for (let i = 0; i < F; i++) wet[off + i] = frame[i] / 32768;
      if (onProgress && (f & 255) === 0) onProgress(f / frames);
    }
  } finally {
    state.destroy();
  }
  const out = new Float32Array(input.length);
  const a = Math.min(1, Math.max(0, amount));
  for (let i = 0; i < input.length; i++) out[i] = a * wet[i + L] + (1 - a) * input[i];
  onProgress?.(1);
  return { audio: out, vad };
}
