// Smart Assist: turns measured properties of the user's vocal into starting settings.

import type { VocalAnalysis } from './dsp/analysis';
import type { SessionParams } from './params';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const r1 = (v: number) => Math.round(v * 10) / 10;

// Spectral balance (dB re. 500–1600 Hz band) typical of a finished, polished lead vocal.
const TARGET = { boom: -5, mud: -1.5, presence: -4.5, sibilance: -11, air: -17 };

export function smartSettings(a: VocalAnalysis, p: SessionParams): { params: SessionParams; notes: string[] } {
  const notes: string[] = [];
  const dev = (k: keyof typeof TARGET) => a.bands[k] - TARGET[k];

  const boom = dev('boom');
  const lowCut = boom > 4 ? 120 : boom > 1 ? 100 : 80;
  const lowGain = r1(clamp(-boom * 0.4, -4, 2));
  const mudGain = r1(clamp(-dev('mud') * 0.6, -6, 1.5));
  const presenceGain = r1(clamp(-dev('presence') * 0.6, -2, 5));
  const airGain = r1(clamp(-dev('air') * 0.45, 0, 6));
  notes.push(`Low end ${boom > 0 ? '+' : ''}${boom.toFixed(1)} dB vs. reference → low-cut ${lowCut} Hz, shelf ${lowGain} dB`);
  notes.push(`Boxiness (200–500 Hz) ${dev('mud').toFixed(1)} dB → bell ${mudGain} dB`);
  notes.push(`Presence (2–5 kHz) ${dev('presence').toFixed(1)} dB → bell ${presenceGain > 0 ? '+' : ''}${presenceGain} dB`);
  notes.push(`Air (10–16 kHz) ${dev('air').toFixed(1)} dB → shelf +${airGain} dB`);

  const ratio = a.crest > 18 ? 4.5 : a.crest > 14 ? 3.5 : 2.5;
  const threshold = r1(clamp(a.levelP50 + 3, -40, -8));
  const grAtP90 = Math.max(0, (a.levelP90 - threshold) * (1 - 1 / ratio));
  const makeup = r1(clamp(grAtP90 * 0.9 + 1, 0, 12));
  notes.push(`Dynamics: crest ${a.crest.toFixed(1)} dB → ${ratio}:1 at ${threshold} dBFS, +${makeup} dB make-up`);

  const deessAmount = a.sibilanceExcess > -6 ? 0.75 : a.sibilanceExcess > -10 ? 0.55 : 0.35;
  notes.push(`Sibilance peaks ${a.sibilanceExcess.toFixed(1)} dB of total energy → de-esser ${Math.round(deessAmount * 100)}%`);

  const denoiseAmount = a.noiseFloor > -50 ? 1 : a.noiseFloor > -62 ? 0.85 : 0.6;
  notes.push(`Noise floor ≈ ${a.noiseFloor.toFixed(0)} dBFS → noise reduction ${Math.round(denoiseAmount * 100)}%`);

  const harshAmount = dev('presence') > 2 ? 0.6 : dev('presence') > -1 ? 0.4 : 0.25;

  return {
    params: {
      ...p,
      enhance: { ...p.enhance, denoise: true, denoiseAmount, harshAmount },
      eq: { ...p.eq, lowCut, lowGain, mudGain, presenceGain, airGain },
      comp: { ...p.comp, enabled: true, threshold, ratio, makeup },
      deess: { ...p.deess, enabled: true, amount: deessAmount },
    },
    notes,
  };
}
