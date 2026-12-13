// Automatic mastering decisions for a finished stereo song (full mix, no separate stems).
// Everything here is measurement-driven and deterministic: the song's 1/3-octave tonal balance is
// compared with a target curve (the user's reference track, or a generic average of modern
// commercial mixes), its loudness range sets the amount of compression, and its mid/side
// energy sets the stereo width. Loudness itself is then set by the iterative LUFS optimizer.

import { THIRD_OCTAVES } from './dsp/analysis';
import type { LoudnessReport } from './dsp/loudness';
import type { SessionParams } from './params';

/**
 * Approximate long-term spectrum of contemporary commercially mastered music (pop / hip-hop /
 * R&B), in dB per 1/3-octave band. Only the shape matters: it is normalised the same way as
 * tonalBalance() output (mean of 100 Hz–10 kHz = 0 dB).
 */
const TARGET_ANCHORS: [number, number][] = [
  [20, -6],
  [40, 3],
  [60, 4],
  [100, 3.5],
  [200, 1.5],
  [500, -0.5],
  [1000, -2.5],
  [2000, -5],
  [4000, -7.5],
  [8000, -10.5],
  [12000, -14],
  [16000, -19],
  [20000, -30],
];

function interpAnchors(f: number) {
  const a = TARGET_ANCHORS;
  if (f <= a[0][0]) return a[0][1];
  for (let i = 1; i < a.length; i++) {
    if (f <= a[i][0]) {
      const t = Math.log(f / a[i - 1][0]) / Math.log(a[i][0] / a[i - 1][0]);
      return a[i - 1][1] + t * (a[i][1] - a[i - 1][1]);
    }
  }
  return a[a.length - 1][1];
}

const normalise = (v: number[]) => {
  let s = 0;
  let n = 0;
  THIRD_OCTAVES.forEach((f, i) => {
    if (f >= 100 && f <= 10000 && Number.isFinite(v[i])) {
      s += v[i];
      n++;
    }
  });
  const m = n ? s / n : 0;
  return v.map((x) => x - m);
};

export const GENRE_TARGET = normalise(THIRD_OCTAVES.map(interpAnchors));

export interface StereoStats {
  /** side energy / mid energy (0 = mono). */
  sideRatio: number;
  /** L/R correlation, −1..1. */
  correlation: number;
}

