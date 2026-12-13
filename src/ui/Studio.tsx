// Studio tools: recording, clip editing, gate, saturation, doubler, master EQ / multiband,
// reference-track comparison with tonal balance, and the pitch-correction graph.

import { useEffect, useRef, useState } from 'react';
import { engine, SAMPLE_RATE, type EngineStatus } from '../audio/engine';
import { THIRD_OCTAVES } from '../audio/dsp/analysis';
import { NOTE_NAMES, type SessionParams } from '../audio/params';
import { Knob, Module, Select, Switch, fitCanvas, fmtDb, fmtHz, fmtTime, useRaf, useRedrawGate } from './controls';
import { updateGrRows } from './Meters';
import type { PanelProps } from './Panels';

export interface RecSettings {
  deviceId: string;
  monitor: boolean;
  latencyMs: number;
}

const busy = (s: EngineStatus) => !!s.task;
const lufs = (v?: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(1));

// ------------------------------------------------------------------ Recording
export function RecordPanel({ status, rec, setRec, actions }: PanelProps) {
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const meter = useRef<HTMLDivElement>(null);
  const hold = useRef(0);
  useEffect(() => {
    engine.listInputs().then(setInputs);
  }, [status.armed]);
  useRaf(() => {
    if (!meter.current) return;
    const db = 20 * Math.log10(engine.inputPeak + 1e-9);
    hold.current = Math.max(db, hold.current - 0.6);
    const pct = Math.max(0, Math.min(100, ((hold.current + 60) / 60) * 100));
    const wv = `${pct.toFixed(1)}%`;
    if (meter.current.style.width !== wv) meter.current.style.width = wv;
    meter.current.classList.toggle('clip', engine.inputPeak > 0.97);
  }, status.armed);

  return (
    <Module title="Record vocal" accent="#ff5a6a" right={<span className="tag">{status.recording ? '● REC' : status.armed ? 'input armed' : 'mic'}</span>}>
      <p className="note muted">Record straight over the instrumental. Use headphones so the beat doesn't bleed into the mic. Browser voice processing (echo cancel, noise suppression, auto gain) is switched off for a clean, honest take.</p>
      <div className="row wrap">
        <Select
          label="Input"
          value={rec.deviceId}
          options={[{ value: '', label: 'Default microphone' }, ...inputs.map((d, i) => ({ value: d.deviceId, label: d.label || `Input ${i + 1}` }))]}
          onChange={(v) => {
            setRec({ ...rec, deviceId: v });
            if (status.armed) engine.armInput(v, rec.monitor).catch((e) => engine.setError(e.message));
          }}
        />
        <button
          className={`btn ${status.armed ? 'ghost' : ''}`}
          disabled={status.recording}
          onClick={() => (status.armed ? engine.disarmInput() : engine.armInput(rec.deviceId || undefined, rec.monitor).catch((e) => engine.setError(micError(e))))}
        >
          {status.armed ? 'Disarm' : 'Arm input'}
        </button>
      </div>
      <div className="in-meter" aria-label="Input level">
        <div ref={meter} />
      </div>
      <div className="row wrap">
        <label className="lm">
          <Switch
            on={rec.monitor}
            onChange={(v) => {
              setRec({ ...rec, monitor: v });
              engine.setMonitor(v);
            }}
            label="Monitor input"
          />
          Monitor (headphones only)
        </label>
      </div>
      <div className="knob-row">
        <Knob label="Latency adj." value={rec.latencyMs} min={-100} max={200} step={1} unit=" ms" defaultValue={0} bipolar onChange={(v) => setRec({ ...rec, latencyMs: v })} color="#ff5a6a" />
      </div>
      <div className="row">
        <button className={`btn rec ${status.recording ? 'on' : ''}`} onClick={actions.record}>
          {status.recording ? '■ Stop recording' : '● Record at playhead'}
        </button>
      </div>
      <p className="note muted">
        Takes are aligned automatically using the device's reported output + input latency ({Math.round(engine.latencyEstimate(0) * 1000)} ms now). If your takes land late or early, adjust and re-record, or nudge the clip in Sync.
      </p>
    </Module>
  );
}

export const micError = (e: unknown) => {
  const err = e as DOMException;
  if (err?.name === 'NotAllowedError') return 'Microphone access was blocked. Allow the microphone for this site and try again.';
  if (err?.name === 'NotFoundError') return 'No microphone was found.';
  return (err as Error)?.message ?? String(e);
};

