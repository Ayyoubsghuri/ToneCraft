import { useMemo, useRef } from 'react';
import { engine } from '../audio/engine';
import { eqResponse } from '../audio/eqResponse';
import type { EqParams } from '../audio/params';
import { fitCanvas, fmtHz, useRaf, useRedrawGate } from './controls';

const FMIN = 20;
const FMAX = 20000;
const DBR = 15;
const N = 256;

type BandKey = 'low' | 'mud' | 'presence' | 'air' | 'cut';
const BANDS: { key: BandKey; f: keyof EqParams; g?: keyof EqParams; color: string; fmin: number; fmax: number }[] = [
  { key: 'cut', f: 'lowCut', color: '#8b90a0', fmin: 20, fmax: 300 },
  { key: 'low', f: 'lowFreq', g: 'lowGain', color: '#ff9f5a', fmin: 60, fmax: 400 },
  { key: 'mud', f: 'mudFreq', g: 'mudGain', color: '#ffcf4a', fmin: 150, fmax: 1200 },
  { key: 'presence', f: 'presenceFreq', g: 'presenceGain', color: '#3ee6c4', fmin: 1000, fmax: 8000 },
  { key: 'air', f: 'airFreq', g: 'airGain', color: '#9b7bff', fmin: 6000, fmax: 18000 },
];

export function EqDisplay({ eq, onChange }: { eq: EqParams; onChange: (patch: Partial<EqParams>) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const freqs = useMemo(() => {
    const f = new Float32Array(N);
    for (let i = 0; i < N; i++) f[i] = FMIN * Math.pow(FMAX / FMIN, i / (N - 1));
    return f;
  }, []);
  const spec = useRef<Float32Array<ArrayBuffer> | null>(null);
  const drag = useRef<BandKey | null>(null);
  const xOf = (f: number, w: number) => (Math.log(f / FMIN) / Math.log(FMAX / FMIN)) * w;
  const fOf = (x: number, w: number) => FMIN * Math.pow(FMAX / FMIN, x / w);
  const yOf = (db: number, h: number) => h / 2 - (db / DBR) * (h / 2 - 8);
  const dbOf = (y: number, h: number) => ((h / 2 - y) / (h / 2 - 8)) * DBR;

  const changed = useRedrawGate();
  useRaf(() => {
    const c = ref.current;
    if (!c) return;
    // the live spectrum only moves while playing; otherwise redraw just on EQ / size changes
    if (!changed(engine.status.playing ? performance.now() : 0, eq, c.clientWidth, c.clientHeight, drag.current)) return;
    const { ctx, w, h } = fitCanvas(c);
    ctx.clearRect(0, 0, w, h);
    // grid
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.font = '9px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#5c6170';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = Math.round(xOf(f, w)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillText(fmtHz(f), x + 3, h - 4);
    }
    for (const d of [-12, -6, 0, 6, 12]) {
      const y = Math.round(yOf(d, h)) + 0.5;
      ctx.strokeStyle = d === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    // live spectrum of the processed vocal
    const an = engine.spectrum;
    if (an && engine.status.playing) {
      if (!spec.current || spec.current.length !== an.frequencyBinCount) spec.current = new Float32Array(an.frequencyBinCount);
      an.getFloatFrequencyData(spec.current);
      const binHz = engine.ctx.sampleRate / an.fftSize;
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x < w; x += 2) {
        const f = fOf(x, w);
        const b = Math.min(spec.current.length - 1, Math.round(f / binHz));
        const db = spec.current[b] + 4.5 * Math.log2(f / 1000); // display tilt ~4.5 dB/oct
        const y = h - ((Math.max(-100, Math.min(0, db)) + 100) / 100) * h;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.fillStyle = 'rgba(62,230,196,0.10)';
      ctx.fill();
    }
    // EQ response (Web Audio spec biquad formulas, same as the live filters)
    const resp = eqResponse(eq, freqs);
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      const x = xOf(freqs[i], w);
      const y = yOf(Math.max(-DBR - 3, resp[i]), h);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#c6f432';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineTo(w, yOf(0, h));
    ctx.lineTo(0, yOf(0, h));
    ctx.fillStyle = 'rgba(198,244,50,0.08)';
    ctx.fill();
    // handles
    for (const b of BANDS) {
      const f = eq[b.f] as number;
      const g = b.g ? (eq[b.g] as number) : -3;
      const x = xOf(f, w);
      const y = yOf(g, h);
      ctx.beginPath();
      ctx.arc(x, y, drag.current === b.key ? 8 : 6, 0, Math.PI * 2);
      ctx.fillStyle = b.color;
      ctx.fill();
      ctx.strokeStyle = '#0e0f13';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  });

  const pick = (x: number, y: number, w: number, h: number): BandKey | null => {
    let best: BandKey | null = null;
    let bd = 26;
    for (const b of BANDS) {
      const bx = xOf(eq[b.f] as number, w);
      const by = yOf(b.g ? (eq[b.g] as number) : -3, h);
      const d = Math.hypot(bx - x, by - y);
      if (d < bd) {
        bd = d;
        best = b.key;
      }
    }
    return best;
  };

  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drag.current) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const b = BANDS.find((bb) => bb.key === drag.current)!;
    const f = Math.round(Math.max(b.fmin, Math.min(b.fmax, fOf(x, r.width))));
    const patch: Partial<EqParams> = { [b.f]: f };
    if (b.g) (patch as Record<string, number>)[b.g] = Math.round(Math.max(-12, Math.min(12, dbOf(y, r.height))) * 10) / 10;
    onChange(patch);
  };

  return (
    <canvas
      ref={ref}
      className="eq-canvas"
      onPointerDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        drag.current = pick(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
        if (drag.current) e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={move}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    />
  );
}