export function stereoStats(buf: AudioBuffer): StereoStats {
  if (buf.numberOfChannels < 2) return { sideRatio: 0, correlation: 1 };
  const l = buf.getChannelData(0);
  const r = buf.getChannelData(1);
  let mm = 0;
  let ss = 0;
  let lr = 0;
  let ll = 0;
  let rr = 0;
  for (let i = 0; i < l.length; i += 2) {
    const m = l[i] + r[i];
    const s = l[i] - r[i];
    mm += m * m;
    ss += s * s;
    lr += l[i] * r[i];
    ll += l[i] * l[i];
    rr += r[i] * r[i];
  }
  return { sideRatio: mm > 0 ? ss / mm : 0, correlation: lr / Math.sqrt(ll * rr + 1e-12) };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const r1 = (v: number) => Math.round(v * 10) / 10;

/** Average deviation (measured − target) over a frequency range, plus the band where it peaks. */
function region(dev: number[], lo: number, hi: number) {
  let s = 0;
  let n = 0;
  let peakF = Math.sqrt(lo * hi);
  let peakAbs = 0;
  THIRD_OCTAVES.forEach((f, i) => {
    if (f < lo || f > hi || !Number.isFinite(dev[i])) return;
    s += dev[i];
    n++;
    if (Math.abs(dev[i]) > peakAbs) {
      peakAbs = Math.abs(dev[i]);
      peakF = f;
    }
  });
  return { mean: n ? s / n : 0, peakF };
}

export function songMasterSettings(
  p: SessionParams,
  tonal: number[],
  loud: LoudnessReport,
  stereo: StereoStats,
  reference: number[] | null,
): { params: SessionParams; notes: string[] } {
  const target = reference ? normalise(reference) : GENRE_TARGET;
  const dev = normalise(tonal).map((v, i) => v - target[i]);
  const notes: string[] = [];
  const amt = 0.7; // correct most, not all, of the measured difference

  const low = region(dev, 35, 110);
  const lowMid = region(dev, 180, 600);
  const highMid = region(dev, 1500, 5500);
  const air = region(dev, 7000, 14000);
  const lowTone = r1(clamp(-low.mean * amt, -4, 4));
  const lowMidGain = r1(clamp(-lowMid.mean * amt, -4, 3));
  const highMidGain = r1(clamp(-highMid.mean * amt, -4, 3));
  const highTone = r1(clamp(-air.mean * amt, -4, 4));
  const vs = reference ? 'your reference' : 'a typical commercial master';
  const describe = (name: string, g: number, more: string, less: string) =>
    Math.abs(g) >= 0.5 ? `${name}: ${g > 0 ? '+' : ''}${g} dB (${g > 0 ? less : more} than ${vs})` : null;
  [
    describe('Lows', lowTone, 'heavier', 'lighter'),
    describe(`Low-mids @ ${Math.round(lowMid.peakF)} Hz`, lowMidGain, 'muddier', 'thinner'),
    describe(`Presence @ ${(highMid.peakF / 1000).toFixed(1)} kHz`, highMidGain, 'harsher', 'duller'),
    describe('Air', highTone, 'brighter', 'darker'),
  ].forEach((n) => n && notes.push(n));
  if (notes.length === 0) notes.push(`Tonal balance already close to ${vs}: EQ left flat.`);

  // dynamics from loudness range; already-loud masters get only gentle control
  const alreadyLoud = loud.integrated > -11;
  const lra = Number.isFinite(loud.lra) ? loud.lra : 6;
  const glue = alreadyLoud ? 0.15 : lra > 10 ? 0.55 : lra > 6 ? 0.4 : 0.25;
  const I = Number.isFinite(loud.integrated) ? loud.integrated : -18;
  const ratio = alreadyLoud ? 1.3 : lra > 10 ? 2.2 : 1.8;
  notes.push(
    alreadyLoud
      ? `Already loud (${I.toFixed(1)} LUFS): light compression only, to avoid squashing it further.`
      : `Loudness range ${lra.toFixed(1)} LU → ${lra > 10 ? 'firmer' : lra > 6 ? 'moderate' : 'light'} glue and ${ratio}:1 multiband control.`,
  );

  // stereo width from mid/side balance
  let width = 1.05;
  if (stereo.sideRatio < 0.03) width = 1;
  else if (stereo.sideRatio < 0.2) width = 1.12;
  else if (stereo.sideRatio > 0.6) width = 0.92;
  notes.push(
    stereo.sideRatio < 0.03
      ? 'Song is (nearly) mono: width left unchanged.'
      : `Stereo side/mid ${(10 * Math.log10(stereo.sideRatio + 1e-9)).toFixed(1)} dB → width ${Math.round(width * 100)}%.`,
  );
  if (stereo.correlation < 0.1) notes.push('Warning: left and right are partly out of phase; the song may lose parts in mono.');

  return {
    params: {
      ...p,
      beat: { ...p.beat, gain: 0, pan: 0, mute: false, solo: false },
      master: {
        ...p.master,
        enabled: true,
        targetLufs: -14,
        ceiling: -1,
        lowTone,
        lowMidGain,
        lowMidFreq: clamp(Math.round(lowMid.peakF), 150, 800),
        highMidGain,
        highMidFreq: clamp(Math.round(highMid.peakF), 1500, 6000),
        highTone,
        glue,
        width,
      },
      multiband: { ...p.multiband, enabled: true, lowX: 150, highX: 4500, lowThr: r1(I - 3), midThr: r1(I - 5), highThr: r1(I - 9), ratio },
    },
    notes,
  };
}
