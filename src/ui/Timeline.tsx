import { useEffect, useRef, useState } from 'react';
import { engine, SAMPLE_RATE, type EngineStatus, type Peaks } from '../audio/engine';
import type { SessionParams } from '../audio/params';
import { fitCanvas, fmtTime, useRaf, useRedrawGate } from './controls';

interface Props {
  status: EngineStatus;
  params: SessionParams;
  onOffset: (offset: number) => void;
  onToggleTrack: (track: 'vocal' | 'beat', what: 'mute' | 'solo') => void;
  compact: boolean;
  songMode?: boolean;
}

const COLORS = { vocal: '#3ee6c4', beat: '#9b7bff', master: '#c6f432' };

export function Timeline({ status, params, onOffset, onToggleTrack, compact, songMode = false }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);
  const view = useRef({ start: 0, pps: 1, width: 1 });
  const drag = useRef<null | { mode: 'clip' | 'seek' | 'loop'; x0: number; offset0: number; moved: boolean; t0?: number }>(null);
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const RULER = 26;
  const LANE = compact ? 58 : 84;
  const GAP = 6;
  const offset = dragOffset ?? params.offset;
  const vocalStart = Math.max(0, offset);
  const beatStart = Math.max(0, -offset);
  const dur = Math.max(1, status.duration || 0, dragOffset !== null ? Math.max((status.vocal?.duration ?? 0) + vocalStart, (status.beat?.duration ?? 0) + beatStart) : 0);

  const allLanes: { id: 'vocal' | 'beat' | 'master'; name: string; sub: string; peaks?: Peaks; start: number; color: string; dim?: boolean }[] = [
    {
      id: 'vocal',
      name: 'Vocal',
      sub: status.ab === 'original' ? 'original' : engine.peaks.procVocal ? 'enhanced' : 'raw',
      peaks: status.ab === 'original' ? engine.peaks.rawVocal : engine.peaks.procVocal ?? engine.peaks.rawVocal,
      start: vocalStart,
      color: COLORS.vocal,
    },
    songMode
      ? { id: 'beat', name: 'Song', sub: 'original', peaks: engine.peaks.beat, start: beatStart, color: COLORS.beat }
      : { id: 'beat', name: 'Instrumental', sub: status.beat ? `${params.bpm} bpm` : '', peaks: engine.peaks.beat, start: beatStart, color: COLORS.beat },
    { id: 'master', name: songMode ? 'Mastered' : 'Master', sub: status.renderStale ? 'updating…' : 'rendered', peaks: engine.peaks.master, start: 0, color: COLORS.master, dim: status.renderStale },
  ];
  // in finished-song mode there is no vocal lane; keep lane indices consistent for hit-testing
  const lanes = songMode ? allLanes.filter((l) => l.id !== 'vocal') : allLanes;

  const timeAt = (x: number) => view.current.start + x / view.current.pps;

  const changed = useRedrawGate();
  const bgChanged = useRedrawGate();
  const bgRef = useRef<HTMLCanvasElement | null>(null);
  const draw = () => {
    const c = canvasRef.current;
    if (!c) return;
    // redraw only when something visible changed (playhead, data, size, zoom, scroll)
    if (!changed(engine.position(), status, params, zoom, dragOffset, view.current.start, c.clientWidth, c.clientHeight, engine.peaks.master, engine.peaks.procVocal, engine.peaks.rawVocal, engine.peaks.beat)) return;
    const { ctx: fg, w, h } = fitCanvas(c);
    // Waveforms, ruler and overlays live on a cached layer; each frame only blits it and draws
    // the playhead, so playback costs one image copy instead of thousands of fill calls.
    const bg = (bgRef.current ??= document.createElement('canvas'));
    const sized = bg.width === c.width && bg.height === c.height;
    if (!sized) {
      bg.width = c.width;
      bg.height = c.height;
    }
    const redrawBg = bgChanged(status, params, zoom, dragOffset, view.current.start, c.width, c.height, engine.peaks.master, engine.peaks.procVocal, engine.peaks.rawVocal, engine.peaks.beat) || !sized;
    const ctx = bg.getContext('2d')!;
    ctx.setTransform(c.width / w, 0, 0, c.height / h, 0, 0);
    const fit = w / dur;
    const pps = fit * zoom;
    const visible = w / pps;
    view.current.start = Math.max(0, Math.min(view.current.start, Math.max(0, dur - visible)));
    view.current.pps = pps;
    view.current.width = w;
    const vs = view.current.start;
    const X = (t: number) => (t - vs) * pps;
    if (redrawBg) {
    ctx.clearRect(0, 0, w, h);

    // bar grid from tempo
    const bar = (60 / (params.bpm || 120)) * 4;
    if (status.beat && bar * pps > 18) {
      for (let t = beatStart + Math.ceil((vs - beatStart) / bar) * bar; t < vs + visible; t += bar) {
        ctx.fillStyle = 'rgba(255,255,255,0.045)';
        ctx.fillRect(Math.round(X(t)), RULER, 1, h - RULER);
      }
    }
    // ruler
    ctx.fillStyle = '#111318';
    ctx.fillRect(0, 0, w, RULER);
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = steps.find((s) => s * pps > 70) ?? 120;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    for (let t = Math.ceil(vs / step) * step; t < vs + visible; t += step) {
      const x = Math.round(X(t));
      ctx.fillStyle = '#3a3e48';
      ctx.fillRect(x, RULER - 8, 1, 8);
      ctx.fillStyle = '#8b90a0';
      ctx.fillText(fmtTime(t).replace(/\.\d$/, ''), x + 4, RULER / 2 - 1);
    }

    lanes.forEach((lane, i) => {
      const y0 = RULER + GAP + i * (LANE + GAP);
      ctx.fillStyle = 'rgba(255,255,255,0.025)';
      ctx.fillRect(0, y0, w, LANE);
      const p = lane.peaks;
      if (!p) {
        ctx.fillStyle = '#4b505c';
        ctx.font = '12px Inter, system-ui, sans-serif';
        ctx.fillText(lane.id === 'master' ? (status.vocal || status.beat ? 'Rendering master preview…' : 'Final mix appears here') : `No ${lane.name.toLowerCase()} loaded`, 12, y0 + LANE / 2);
        return;
      }
      const clipDur = (p.min.length * p.bucket) / SAMPLE_RATE;
      const cx0 = X(lane.start);
      const cx1 = X(lane.start + clipDur);
      // clip body
      const grd = ctx.createLinearGradient(0, y0, 0, y0 + LANE);
      grd.addColorStop(0, hexA(lane.color, 0.2));
      grd.addColorStop(1, hexA(lane.color, 0.07));
      ctx.fillStyle = grd;
      roundRect(ctx, Math.max(-4, cx0), y0, Math.min(w + 4, cx1) - Math.max(-4, cx0), LANE, 6);
      ctx.fill();
      ctx.fillStyle = hexA(lane.color, 0.85);
      ctx.fillRect(Math.max(0, cx0), y0, Math.max(0, Math.min(w, cx1) - Math.max(0, cx0)), 3);
      // waveform
      const mid = y0 + LANE / 2 + 4;
      const amp = (LANE - 14) / 2;
      ctx.fillStyle = lane.dim ? hexA(lane.color, 0.45) : lane.color;
      const samplesPerPx = SAMPLE_RATE / pps;
      for (let x = Math.max(0, Math.floor(cx0)); x < Math.min(w, cx1); x++) {
        const t = vs + x / pps - lane.start;
        const b0 = Math.floor((t * SAMPLE_RATE) / p.bucket);
        const b1 = Math.max(b0 + 1, Math.floor(((t * SAMPLE_RATE) + samplesPerPx) / p.bucket));
        let lo = 0;
        let hi = 0;
        for (let b = Math.max(0, b0); b < Math.min(p.min.length, b1); b++) {
          if (p.min[b] < lo) lo = p.min[b];
          if (p.max[b] > hi) hi = p.max[b];
        }
        const top = mid - Math.min(1, hi) * amp;
        const bot = mid - Math.max(-1, lo) * amp;
        ctx.fillRect(x, top, 1, Math.max(1, bot - top));
      }
      if (lane.id === 'master' && status.processedReport && !compact) {
        ctx.fillStyle = 'rgba(14,15,19,0.75)';
        roundRect(ctx, w - 168, y0 + 8, 160, 20, 4);
        ctx.fill();
        ctx.fillStyle = '#d6dae4';
        ctx.font = '11px ui-monospace, Menlo, monospace';
        ctx.fillText(`${status.processedReport.integrated.toFixed(1)} LUFS  ${status.processedReport.truePeak.toFixed(1)} dBTP`, w - 160, y0 + 18);
      }
    });

    // clip edits (trim / cuts) on the vocal lane
    const vy = RULER + GAP;
    const e = params.edit;
    if (status.vocal) {
      const len = status.vocal.duration;
      const shade = (a: number, b: number) => {
        const x0 = X(vocalStart + a);
        const x1 = X(vocalStart + b);
        if (x1 < 0 || x0 > w) return;
        ctx.fillStyle = 'rgba(10,11,14,0.62)';
        ctx.fillRect(x0, vy, x1 - x0, LANE);
        ctx.strokeStyle = 'rgba(255,90,106,0.5)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x0 + 0.5, vy + 0.5, Math.max(0, x1 - x0 - 1), LANE - 1);
      };
      if (e.trimStart > 0) shade(0, e.trimStart);
      if (e.trimEnd > 0) shade(len - e.trimEnd, len);
      e.cuts.forEach((c) => shade(c.start, c.end));
    }
    if (status.recording) {
      ctx.strokeStyle = '#ff5a6a';
      ctx.lineWidth = 2;
      ctx.strokeRect(1, vy + 1, w - 2, LANE - 2);
      ctx.fillStyle = '#ff5a6a';
      ctx.font = '600 11px Inter, system-ui, sans-serif';
      ctx.fillText('● RECORDING', 10, vy + 14);
    }
    // loop / selection region
    const lp = status.loop;
    if (lp.end - lp.start > 0.001) {
      const x0 = X(lp.start);
      const x1 = X(lp.end);
      ctx.fillStyle = lp.on ? 'rgba(255,207,74,0.75)' : 'rgba(255,255,255,0.3)';
      ctx.fillRect(x0, 0, x1 - x0, 4);
      ctx.fillStyle = lp.on ? 'rgba(255,207,74,0.08)' : 'rgba(255,255,255,0.05)';
      ctx.fillRect(x0, 0, x1 - x0, h);
      ctx.fillStyle = lp.on ? 'rgba(255,207,74,0.7)' : 'rgba(255,255,255,0.25)';
      ctx.fillRect(Math.round(x0), 0, 1, h);
      ctx.fillRect(Math.round(x1), 0, 1, h);
    }

    }

    fg.setTransform(1, 0, 0, 1, 0, 0);
    fg.clearRect(0, 0, c.width, c.height);
    fg.drawImage(bg, 0, 0);
    fg.setTransform(c.width / w, 0, 0, c.height / h, 0, 0);
    // playhead
    const pos = engine.position();
    const px = X(pos);
    if (px >= 0 && px <= w) {
      fg.fillStyle = '#ffffff';
      fg.fillRect(Math.round(px), 0, 1.5, h);
      fg.beginPath();
      fg.moveTo(px - 6, 0);
      fg.lineTo(px + 6, 0);
      fg.lineTo(px, 8);
      fg.fill();
    }
    // follow playhead when zoomed
    if (status.playing && zoom > 1 && (px > w * 0.85 || px < 0)) view.current.start = pos - visible * 0.15;
  };
  useRaf(draw);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const t = timeAt(e.clientX - rect.left);
        setZoom((z) => {
          const nz = Math.max(1, Math.min(64, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
          const npps = (view.current.width / dur) * nz;
          view.current.start = t - (e.clientX - rect.left) / npps;
          return nz;
        });
      } else if (zoom > 1) {
        e.preventDefault();
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        view.current.start += d / view.current.pps;
      }
    };
    c.addEventListener('wheel', wheel, { passive: false });
    return () => c.removeEventListener('wheel', wheel);
  });

  const laneAt = (y: number) => {
    const i = Math.floor((y - RULER - GAP) / (LANE + GAP));
    return y < RULER ? -1 : i;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const t = timeAt(x);
    const li = laneAt(y);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (li === -1) {
      drag.current = { mode: 'loop', x0: x, offset0: 0, moved: false, t0: t };
      return;
    }
    if (li === 0 && engine.peaks.rawVocal && status.beat) {
      const clipEnd = vocalStart + (status.vocal?.duration ?? 0);
      if (t >= vocalStart && t <= clipEnd) {
        drag.current = { mode: 'clip', x0: x, offset0: params.offset, moved: false };
        return;
      }
    }
    drag.current = { mode: 'seek', x0: x, offset0: 0, moved: false };
    engine.seek(t);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (Math.abs(x - d.x0) > 3) d.moved = true;
    if (d.mode === 'loop' && d.moved) {
      const t = timeAt(x);
      engine.setLoop({ start: Math.max(0, Math.min(d.t0!, t)), end: Math.min(dur, Math.max(d.t0!, t)) });
    } else if (d.mode === 'clip' && d.moved) {
      setDragOffset(Math.round((d.offset0 + (x - d.x0) / view.current.pps) * 1000) / 1000);
    } else if (d.mode === 'seek' && d.moved && !status.playing) {
      engine.seek(timeAt(x));
    }
  };
  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.mode === 'loop') {
      if (!d.moved) engine.seek(timeAt(e.clientX - e.currentTarget.getBoundingClientRect().left));
    } else if (d.mode === 'clip') {
      if (d.moved && dragOffset !== null) onOffset(dragOffset);
      else engine.seek(timeAt(e.clientX - e.currentTarget.getBoundingClientRect().left));
      setDragOffset(null);
    } else if (d.moved) engine.seek(timeAt(e.clientX - e.currentTarget.getBoundingClientRect().left));
  };

  const height = RULER + GAP + lanes.length * (LANE + GAP);

  return (
    <div className="timeline">
      <div className="track-headers" style={{ paddingTop: RULER + GAP }}>
        {lanes.map((l) => (
          <div key={l.id} className="track-header" style={{ height: LANE, marginBottom: GAP, ['--lane' as string]: l.color }}>
            <div className="th-name">
              <span className="th-dot" />
              <div>
                <strong>{l.name}</strong>
                <small>{l.sub}</small>
              </div>
            </div>
            {l.id !== 'master' && (
              <div className="th-buttons">
                <button className={`ms ${params[l.id].mute ? 'on mute' : ''}`} onClick={() => onToggleTrack(l.id as 'vocal', 'mute')} title="Mute">
                  M
                </button>
                <button className={`ms ${params[l.id].solo ? 'on solo' : ''}`} onClick={() => onToggleTrack(l.id as 'vocal', 'solo')} title="Solo / preview this file alone">
                  S
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="timeline-canvas-wrap">
        <canvas
          ref={canvasRef}
          className="timeline-canvas"
          style={{ height }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            drag.current = null;
            setDragOffset(null);
          }}
        />
        <div className="zoom">
          <button onClick={() => setZoom((z) => Math.max(1, z / 1.5))} aria-label="Zoom out">
            −
          </button>
          <button onClick={() => setZoom(1)} aria-label="Fit">
            fit
          </button>
          <button
            onClick={() => {
              setZoom((z) => Math.min(64, z * 1.5));
              view.current.start = Math.max(0, engine.position() - view.current.width / view.current.pps / 3);
            }}
            aria-label="Zoom in"
          >
            +
          </button>
        </div>
        {dragOffset !== null && <div className="drag-tip">Vocal offset {(dragOffset * 1000).toFixed(0)} ms</div>}
      </div>
    </div>
  );
}

function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, Math.max(0, w), h, r);
}
