import { useRef } from 'react';
import { engine } from '../audio/engine';
import { fitCanvas, useRaf } from './controls';

const buf = new Float32Array(32768);
const meanSquare = (a: AnalyserNode, n: number) => {
  a.getFloatTimeDomainData(buf);
  let s = 0;
  for (let i = buf.length - n; i < buf.length; i++) s += buf[i] * buf[i];
  return s / n;
};
const peakOf = (a: AnalyserNode) => {
  const b = buf.subarray(0, a.fftSize);
  a.getFloatTimeDomainData(b);
  let p = 0;
  for (let i = 0; i < b.length; i++) p = Math.max(p, Math.abs(b[i]));
  return p;
};
/** Write gain-reduction rows into `el`, creating the DOM once and then only touching values. */
export function updateGrRows(el: HTMLElement, items: [string, number][]) {
  if (el.childElementCount !== items.length) {
    el.innerHTML = items.map(([n]) => `<div class="gr-row"><span>${n}</span><i><b></b></i><em></em></div>`).join('');
  }
  items.forEach(([, v], i) => {
    const row = el.children[i] as HTMLElement;
    const vv = Math.max(0, v);
    const txt = vv.toFixed(1);
    const em = row.lastElementChild as HTMLElement;
    if (em.textContent === txt) return;
    em.textContent = txt;
    (row.querySelector('b') as HTMLElement).style.width = `${Math.min(100, vv * 8)}%`;
  });
}

const dbY = (db: number, h: number) => h * (1 - (Math.max(-60, Math.min(0, db)) + 60) / 60);

/** Live output meters: stereo true sample peak with hold + BS.1770 momentary loudness + gain reduction. */
export function Meters({ horizontal = false }: { horizontal?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const lufsRef = useRef<HTMLSpanElement>(null);
  const grRef = useRef<HTMLDivElement>(null);
  const hold = useRef({ l: -90, r: -90, tl: 0, tr: 0, ll: -90, lr: -90 });
  const frame = useRef(0);
  const idle = useRef(false);

  useRaf(() => {
    const c = ref.current;
    if (!c || !engine.analyserL) return;
    const { ctx, w, h } = fitCanvas(c);
    const playing = engine.status.playing;
    // stopped: draw the empty meter once, then do nothing until playback starts again
    if (!playing && idle.current && c.width === Math.round(c.clientWidth * Math.min(2, devicePixelRatio || 1))) return;
    idle.current = !playing;
    frame.current++;
    const now = performance.now();
    const H = hold.current;
    const pl = playing ? 20 * Math.log10(peakOf(engine.analyserL) + 1e-9) : -90;
    const pr = playing ? 20 * Math.log10(peakOf(engine.analyserR) + 1e-9) : -90;
    // ballistic fall-off
    H.ll = Math.max(pl, H.ll - 0.9);
    H.lr = Math.max(pr, H.lr - 0.9);
    if (pl > H.l || now - H.tl > 1500) {
      H.l = pl;
      H.tl = now;
    }
    if (pr > H.r || now - H.tr > 1500) {
      H.r = pr;
      H.tr = now;
    }
    ctx.clearRect(0, 0, w, h);
    const grad = horizontal ? ctx.createLinearGradient(0, 0, w, 0) : ctx.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, '#3ee6c4');
    grad.addColorStop(0.7, '#c6f432');
    grad.addColorStop(0.9, '#ffcf4a');
    grad.addColorStop(1, '#ff5a6a');
    const bars = [H.ll, H.lr];
    const holds = [H.l, H.r];
    bars.forEach((v, i) => {
      if (horizontal) {
        const bh = (h - 4) / 2;
        const y = i * (bh + 4);
        ctx.fillStyle = '#1d2027';
        ctx.fillRect(0, y, w, bh);
        const len = w - dbY(v, w);
        ctx.fillStyle = grad;
        ctx.fillRect(0, y, len, bh);
        ctx.fillStyle = '#fff';
        ctx.fillRect(w - dbY(holds[i], w), y, 2, bh);
      } else {
        const bw = (w - 6) / 2;
        const x = i * (bw + 6);
        ctx.fillStyle = '#1d2027';
        ctx.fillRect(x, 0, bw, h);
        const y = dbY(v, h);
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, bw, h - y);
        ctx.fillStyle = holds[i] > -0.1 ? '#ff5a6a' : '#fff';
        ctx.fillRect(x, dbY(holds[i], h), bw, 2);
      }
    });
    if (!horizontal) {
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.font = '9px ui-monospace, Menlo, monospace';
      for (const d of [-3, -6, -12, -24, -48]) ctx.fillRect(0, dbY(d, h), 3, 1);
    }
    // momentary loudness (400 ms)
    if (lufsRef.current && (!playing || frame.current % 6 === 0)) {
      const n = Math.round(engine.ctx.sampleRate * 0.4);
      const ms = playing ? meanSquare(engine.kAnalyserL, n) + meanSquare(engine.kAnalyserR, n) : 0;
      const l = -0.691 + 10 * Math.log10(ms + 1e-12);
      const lt = playing && l > -70 ? l.toFixed(1) : '—';
      if (lufsRef.current.textContent !== lt) lufsRef.current.textContent = lt;
    }
    if (grRef.current) {
      const g = engine.gr;
      const items: [string, number][] = [
        ['Gate', g.gate],
        ['Comp', engine.compReduction()],
        ['De-ess', g.deess],
        ['Harsh', g.harsh],
        ['Glue', engine.glueReduction()],
        ['Limit', g.limiter],
      ];
      updateGrRows(grRef.current, items.map(([n, v]) => [n, playing ? v : 0]));
    }
  });

  return (
    <div className={`meters ${horizontal ? 'is-h' : ''}`}>
      <div className="meter-main">
        <canvas ref={ref} className="meter-canvas" />
        <div className="lufs">
          <span ref={lufsRef}>—</span>
          <small>LUFS M</small>
        </div>
      </div>
      <div className="gr" ref={grRef} />
    </div>
  );
}