// ------------------------------------------------------------------ Edit
export function EditPanel({ p, upd, status }: PanelProps) {
  const e = p.edit;
  const len = status.vocal?.duration ?? 0;
  const loop = status.loop;
  const hasSel = loop.end - loop.start > 0.02;
  const cutSelection = () => {
    if (!hasSel) return;
    // loop region is in timeline time; cuts are in clip time
    const a = Math.max(0, loop.start - engine.vocalStart);
    const b = Math.min(len, loop.end - engine.vocalStart);
    if (b - a < 0.01) return;
    upd('edit', { cuts: [...e.cuts, { start: a, end: b }] });
  };
  return (
    <>
      <Module title="Vocal clip" accent="#3ee6c4" right={<span className="tag">non-destructive</span>}>
        <div className="knob-row">
          <Knob label="Trim start" value={e.trimStart} min={0} max={Math.max(1, len)} step={0.01} format={(v) => `${v.toFixed(2)} s`} defaultValue={0} onChange={(v) => upd('edit', { trimStart: v })} disabled={!len} />
          <Knob label="Trim end" value={e.trimEnd} min={0} max={Math.max(1, len)} step={0.01} format={(v) => `${v.toFixed(2)} s`} defaultValue={0} onChange={(v) => upd('edit', { trimEnd: v })} disabled={!len} />
          <Knob label="Fade in" value={e.fadeIn} min={0} max={5} step={0.01} format={(v) => `${v.toFixed(2)} s`} defaultValue={0} onChange={(v) => upd('edit', { fadeIn: v })} disabled={!len} />
          <Knob label="Fade out" value={e.fadeOut} min={0} max={10} step={0.01} format={(v) => `${v.toFixed(2)} s`} defaultValue={0} onChange={(v) => upd('edit', { fadeOut: v })} disabled={!len} />
        </div>
        <p className="note muted">Edits never touch your file: they're applied as a gain envelope with 8 ms click-free crossfades, and can be undone at any time.</p>
      </Module>
      <Module title="Cuts & loop" accent="#ffcf4a" right={<span className="hint">drag on the ruler to select</span>}>
        <div className="sync-readout">
          <small>Selection</small>
          <strong>{hasSel ? `${fmtTime(loop.start)} – ${fmtTime(loop.end)}` : 'none'}</strong>
        </div>
        <div className="row wrap">
          <label className="lm">
            <Switch on={loop.on} onChange={(v) => engine.setLoop({ on: v && hasSel })} label="Loop" />
            Loop selection (L)
          </label>
          <button className="btn" disabled={!hasSel || !len} onClick={cutSelection} title="Silence the vocal inside the selection (X)">
            ✂ Cut vocal in selection
          </button>
          <button className="btn ghost" disabled={!hasSel} onClick={() => engine.setLoop({ start: 0, end: 0, on: false })}>
            Clear selection
          </button>
        </div>
        {e.cuts.length > 0 && (
          <ul className="cuts">
            {e.cuts.map((c, i) => (
              <li key={i}>
                <span>
                  {fmtTime(c.start + engine.vocalStart)} – {fmtTime(c.end + engine.vocalStart)}
                </span>
                <button className="btn ghost xs" onClick={() => upd('edit', { cuts: e.cuts.filter((_, j) => j !== i) })}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        )}
      </Module>
    </>
  );
}

// ------------------------------------------------------------------ Dynamics / color
export function GateModule({ p, upd }: PanelProps) {
  const g = p.gate;
  return (
    <Module title="Noise gate" on={g.enabled} onToggle={(v) => upd('gate', { enabled: v })} accent="#8b90a0" right={<span className="tag">expander</span>}>
      <div className="knob-row">
        <Knob label="Threshold" value={g.threshold} min={-80} max={-10} unit=" dB" defaultValue={-50} onChange={(v) => upd('gate', { threshold: v })} disabled={!g.enabled} />
        <Knob label="Range" value={g.range} min={0} max={60} unit=" dB" defaultValue={18} onChange={(v) => upd('gate', { range: v })} disabled={!g.enabled} />
        <Knob label="Attack" value={g.attack} min={0.1} max={50} log step={0.1} unit=" ms" defaultValue={2} onChange={(v) => upd('gate', { attack: v })} disabled={!g.enabled} />
        <Knob label="Release" value={g.release} min={10} max={1000} log step={1} unit=" ms" format={(v) => `${Math.round(v)} ms`} defaultValue={120} onChange={(v) => upd('gate', { release: v })} disabled={!g.enabled} />
      </div>
      <p className="note muted">Turns down the gaps between phrases (room tone, headphone spill). 40 ms hold and 3 dB hysteresis prevent chatter.</p>
    </Module>
  );
}

export function SaturationModule({ p, upd }: PanelProps) {
  const s = p.saturation;
  return (
    <Module title="Saturation" accent="#ff9f5a" right={<span className="tag">tape · 4× oversampled</span>}>
      <div className="knob-row">
        <Knob label="Drive" value={s.drive * 100} min={0} max={100} step={1} unit="%" defaultValue={15} onChange={(v) => upd('saturation', { drive: v / 100 })} color="#ff9f5a" />
        <Knob label="Mix" value={s.mix * 100} min={0} max={100} step={1} unit="%" defaultValue={35} onChange={(v) => upd('saturation', { mix: v / 100 })} color="#ff9f5a" disabled={s.drive <= 0} />
      </div>
      <p className="note muted">Soft-clip harmonics add warmth and help a thin phone vocal cut through the beat.</p>
    </Module>
  );
}

export function DoublerModule({ p, upd }: PanelProps) {
  const d = p.doubler;
  return (
    <Module title="Vocal doubler" accent="#9b7bff" right={<span className="tag">stereo</span>}>
      <div className="knob-row">
        <Knob label="Mix" value={d.mix * 100} min={0} max={100} step={1} unit="%" defaultValue={0} onChange={(v) => upd('doubler', { mix: v / 100 })} color="#9b7bff" />
        <Knob label="Spread" value={d.spread * 100} min={0} max={100} step={1} unit="%" defaultValue={50} onChange={(v) => upd('doubler', { spread: v / 100 })} color="#9b7bff" disabled={d.mix <= 0} />
      </div>
      <p className="note muted">Two slowly modulated short delays panned hard left/right create a wide "double-tracked" chorus behind the centred lead.</p>
    </Module>
  );
}

// ------------------------------------------------------------------ Master
export function MasterEqModule({ p, upd }: PanelProps) {
  const m = p.master;
  return (
    <Module title="Master EQ" accent="#ff9f5a" right={<span className="tag">4-band</span>}>
      <div className="knob-row">
        <Knob label="Low 110" value={m.lowTone} min={-6} max={6} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('master', { lowTone: v })} disabled={!m.enabled} color="#ff9f5a" />
        <Knob label="Low-mid" value={m.lowMidGain} min={-6} max={6} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('master', { lowMidGain: v })} disabled={!m.enabled} color="#ffcf4a" />
        <Knob label="LM freq" value={m.lowMidFreq} min={120} max={1000} log step={1} format={fmtHz} defaultValue={350} onChange={(v) => upd('master', { lowMidFreq: v })} disabled={!m.enabled} color="#ffcf4a" />
        <Knob label="High-mid" value={m.highMidGain} min={-6} max={6} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('master', { highMidGain: v })} disabled={!m.enabled} color="#3ee6c4" />
        <Knob label="HM freq" value={m.highMidFreq} min={1000} max={8000} log step={10} format={fmtHz} defaultValue={2500} onChange={(v) => upd('master', { highMidFreq: v })} disabled={!m.enabled} color="#3ee6c4" />
        <Knob label="High 9k" value={m.highTone} min={-6} max={6} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('master', { highTone: v })} disabled={!m.enabled} color="#9b7bff" />
      </div>
    </Module>
  );
}

