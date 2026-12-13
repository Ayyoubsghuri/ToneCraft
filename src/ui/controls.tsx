import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface KnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  step?: number;
  log?: boolean;
  unit?: string;
  format?: (v: number) => string;
  defaultValue?: number;
  bipolar?: boolean;
  size?: number;
  color?: string;
  disabled?: boolean;
}

export function Knob({ label, value, min, max, onChange, step = 0.1, log, unit = '', format, defaultValue, bipolar, size = 46, color, disabled }: KnobProps) {
  const toNorm = (v: number) => (log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min));
  const fromNorm = (n: number) => {
    const v = log ? min * Math.pow(max / min, n) : min + n * (max - min);
    const q = Math.round(v / step) * step;
    return clamp(Number(q.toFixed(6)), min, max);
  };
  const drag = useRef<{ y: number; x: number; n: number } | null>(null);
  const norm = clamp(toNorm(value), 0, 1);
  const [editing, setEditing] = useState(false);

  const onPointerDown = (e: React.PointerEvent) => {
    if (disabled) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, x: e.clientX, n: norm };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const fine = e.shiftKey ? 0.25 : 1;
    const d = ((drag.current.y - e.clientY) + (e.clientX - drag.current.x) * 0.5) / 180;
    onChange(fromNorm(clamp(drag.current.n + d * fine, 0, 1)));
  };
  const onPointerUp = () => (drag.current = null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (disabled) return;
      e.preventDefault();
      onChange(fromNorm(clamp(toNorm(value) - Math.sign(e.deltaY) * 0.02, 0, 1)));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  const a0 = -135;
  const a1 = 135;
  const ang = a0 + norm * (a1 - a0);
  const r = size / 2 - 4;
  const c = size / 2;
  const pt = (a: number) => [c + r * Math.sin((a * Math.PI) / 180), c - r * Math.cos((a * Math.PI) / 180)];
  const arc = (from: number, to: number) => {
    const [x0, y0] = pt(from);
    const [x1, y1] = pt(to);
    const large = Math.abs(to - from) > 180 ? 1 : 0;
    return `M ${x0} ${y0} A ${r} ${r} 0 ${large} ${to > from ? 1 : 0} ${x1} ${y1}`;
  };
  const startA = bipolar ? 0 : a0;
  const text = format ? format(value) : `${Number(value.toFixed(step < 1 ? 1 : 0))}${unit}`;

  return (
    <div className={`knob ${disabled ? 'is-disabled' : ''}`} ref={ref} style={{ ['--kc' as string]: color }}>
      <svg
        width={size}
        height={size}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => defaultValue !== undefined && onChange(defaultValue)}
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') onChange(fromNorm(clamp(norm + 0.01, 0, 1)));
          if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') onChange(fromNorm(clamp(norm - 0.01, 0, 1)));
        }}
      >
        <circle cx={c} cy={c} r={r - 5} className="knob-body" />
        <path d={arc(a0, a1)} className="knob-track" />
        {Math.abs(ang - startA) > 0.5 && <path d={ang > startA ? arc(startA, ang) : arc(ang, startA)} className="knob-value" />}
        <line x1={c} y1={c} x2={pt(ang)[0] * 0.62 + c * 0.38} y2={pt(ang)[1] * 0.62 + c * 0.38} className="knob-pointer" />
      </svg>
      <div className="knob-label">{label}</div>
      {editing ? (
        <input
          className="knob-edit"
          autoFocus
          defaultValue={value}
          onBlur={(e) => {
            const v = parseFloat(e.target.value);
            if (Number.isFinite(v)) onChange(clamp(v, min, max));
            setEditing(false);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
      ) : (
        <div className="knob-readout" onClick={() => !disabled && setEditing(true)} title="Click to type a value">
          {text}
        </div>
      )}
    </div>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button className={`switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)} aria-pressed={on} aria-label={label} type="button">
      <span />
    </button>
  );
}

export function Module({ title, children, right, on, onToggle, className = '', accent }: { title: string; children: ReactNode; right?: ReactNode; on?: boolean; onToggle?: (v: boolean) => void; className?: string; accent?: string }) {
  return (
    <section className={`module ${on === false ? 'is-off' : ''} ${className}`} style={{ ['--accent' as string]: accent }}>
      <header className="module-head">
        {onToggle && <Switch on={!!on} onChange={onToggle} label={`Enable ${title}`} />}
        <h3>{title}</h3>
        <div className="module-right">{right}</div>
      </header>
      <div className="module-body">{children}</div>
    </section>
  );
}

export function Select<T extends string | number>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label?: string }) {
  return (
    <label className="select">
      {label && <span>{label}</span>}
      <select value={String(value)} onChange={(e) => onChange(options.find((o) => String(o.value) === e.target.value)!.value)}>
        {options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function useRaf(cb: () => void, active = true) {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    if (!active) return;
    let id = 0;
    const loop = () => {
      ref.current();
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, [active]);
}

/**
 * Returns a checker that is true only when `deps` differ from the previous call. Animation
 * loops use it to skip redrawing canvases when nothing on screen changed (idle = no work).
 */
export function useRedrawGate() {
  const last = useRef<unknown[]>([]);
  return useCallback((...deps: unknown[]) => {
    const prev = last.current;
    if (prev.length === deps.length && deps.every((d, i) => Object.is(d, prev[i]))) return false;
    last.current = deps;
    return true;
  }, []);
}

export function useMediaQuery(q: string) {
  const get = useCallback(() => typeof window !== 'undefined' && window.matchMedia(q).matches, [q]);
  const [m, setM] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const h = () => setM(mq.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, [q]);
  return m;
}

/** Size a canvas to its CSS box at device pixel ratio; returns the 2D context scaled to CSS px. */
export function fitCanvas(c: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = c.clientWidth;
  const h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const ctx = c.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export const fmtTime = (t: number) => {
  if (!Number.isFinite(t)) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
};

export const fmtHz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}k` : `${Math.round(v)}`);
export const fmtDb = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
