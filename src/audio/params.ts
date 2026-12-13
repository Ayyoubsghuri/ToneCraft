// Every processing parameter of a ToneCraft session.
// The same object drives the real-time preview graph and the offline export render,
// so what you hear while mixing is exactly what gets exported.

export type ScaleName = 'chromatic' | 'major' | 'minor';

export interface EnhanceParams {
  /** RNNoise neural noise suppression (runs in a Web Worker, WASM). */
  denoise: boolean;
  /** 0..1 — how much of the denoised signal replaces the original. */
  denoiseAmount: number;
  /** Dynamic resonance control: amount of automatic cut on harsh 2–5 kHz build-ups, 0..1. */
  harshAmount: number;
  harshFreq: number;
  /** Breath control: dB of attenuation applied to non-voice frames (RNNoise voice-activity), 0 = off. */
  breath: number;
}

export interface GateParams {
  enabled: boolean;
  threshold: number; // dBFS
  range: number; // dB of attenuation when closed
  attack: number; // ms
  release: number; // ms
}

export interface SaturationParams {
  drive: number; // 0..1
  mix: number; // 0..1
}

export interface DoublerParams {
  mix: number; // 0..1
  spread: number; // 0..1 (delay/modulation depth)
}

export interface MultibandParams {
  enabled: boolean;
  lowX: number; // Hz crossover low/mid
  highX: number; // Hz crossover mid/high
  lowThr: number; // dBFS
  midThr: number;
  highThr: number;
  ratio: number;
}

/** Non-destructive vocal clip edits (times in seconds of the vocal clip). */
export interface EditParams {
  trimStart: number;
  trimEnd: number; // seconds removed from the end
  fadeIn: number;
  fadeOut: number;
  cuts: { start: number; end: number }[];
}

export interface PitchParams {
  enabled: boolean;
  key: number; // 0 = C … 11 = B
  scale: ScaleName;
  /** 0..1 — fraction of the distance to the target note that gets corrected. */
  strength: number;
  /** Retune time in ms (0 = hard/robotic, 200 = very natural). */
  speedMs: number;
}

export interface EqParams {
  lowCut: number; // Hz, 12 dB/oct high-pass
  lowGain: number; // dB, low shelf @ lowFreq
  lowFreq: number;
  mudGain: number; // dB, bell
  mudFreq: number;
  presenceGain: number; // dB, bell
  presenceFreq: number;
  airGain: number; // dB, high shelf
  airFreq: number;
}

export interface CompParams {
  enabled: boolean;
  threshold: number; // dBFS
  ratio: number;
  attack: number; // ms
  release: number; // ms
  knee: number; // dB
  makeup: number; // dB
}

export interface DeessParams {
  enabled: boolean;
  amount: number; // 0..1
  freq: number; // Hz — sibilance band start
}

export interface ReverbParams {
  mix: number; // 0..1 send level
  decay: number; // seconds (RT60)
  predelay: number; // ms
  damping: number; // 0..1, high-frequency damping of the tail
}

export interface DelayParams {
  mix: number; // 0..1
  /** Note division synced to tempo, or 'ms' to use timeMs. */
  division: '1/4' | '1/8' | '1/8d' | '1/16' | 'ms';
  timeMs: number;
  feedback: number; // 0..0.9
  tone: number; // Hz, low-pass in the feedback loop
}

export interface TrackParams {
  gain: number; // dB
  pan: number; // -1..1
  mute: boolean;
  solo: boolean;
}

export interface MasterParams {
  enabled: boolean;
  targetLufs: number;
  ceiling: number; // dBTP
  width: number; // 0..2 (1 = unchanged)
  lowTone: number; // dB low shelf @ 110 Hz
  lowMidGain: number; // dB bell
  lowMidFreq: number;
  highMidGain: number; // dB bell
  highMidFreq: number;
  highTone: number; // dB high shelf @ 9 kHz
  glue: number; // 0..1 bus compression amount
  /** Gain into the limiter, computed by the loudness optimizer. */
  drive: number; // dB
}

export interface SessionParams {
  enhance: EnhanceParams;
  gate: GateParams;
  saturation: SaturationParams;
  doubler: DoublerParams;
  multiband: MultibandParams;
  edit: EditParams;
  pitch: PitchParams;
  eq: EqParams;
  comp: CompParams;
  deess: DeessParams;
  reverb: ReverbParams;
  delay: DelayParams;
  vocal: TrackParams;
  beat: TrackParams;
  master: MasterParams;
  /** Seconds: where the vocal's first sample sits on the instrumental's timeline. */
  offset: number;
  bpm: number;
}