export function MultibandModule({ p, upd }: PanelProps) {
  const mb = p.multiband;
  const grRef = useRef<HTMLDivElement>(null);
  useRaf(() => {
    if (!grRef.current) return;
    const gr = engine.status.playing ? engine.multibandReduction() : [0, 0, 0];
    updateGrRows(grRef.current, [['Low', gr[0]], ['Mid', gr[1]], ['High', gr[2]]]);
  });
  const off = !p.master.enabled || !mb.enabled;
  return (
    <Module title="Multiband compressor" on={mb.enabled} onToggle={(v) => upd('multiband', { enabled: v })} accent="#3ee6c4" className="wide" right={<span className="tag">3-band · Linkwitz-Riley</span>}>
      <div className="knob-row">
        <Knob label="Low X" value={mb.lowX} min={60} max={500} log step={1} format={fmtHz} defaultValue={180} onChange={(v) => upd('multiband', { lowX: v })} disabled={off} color="#8b90a0" />
        <Knob label="High X" value={mb.highX} min={1500} max={10000} log step={10} format={fmtHz} defaultValue={4500} onChange={(v) => upd('multiband', { highX: v })} disabled={off} color="#8b90a0" />
        <Knob label="Low thr" value={mb.lowThr} min={-40} max={0} unit=" dB" defaultValue={-20} onChange={(v) => upd('multiband', { lowThr: v })} disabled={off} color="#ff9f5a" />
        <Knob label="Mid thr" value={mb.midThr} min={-40} max={0} unit=" dB" defaultValue={-18} onChange={(v) => upd('multiband', { midThr: v })} disabled={off} color="#ffcf4a" />
        <Knob label="High thr" value={mb.highThr} min={-40} max={0} unit=" dB" defaultValue={-22} onChange={(v) => upd('multiband', { highThr: v })} disabled={off} color="#3ee6c4" />
        <Knob label="Ratio" value={mb.ratio} min={1} max={8} step={0.1} format={(v) => `${v.toFixed(1)}:1`} defaultValue={2} onChange={(v) => upd('multiband', { ratio: v })} disabled={off} />
      </div>
      <div className="gr" ref={grRef} />
    </Module>
  );
}

export function ReferencePanel({ status, actions }: PanelProps) {
  const input = useRef<HTMLInputElement>(null);
  const r = status.reference;
  const pr = status.processedReport;
  return (
    <Module title="Reference track" accent="#ff5a6a" className="wide" right={<span className="tag">A/B · level-matched</span>}>
      <input
        ref={input}
        type="file"
        accept="audio/*,.wav,.mp3,.m4a,.aac,.flac,.ogg"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) actions.loadReference(f);
          e.target.value = '';
        }}
      />
      {r ? (
        <>
          <div className="row wrap">
            <strong className="ref-name" title={r.name}>
              {r.name}
            </strong>
            <button className={`btn sm ${status.ab === 'reference' ? 'primary' : ''}`} onClick={() => engine.setAB(status.ab === 'reference' ? 'processed' : 'reference')}>
              {status.ab === 'reference' ? 'Hearing reference' : 'Listen (R)'}
            </button>
            <button className="btn ghost sm" onClick={() => input.current?.click()}>
              Replace
            </button>
            <button className="btn ghost sm danger" onClick={() => engine.removeReference()}>
              Remove
            </button>
          </div>
          <p className="note muted">
            Reference {lufs(r.loudness?.integrated)} LUFS / {lufs(r.loudness?.truePeak)} dBTP · your master {lufs(pr?.integrated)} LUFS
            {status.levelMatch ? ` · played ${fmtDb(engine.referenceTrim())} dB to match` : ''}.
          </p>
        </>
      ) : (
        <div className="row">
          <button className="btn" onClick={() => input.current?.click()} disabled={busy(status)}>
            Load a reference song
          </button>
          <span className="note muted">Compare your master against a released track in the same style.</span>
        </div>
      )}
      <TonalBalance master={status.tonal.master} reference={status.tonal.reference} />
    </Module>
  );
}

/** 1/3-octave long-term spectrum of the master (and reference), normalised to the 100 Hz–10 kHz mean. */
export function TonalBalance({ master, reference }: { master?: number[]; reference?: number[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const draw = () => {
      const { ctx, w, h } = fitCanvas(c);
      ctx.clearRect(0, 0, w, h);
      const lo = Math.log(20);
      const hi = Math.log(20000);
      const X = (f: number) => ((Math.log(f) - lo) / (hi - lo)) * w;
      const Y = (db: number) => h / 2 - (Math.max(-24, Math.min(24, db)) / 24) * (h / 2 - 6);
      ctx.font = '9px ui-monospace, Menlo, monospace';
      for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        ctx.fillRect(Math.round(X(f)), 0, 1, h);
        ctx.fillStyle = '#5b6070';
        ctx.fillText(fmtHz(f), X(f) + 3, h - 4);
      }
      for (const d of [-12, 0, 12]) {
        ctx.fillStyle = d === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)';
        ctx.fillRect(0, Math.round(Y(d)), w, 1);
      }
      const line = (v: number[], color: string, width: number) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        v.forEach((db, i) => {
          if (!Number.isFinite(db)) return;
          const x = X(THIRD_OCTAVES[i]);
          if (i === 0) ctx.moveTo(x, Y(db));
          else ctx.lineTo(x, Y(db));
        });
        ctx.stroke();
      };
      if (reference) line(reference, '#ff5a6a', 1.5);
      if (master) line(master, '#c6f432', 2);
      if (!master && !reference) {
        ctx.fillStyle = '#5b6070';
        ctx.font = '12px Inter, system-ui, sans-serif';
        ctx.fillText('Tonal balance appears after the master preview renders', 12, h / 2 - 8);
      }
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(c);
    return () => ro.disconnect();
  }, [master, reference]);
  return (
    <div className="tonal">
      <canvas ref={ref} />
      <div className="legend">
        <span style={{ color: '#c6f432' }}>■ your master</span>
        {reference && <span style={{ color: '#ff5a6a' }}>■ reference</span>}
        <span>1/3-octave, dB vs. 100 Hz–10 kHz average</span>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Pitch graph
const midi = (f: number) => 69 + 12 * Math.log2(f / 440);
const SCALES: Record<string, number[]> = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };

/** Detected pitch (grey) vs. corrected pitch (purple) against the scale's note rows. */
export function PitchGraph({ p, status }: { p: SessionParams; status: EngineStatus }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const data = engine.pitchData;
  const range = useRef<{ lo: number; hi: number } | null>(null);
  useEffect(() => {
    range.current = null;
    if (!data) return;
    const ms: number[] = [];
    for (const f of data.f0) if (f > 0) ms.push(midi(f));
    if (!ms.length) return;
    ms.sort((a, b) => a - b);
    range.current = { lo: Math.floor(ms[Math.floor(ms.length * 0.02)]) - 2, hi: Math.ceil(ms[Math.floor(ms.length * 0.98)]) + 2 };
  }, [data, status.pitchVersion]);

  const changed = useRedrawGate();
  useRaf(() => {
    const c = ref.current;
    if (!c) return;
    if (!changed(engine.position(), engine.pitchData, range.current, p.pitch, status.vocal, c.clientWidth, c.clientHeight)) return;
    const { ctx, w, h } = fitCanvas(c);
    ctx.clearRect(0, 0, w, h);
    const d = engine.pitchData;
    const rg = range.current;
    if (!d || !rg) {
      ctx.fillStyle = '#5b6070';
      ctx.font = '12px Inter, system-ui, sans-serif';
      ctx.fillText(p.pitch.enabled ? (status.vocal ? 'Analyzing pitch…' : 'Load a vocal to see its pitch') : 'Enable pitch correction to see the detected and corrected pitch', 12, h / 2);
      return;
    }
    const dur = (d.f0.length * d.hop) / SAMPLE_RATE;
    const pos = engine.position() - engine.vocalStart;
    // show a 12 s window around the playhead
    const win = Math.min(dur, 12);
    const t0 = Math.max(0, Math.min(dur - win, pos - win * 0.3));
    const X = (t: number) => ((t - t0) / win) * w;
    const Y = (m: number) => h - ((m - rg.lo) / (rg.hi - rg.lo)) * h;
    const scale = SCALES[p.pitch.scale];
    ctx.font = '9px ui-monospace, Menlo, monospace';
    for (let m = Math.ceil(rg.lo); m <= rg.hi; m++) {
      const pc = (((m - p.pitch.key) % 12) + 12) % 12;
      const inScale = scale.includes(pc);
      ctx.fillStyle = inScale ? (pc === 0 ? 'rgba(155,123,255,0.18)' : 'rgba(255,255,255,0.06)') : 'rgba(255,255,255,0.015)';
      ctx.fillRect(0, Y(m + 0.5), w, Math.max(1, Y(m - 0.5) - Y(m + 0.5)));
      if (inScale) {
        ctx.fillStyle = '#6b7080';
        ctx.fillText(`${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`, 4, Y(m) + 3);
      }
    }
    const i0 = Math.max(0, Math.floor((t0 * SAMPLE_RATE) / d.hop));
    const i1 = Math.min(d.f0.length, Math.ceil(((t0 + win) * SAMPLE_RATE) / d.hop));
    const trace = (corr: boolean, color: string, lw: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      let pen = false;
      for (let i = i0; i < i1; i++) {
        const f = d.f0[i];
        if (!(f > 0)) {
          pen = false;
          continue;
        }
        const m = midi(f) + (corr ? d.semis[i] : 0);
        const x = X((i * d.hop) / SAMPLE_RATE);
        if (pen) ctx.lineTo(x, Y(m));
        else ctx.moveTo(x, Y(m));
        pen = true;
      }
      ctx.stroke();
    };
    trace(false, 'rgba(200,205,220,0.45)', 1.2);
    trace(true, '#9b7bff', 2);
    const px = X(pos);
    if (px >= 0 && px <= w) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(px, 0, 1.5, h);
    }
  });

  return (
    <div className="pitch-graph">
      <canvas ref={ref} />
      <div className="legend">
        <span style={{ color: '#c8cddc' }}>— detected</span>
        <span style={{ color: '#9b7bff' }}>— corrected</span>
        <span>rows = notes of {NOTE_NAMES[p.pitch.key]} {p.pitch.scale}</span>
      </div>
    </div>
  );
}