export const DEFAULT_PARAMS: SessionParams = {
  enhance: { denoise: true, denoiseAmount: 0.85, harshAmount: 0.4, harshFreq: 3200, breath: 0 },
  gate: { enabled: false, threshold: -50, range: 18, attack: 2, release: 120 },
  saturation: { drive: 0.15, mix: 0.35 },
  doubler: { mix: 0, spread: 0.5 },
  multiband: { enabled: true, lowX: 180, highX: 4500, lowThr: -20, midThr: -18, highThr: -22, ratio: 2 },
  edit: { trimStart: 0, trimEnd: 0, fadeIn: 0, fadeOut: 0, cuts: [] },
  pitch: { enabled: false, key: 0, scale: 'minor', strength: 0.7, speedMs: 60 },
  eq: {
    lowCut: 90,
    lowGain: 0,
    lowFreq: 180,
    mudGain: -2.5,
    mudFreq: 320,
    presenceGain: 2.5,
    presenceFreq: 3200,
    airGain: 3,
    airFreq: 11000,
  },
  comp: { enabled: true, threshold: -22, ratio: 3.5, attack: 6, release: 120, knee: 8, makeup: 5 },
  deess: { enabled: true, amount: 0.5, freq: 5500 },
  reverb: { mix: 0.12, decay: 1.4, predelay: 25, damping: 0.6 },
  // echo is opt-in: off unless the user turns the Delay mix up
  delay: { mix: 0, division: '1/4', timeMs: 350, feedback: 0.25, tone: 4500 },
  vocal: { gain: 0, pan: 0, mute: false, solo: false },
  beat: { gain: -3, pan: 0, mute: false, solo: false },
  master: {
    enabled: true,
    targetLufs: -14,
    ceiling: -1,
    width: 1.1,
    lowTone: 0.5,
    lowMidGain: 0,
    lowMidFreq: 350,
    highMidGain: 0,
    highMidFreq: 2500,
    highTone: 1,
    glue: 0.35,
    drive: 0,
  },
  offset: 0,
  bpm: 120,
};

export interface Preset {
  name: string;
  description: string;
  apply: (p: SessionParams) => SessionParams;
}

const merge = (p: SessionParams, patch: { [K in keyof SessionParams]?: Partial<SessionParams[K]> }): SessionParams => {
  const out = { ...p } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    const cur = (p as unknown as Record<string, unknown>)[k];
    out[k] = typeof cur === 'object' && cur !== null ? { ...cur, ...(v as object) } : v;
  }
  return out as unknown as SessionParams;
};

export const PRESETS: Preset[] = [
  {
    name: 'Natural',
    description: 'Transparent clean-up, light glue and space',
    apply: (p) =>
      merge(p, {
        eq: { lowCut: 80, lowGain: 0, mudGain: -1.5, presenceGain: 1.5, airGain: 1.5 },
        comp: { threshold: -20, ratio: 2.5, attack: 10, release: 150, makeup: 3 },
        deess: { amount: 0.35 },
        reverb: { mix: 0.12, decay: 1.3 },
        delay: { mix: 0 },
        enhance: { harshAmount: 0.25, breath: 3 },
        saturation: { drive: 0.08, mix: 0.25 },
        doubler: { mix: 0 },
      }),
  },
  {
    name: 'Modern Pop',
    description: 'Bright, upfront, tightly controlled',
    apply: (p) =>
      merge(p, {
        eq: { lowCut: 100, lowGain: -1, mudGain: -3, presenceGain: 3, airGain: 4.5 },
        comp: { threshold: -24, ratio: 4, attack: 4, release: 90, makeup: 6 },
        deess: { amount: 0.6 },
        reverb: { mix: 0.14, decay: 1.6, predelay: 30 },
        delay: { mix: 0, division: '1/8d' },
        enhance: { harshAmount: 0.45, breath: 6 },
        saturation: { drive: 0.2, mix: 0.35 },
        doubler: { mix: 0.2 },
      }),
  },
  {
    name: 'Rap / Hip-Hop',
    description: 'Punchy, dry, in-your-face',
    apply: (p) =>
      merge(p, {
        eq: { lowCut: 110, lowGain: 1, mudGain: -3.5, presenceGain: 3.5, airGain: 2.5 },
        comp: { threshold: -26, ratio: 5, attack: 3, release: 70, makeup: 7 },
        deess: { amount: 0.55 },
        reverb: { mix: 0.07, decay: 0.9, predelay: 15 },
        delay: { mix: 0, division: '1/8' },
        enhance: { harshAmount: 0.5, breath: 8 },
        saturation: { drive: 0.3, mix: 0.4 },
        doubler: { mix: 0.15 },
      }),
  },
  {
    name: 'R&B Smooth',
    description: 'Warm body, silky top, lush space',
    apply: (p) =>
      merge(p, {
        eq: { lowCut: 80, lowGain: 1.5, mudGain: -2, presenceGain: 1, airGain: 3.5 },
        comp: { threshold: -22, ratio: 3, attack: 12, release: 180, makeup: 5 },
        deess: { amount: 0.65 },
        reverb: { mix: 0.18, decay: 2.0, predelay: 40, damping: 0.65 },
        delay: { mix: 0, division: '1/4' },
        enhance: { harshAmount: 0.55, breath: 4 },
        saturation: { drive: 0.12, mix: 0.3 },
        doubler: { mix: 0.25 },
      }),
  },
];

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const delaySeconds = (d: DelayParams, bpm: number): number => {
  const q = 60 / Math.max(40, Math.min(240, bpm || 120));
  switch (d.division) {
    case '1/4':
      return q;
    case '1/8':
      return q / 2;
    case '1/8d':
      return q * 0.75;
    case '1/16':
      return q / 4;
    default:
      return d.timeMs / 1000;
  }
};

export const dbToGain = (db: number) => Math.pow(10, db / 20);
export const gainToDb = (g: number) => 20 * Math.log10(Math.max(1e-12, g));
