import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { engine, SAMPLE_RATE } from './audio/engine';
import { DEFAULT_PARAMS, NOTE_NAMES, type SessionParams } from './audio/params';
import { smartSettings } from './audio/smart';
import { songMasterSettings, stereoStats } from './audio/songMaster';
import { dsp } from './audio/workerClient';
import { Switch, fmtTime, useMediaQuery, useRaf } from './ui/controls';
import { ExportDialog } from './ui/ExportDialog';
import { FinishTrack, type FinishRunner } from './ui/FinishTrack';
import { canAddToHomeScreen, useInstallPrompt } from './ui/install';
import { IosInstall } from './ui/IosInstall';
import { Meters } from './ui/Meters';
import {
  DynamicsPanel,
  EnhancePanel,
  EqPanel,
  FilesPanel,
  FxPanel,
  MasterPanel,
  MixPanel,
  PitchPanel,
  SyncPanel,
  type PanelProps,
  type Section,
} from './ui/Panels';
import { EditPanel, micError, RecordPanel, type RecSettings } from './ui/Studio';
import { Timeline } from './ui/Timeline';
import { UpdateBanner } from './ui/UpdateBanner';

const STORE_KEY = 'tonecraft.params.v2';
const OLD_STORE_KEY = 'tonecraft.params.v1';
const REC_KEY = 'tonecraft.rec.v1';

function loadParams(): SessionParams {
  try {
    let raw = localStorage.getItem(STORE_KEY);
    const migrating = !raw;
    if (!raw) raw = localStorage.getItem(OLD_STORE_KEY);
    if (!raw) return DEFAULT_PARAMS;
    const saved = JSON.parse(raw) as Partial<SessionParams>;
    const out = { ...DEFAULT_PARAMS } as Record<string, unknown>;
    for (const [k, v] of Object.entries(DEFAULT_PARAMS)) {
      const s = (saved as Record<string, unknown>)[k];
      if (s === undefined) continue;
      out[k] = typeof v === 'object' ? { ...v, ...(s as object) } : s;
    }
    // per-file values never carry over between sessions
    out.offset = 0;
    out.edit = DEFAULT_PARAMS.edit;
    out.master = { ...(out.master as object), drive: 0 };
    // settings saved by v1.x had the echo (tempo delay) on by default: turn it off once
    if (migrating) out.delay = { ...(out.delay as object), mix: 0 };
    return out as unknown as SessionParams;
  } catch {
    return DEFAULT_PARAMS;
  }
}

function loadRec(): RecSettings {
  try {
    return { deviceId: '', monitor: false, latencyMs: 0, ...JSON.parse(localStorage.getItem(REC_KEY) || '{}') };
  } catch {
    return { deviceId: '', monitor: false, latencyMs: 0 };
  }
}

type Tab = 'files' | 'mix' | 'edit' | 'enhance' | 'eq' | 'dynamics' | 'pitch' | 'fx' | 'master';
const RACK_TABS: { id: Tab; label: string }[] = [
  { id: 'edit', label: 'Edit' },
  { id: 'enhance', label: 'Enhance' },
  { id: 'eq', label: 'EQ' },
  { id: 'dynamics', label: 'Dynamics' },
  { id: 'pitch', label: 'Pitch' },
  { id: 'fx', label: 'FX' },
  { id: 'master', label: 'Master' },
];
const MOBILE_TABS: { id: Tab; label: string }[] = [{ id: 'files', label: 'Files' }, { id: 'mix', label: 'Mix' }, ...RACK_TABS];
// a finished song only goes through the master bus
const SONG_RACK_TABS: { id: Tab; label: string }[] = [{ id: 'master', label: 'Master' }];
const SONG_MOBILE_TABS: { id: Tab; label: string }[] = [{ id: 'files', label: 'Files' }, ...SONG_RACK_TABS];

/** Undo history for every parameter change; rapid changes (a knob drag) coalesce into one step. */
function useHistory(initial: SessionParams) {
  const [params, setParamsRaw] = useState(initial);
  const h = useRef({ past: [] as SessionParams[], future: [] as SessionParams[], committed: initial, last: 0, travelling: false });
  const [, bump] = useState(0);
  useEffect(() => {
    const H = h.current;
    if (params === H.committed) return;
    if (H.travelling) {
      H.travelling = false;
    } else {
      const now = performance.now();
      if (now - H.last > 600) {
        H.past.push(H.committed);
        if (H.past.length > 200) H.past.shift();
      }
      H.last = now;
      H.future = [];
    }
    H.committed = params;
    bump((n) => n + 1);
  }, [params]);
  const undo = useCallback(() => {
    const H = h.current;
    const prev = H.past.pop();
    if (!prev) return;
    H.future.push(H.committed);
    H.travelling = true;
    H.last = 0;
    setParamsRaw(prev);
  }, []);
  const redo = useCallback(() => {
    const H = h.current;
    const next = H.future.pop();
    if (!next) return;
    H.past.push(H.committed);
    H.travelling = true;
    H.last = 0;
    setParamsRaw(next);
  }, []);
  const reset = useCallback((p: SessionParams) => {
    h.current = { past: [], future: [], committed: p, last: 0, travelling: false };
    setParamsRaw(p);
    bump((n) => n + 1);
  }, []);
  return { params, setParams: setParamsRaw, undo, redo, reset, canUndo: h.current.past.length > 0, canRedo: h.current.future.length > 0 };
}

async function saveBlob(blob: Blob, name: string) {
  const w = window as unknown as { showSaveFilePicker?: (o: object) => Promise<{ createWritable: () => Promise<{ write: (b: Blob) => Promise<void>; close: () => Promise<void> }> }> };
  if (w.showSaveFilePicker) {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: name, types: [{ description: 'ToneCraft project', accept: { 'application/octet-stream': ['.tonecraft'] } }] });
      const s = await handle.createWritable();
      await s.write(blob);
      await s.close();
      return;
    } catch (e) {
      if ((e as DOMException).name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export default function App() {
  const status = useSyncExternalStore(engine.subscribe, engine.getStatus);
  const { params, setParams, undo, redo, reset, canUndo, canRedo } = useHistory(loadParams());
  const [tab, setTab] = useState<Tab>('enhance');
  const [mTab, setMTab] = useState<Tab>('files');
  const [showExport, setShowExport] = useState(false);
  const [showFinish, setShowFinish] = useState(false);
  const [songMode, setSongModeRaw] = useState(() => localStorage.getItem('tonecraft.mode') === 'song');
  const setSongMode = (v: boolean) => {
    if (v === songMode) return;
    if (v && engine.status.vocal) {
      if (!confirm('Switch to finished-song mode? The vocal track will be removed from this session.')) return;
      engine.removeTrack('vocal');
    }
    setSongModeRaw(v);
    localStorage.setItem('tonecraft.mode', v ? 'song' : 'vocal');
    setTab(v ? 'master' : 'enhance');
  };
  const [notes, setNotes] = useState<PanelProps['notes']>({});
  const [rec, setRecRaw] = useState<RecSettings>(loadRec);
  const mobile = useMediaQuery('(max-width: 900px)');
  const timeRef = useRef<HTMLSpanElement>(null);
  const projectInput = useRef<HTMLInputElement>(null);
  const install = useInstallPrompt();
  const [iosInstallable] = useState(canAddToHomeScreen);
  const [showIosInstall, setShowIosInstall] = useState(false);

  const setRec = (r: RecSettings) => {
    setRecRaw(r);
    localStorage.setItem(REC_KEY, JSON.stringify(r));
  };

  useEffect(() => {
    engine.setParams(params);
    const t = setTimeout(() => localStorage.setItem(STORE_KEY, JSON.stringify(params)), 300);
    return () => clearTimeout(t);
  }, [params]);

  useRaf(() => {
    if (!timeRef.current) return;
    const pos = engine.position();
    const txt = fmtTime(pos);
    if (timeRef.current.textContent !== txt) timeRef.current.textContent = txt;
    if (status.playing && !status.recording && pos >= status.duration) engine.stop();
  });

  const upd = useCallback(<K extends Section>(k: K, patch: Partial<SessionParams[K]>) => {
    setParams((p) => ({ ...p, [k]: { ...p[k], ...patch } }));
  }, [setParams]);
  const setP = useCallback((fn: (p: SessionParams) => SessionParams) => setParams(fn), [setParams]);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const guard = async (label: string, fn: () => Promise<void>) => {
    try {
      engine.setTask({ label, progress: 0.3 });
      await fn();
    } catch (e) {
      engine.setError((e as Error).message);
    } finally {
      engine.setTask(null);
    }
  };

  const autoSync = async (silent = false) => {
    const v = engine.rawVocalMono;
    const b = engine.beatMono();
    if (!v || !b) return;
    await guard('Aligning vocal to instrumental…', async () => {
      const r = await dsp.sync(v, b, SAMPLE_RATE);
      const ok = r.confidence > 7;
      if (ok) setParams((p) => ({ ...p, offset: Math.round(r.offset * 1000) / 1000 }));
      if (!silent || ok)
        setNotes((n) => ({
          ...n,
          sync: ok
            ? `Found the beat inside your recording: vocal placed at ${(r.offset * 1000).toFixed(0)} ms (confidence ${r.confidence.toFixed(0)}).`
            : `No beat bleed found in the vocal (confidence ${r.confidence.toFixed(1)}) — likely recorded on headphones. Drag the clip or nudge to align.`,
        }));
    });
  };

  /** Vocal fader that puts the lead ~1 LU above the instrumental (measured on rendered stems). */
  const balanceGain = async (p: SessionParams) => {
    await engine.ensurePrepared();
    const dry = { ...p, master: { ...p.master, enabled: false } };
    const [v, b] = await Promise.all([engine.render(dry, 'processed', { stem: 'vocal' }), engine.render(dry, 'processed', { stem: 'beat' })]);
    const [lv, lb] = await Promise.all([engine.measure(v), engine.measure(b)]);
    if (!Number.isFinite(lv.integrated) || !Number.isFinite(lb.integrated)) return null;
    const delta = lb.integrated + 1 - lv.integrated;
    return { gain: Math.max(-24, Math.min(12, Math.round((p.vocal.gain + delta) * 10) / 10)), lv: lv.integrated, lb: lb.integrated };
  };

  /** One-tap finish: originals as-is, or enhance → (tune) → balance → master → 24-bit/48 kHz WAV. */
  const finishTrack: FinishRunner = async ({ mode, tune }, onStep) => {
    if (mode === 'original') {
      onStep('deliver');
      return engine.exportMix(paramsRef.current, { format: 'wav', depth: 24, kbps: 0, what: 'original' });
    }
    let p = paramsRef.current;
    const apply = (np: SessionParams) => {
      p = np;
      engine.setParams(np);
      setParams(np);
    };
    if (songMode || (!engine.rawVocal && engine.beat)) {
      // ---- finished song: measurement-driven mastering of the whole mix
      const buf = engine.beat!;
      onStep('analyze');
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      const [loud, tonal] = await Promise.all([dsp.loudness(chans, SAMPLE_RATE), dsp.tonalBalance(chans, SAMPLE_RATE)]);
      const stereo = stereoStats(buf);
      onStep('eq');
      const { params: np, notes: n } = songMasterSettings(p, tonal, loud, stereo, engine.status.tonal.reference ?? null);
      apply(np);
      onStep('dynamics');
      await new Promise((r) => setTimeout(r, 50));
      onStep('master');
      const { drive, report } = await engine.optimizeLoudness(p);
      apply({ ...p, master: { ...p.master, drive } });
      n.push(`Mastered: ${report.integrated.toFixed(1)} LUFS, ${report.truePeak.toFixed(1)} dBTP (was ${loud.integrated.toFixed(1)} LUFS, ${loud.truePeak.toFixed(1)} dBTP).`);
      onStep('deliver');
      const out = await engine.exportMix(p, { format: 'wav', depth: 24, kbps: 0, what: 'master' });
      return { ...out, notes: n };
    }
    onStep('enhance');
    if (engine.rawVocalMono) {
      apply({ ...p, enhance: { ...p.enhance, denoise: true } });
      await engine.ensurePrepared();
      const a = await dsp.analyzeVocal(engine.currentVocalSamples()!, SAMPLE_RATE);
      const { params: np, notes: n } = smartSettings(a, p);
      apply(np);
      setNotes((o) => ({ ...o, smart: n }));
    }
    if (tune && engine.rawVocalMono) {
      onStep('tune');
      const k = await dsp.key(engine.rawVocalMono, SAMPLE_RATE);
      apply({ ...p, pitch: { ...p.pitch, enabled: true, key: k.key, scale: k.scale, strength: 0.6, speedMs: 80 } });
      await engine.ensurePrepared();
    }
    if (engine.rawVocal && engine.beat) {
      onStep('balance');
      const r = await balanceGain(p);
      if (r) apply({ ...p, vocal: { ...p.vocal, gain: r.gain } });
    }
    onStep('master');
    apply({ ...p, master: { ...p.master, enabled: true, targetLufs: -14, ceiling: -1 } });
    const { drive } = await engine.optimizeLoudness(p);
    apply({ ...p, master: { ...p.master, drive } });
    onStep('deliver');
    return engine.exportMix(p, { format: 'wav', depth: 24, kbps: 0, what: 'master' });
  };

  const toggleRecord = async () => {
    if (engine.status.recording) {
      const r = await engine.stopRecording(rec.latencyMs);
      if (r) {
        setParams((p) => ({ ...p, offset: r.offset, edit: DEFAULT_PARAMS.edit }));
        setNotes((n) => ({ ...n, sync: `Take placed at ${(r.offset * 1000).toFixed(0)} ms (latency compensated by ${Math.round(engine.latencyEstimate(rec.latencyMs) * 1000)} ms).` }));
      }
    } else {
      try {
        await engine.startRecording(rec.deviceId || undefined, rec.monitor);
      } catch (e) {
        engine.setError(micError(e));
      }
    }
  };

  const actions: PanelProps['actions'] = {
    load: async (which, f) => {
      if (which === 'beat' && songMode) {
        const r = await engine.loadBeat(f);
        if (r) {
          // a mastered song is judged against the original; start neutral and open Finish
          setParams((p) => ({ ...p, bpm: r.bpm, beat: { ...p.beat, gain: 0, pan: 0, mute: false, solo: false } }));
          setShowFinish(true);
        }
        return;
      }
      if (which === 'vocal') {
        setParams((p) => ({ ...p, edit: DEFAULT_PARAMS.edit }));
        await engine.loadVocal(f);
      } else {
        const r = await engine.loadBeat(f);
        if (r) setParams((p) => ({ ...p, bpm: r.bpm }));
      }
      if (engine.rawVocal && engine.beat) autoSync(true);
    },
    remove: (which) => engine.removeTrack(which),
    autoSync: () => autoSync(false),
    smartAssist: () =>
      guard('Analyzing vocal…', async () => {
        const x = engine.currentVocalSamples();
        if (!x) return;
        const a = await dsp.analyzeVocal(x, SAMPLE_RATE);
        const { params: np, notes: n } = smartSettings(a, paramsRef.current);
        setParams(np);
        setNotes((o) => ({ ...o, smart: n }));
      }),
    autoBalance: () =>
      guard('Balancing vocal against the beat…', async () => {
        // A lead vocal typically sits ~1 LU above the instrumental's integrated loudness.
        const r = await balanceGain(paramsRef.current);
        if (!r) return;
        upd('vocal', { gain: r.gain });
        setNotes((o) => ({
          ...o,
          balance: `Vocal ${r.lv.toFixed(1)} LUFS vs. beat ${r.lb.toFixed(1)} LUFS → vocal fader set to ${r.gain > 0 ? '+' : ''}${r.gain} dB.`,
        }));
      }),
    detectKey: () =>
      guard('Detecting key…', async () => {
        if (!engine.rawVocalMono) return;
        const r = await dsp.key(engine.rawVocalMono, SAMPLE_RATE);
        upd('pitch', { key: r.key, scale: r.scale });
        setNotes((o) => ({ ...o, key: `Detected ${NOTE_NAMES[r.key]} ${r.scale} from the melody's pitch-class profile (r = ${r.confidence.toFixed(2)}).` }));
      }),
    optimize: async () => {
      try {
        const { drive, report } = await engine.optimizeLoudness(paramsRef.current);
        upd('master', { drive });
        setNotes((o) => ({
          ...o,
          master: `Drive ${drive > 0 ? '+' : ''}${drive} dB → ${report.integrated.toFixed(1)} LUFS integrated, ${report.truePeak.toFixed(1)} dBTP true peak.`,
        }));
      } catch (e) {
        engine.setError((e as Error).message);
        engine.setTask(null);
      }
    },
    preview: (which) => {
      setParams((p) => ({ ...p, vocal: { ...p.vocal, solo: which === 'vocal' }, beat: { ...p.beat, solo: which === 'beat' } }));
      setTimeout(() => engine.play(which === 'vocal' ? engine.vocalStart : engine.beatStart), 30);
    },
    record: toggleRecord,
    loadReference: (f) => engine.loadReference(f),
  };

  // ---------------------------------------------------------------- projects
  const newProject = () => {
    if ((engine.status.vocal || engine.status.beat) && !confirm('Start a new project? Unsaved changes to this session will be lost.')) return;
    engine.stop();
    engine.removeTrack('vocal');
    engine.removeTrack('beat');
    engine.removeReference();
    engine.setLoop({ start: 0, end: 0, on: false });
    setNotes({});
    reset(DEFAULT_PARAMS);
  };
  const saveProject = async () => {
    const base = (engine.vocalFile?.name ?? engine.beatFile?.name ?? 'Untitled').replace(/\.[^.]+$/, '');
    await saveBlob(engine.saveProject(paramsRef.current), `${base}.tonecraft`);
  };
  const openProject = async (f: File) => {
    try {
      engine.setTask({ label: 'Opening project…', progress: 0.1 });
      const p = await engine.openProject(f);
      setNotes({});
      reset(p);
    } catch (e) {
      engine.setError((e as Error).message);
    } finally {
      engine.setTask(null);
    }
  };

  const togglePlay = () => (status.playing ? (status.recording ? toggleRecord() : engine.pause()) : engine.play());
  const toggleLoop = () => {
    const l = engine.status.loop;
    if (l.end - l.start > 0.02) engine.setLoop({ on: !l.on });
    else engine.setError('Drag across the timeline ruler to select a loop region first.');
  };
  const cutSelection = () => {
    const l = engine.status.loop;
    const len = engine.status.vocal?.duration ?? 0;
    const a = Math.max(0, l.start - engine.vocalStart);
    const b = Math.min(len, l.end - engine.vocalStart);
    if (b - a > 0.01) setParams((p) => ({ ...p, edit: { ...p.edit, cuts: [...p.edit.cuts, { start: a, end: b }] } }));
  };

  const keyRef = useRef({ undo, redo, saveProject, toggleLoop, cutSelection, toggleRecord, togglePlay });
  keyRef.current = { undo, redo, saveProject, toggleLoop, cutSelection, toggleRecord, togglePlay };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const k = keyRef.current;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) k.redo();
        else k.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        k.redo();
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        k.saveProject();
      } else if (mod) {
        return;
      } else if (e.code === 'Space') {
        e.preventDefault();
        k.togglePlay();
      } else if (e.key === 'b' || e.key === 'B') {
        engine.setAB(engine.status.ab === 'processed' ? 'original' : 'processed');
      } else if (e.key === 'r' || e.key === 'R') {
        if (engine.reference) engine.setAB(engine.status.ab === 'reference' ? 'processed' : 'reference');
      } else if (e.key === 'l' || e.key === 'L') {
        k.toggleLoop();
      } else if (e.key === 'x' || e.key === 'X') {
        k.cutSelection();
      } else if (e.key === 'Home' || e.key === 'Enter') {
        engine.seek(0);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const pp: PanelProps = { p: params, status, upd, setP, actions, notes, rec, setRec, songMode, setSongMode };
  const hasAudio = !!(status.vocal || status.beat);

  const renderTab = (t0: Tab) => {
    const t: Tab = songMode && t0 !== 'files' ? 'master' : t0;
    switch (t) {
      case 'files':
        return (
          <>
            <FilesPanel {...pp} />
            {!songMode && <RecordPanel {...pp} />}
            {!songMode && <SyncPanel {...pp} />}
          </>
        );
      case 'mix':
        return <MixPanel {...pp} />;
      case 'edit':
        return <EditPanel {...pp} />;
      case 'enhance':
        return <EnhancePanel {...pp} />;
      case 'eq':
        return <EqPanel {...pp} />;
      case 'dynamics':
        return <DynamicsPanel {...pp} />;
      case 'pitch':
        return <PitchPanel {...pp} />;
      case 'fx':
        return <FxPanel {...pp} />;
      case 'master':
        return <MasterPanel {...pp} />;
    }
  };

  const abSwitch = (
    <div className="ab" role="group" aria-label="Before / after / reference">
      <button className={status.ab === 'original' ? 'on' : ''} onClick={() => engine.setAB('original')} title="Hear the unprocessed recording (B)">
        Before
      </button>
      <button className={status.ab === 'processed' ? 'on' : ''} onClick={() => engine.setAB('processed')} title="Hear the processed mix (B)">
        After
      </button>
      {status.reference && (
        <button className={status.ab === 'reference' ? 'on ref' : ''} onClick={() => engine.setAB('reference')} title="Hear the reference track (R)">
          Ref
        </button>
      )}
    </div>
  );

  const transport = (
    <div className="transport">
      <button className="icon-btn" onClick={() => engine.seek(status.loop.on ? status.loop.start : 0)} aria-label="Back to start" title="Back to start">
        ⏮
      </button>
      <button className="play" onClick={togglePlay} disabled={!hasAudio && !status.recording} aria-label={status.playing ? 'Pause' : 'Play'}>
        {status.playing ? '❚❚' : '▶'}
      </button>
      <button className="icon-btn" onClick={() => (status.recording ? toggleRecord() : engine.stop())} aria-label="Stop" title="Stop">
        ■
      </button>
{!songMode && (
      <button className={`icon-btn rec-btn ${status.recording ? 'on' : ''}`} onClick={toggleRecord} aria-label={status.recording ? 'Stop recording' : 'Record'} title="Record a vocal over the beat at the playhead">
        ●
      </button>
      )}
      <button className={`icon-btn ${status.loop.on ? 'on' : ''}`} onClick={toggleLoop} aria-label="Loop" title="Loop the selected region (L) — drag on the ruler to select">
        ⟳
      </button>
      <div className="clock">
        <span ref={timeRef}>0:00.0</span>
        <small>/ {fmtTime(status.duration)}</small>
      </div>
    </div>
  );

  const projectButtons = (
    <div className="proj" role="group" aria-label="Project">
      <button className="icon-btn" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">
        ↶
      </button>
      <button className="icon-btn" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">
        ↷
      </button>
      <span className="sep" />
      <button className="btn ghost sm" onClick={newProject} title="New project">
        New
      </button>
      <button className="btn ghost sm" onClick={() => projectInput.current?.click()} title="Open a .tonecraft project">
        Open
      </button>
      <button className="btn ghost sm" onClick={saveProject} disabled={!hasAudio} title="Save project with its audio (Ctrl+S)">
        Save
      </button>
      <input
        ref={projectInput}
        type="file"
        accept=".tonecraft"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) openProject(f);
          e.target.value = '';
        }}
      />
    </div>
  );

  return (
    <div className={`app ${mobile ? 'is-mobile' : 'is-desktop'}`}>
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            <i />
            <i />
            <i />
            <i />
          </span>
          <div>
            <strong>ToneCraft</strong>
            {!mobile && <small>Vocal mix & master studio</small>}
          </div>
        </div>
        {!mobile && projectButtons}
        {!mobile && transport}
        <div className="top-right">
          {!mobile && (
            <>
              {abSwitch}
              <label className="lm" title="Match the loudness of Before / Ref to After for a fair comparison">
                <Switch on={status.levelMatch} onChange={(v) => engine.setLevelMatch(v)} label="Level match" />
                Level match
              </label>
            </>
          )}
          {iosInstallable && !install && (
            <button className="btn ghost install" onClick={() => setShowIosInstall(true)} title="Add ToneCraft to your Home Screen as an app">
              ⤓ Install
            </button>
          )}
          {install && (
            <button className="btn ghost install" onClick={install} title="Install ToneCraft as a desktop app — works offline, opens in its own window">
              ⤓ {mobile ? 'Install' : 'Install app'}
            </button>
          )}
          <button className="btn finish-btn" onClick={() => setShowFinish(true)} disabled={!hasAudio || !!status.task} title="Enhance, master and deliver a 24-bit / 48 kHz WAV in one step">
            ✦ {mobile ? 'Finish' : 'Finish track'}
          </button>
          <button className="btn primary" onClick={() => setShowExport(true)} disabled={!hasAudio}>
            Export
          </button>
        </div>
        {status.task && (
          <div className="taskbar" role="status">
            <i style={{ width: `${Math.round(status.task.progress * 100)}%` }} />
            <span>{status.task.label}</span>
          </div>
        )}
      </header>

      <UpdateBanner />
      {status.error && (
        <div className="toast" role="alert">
          {status.error}
          <button onClick={() => engine.setError(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {mobile ? (
        <>
          <div className="mproj">{projectButtons}</div>
          <section className="arrange">
            <Timeline status={status} params={params} onOffset={(o) => setParams((p) => ({ ...p, offset: o }))} onToggleTrack={(t, w) => upd(t, { [w]: !params[t][w] })} compact songMode={songMode} />
          </section>
          <nav className="mtabs">
            {(songMode ? SONG_MOBILE_TABS : MOBILE_TABS).map((t) => (
              <button key={t.id} className={(songMode && mTab !== 'files' ? 'master' : mTab) === t.id ? 'on' : ''} onClick={() => setMTab(t.id)}>
                {t.label}
              </button>
            ))}
          </nav>
          <main className="mpanel">{renderTab(mTab)}</main>
          <footer className="mbar">
            {transport}
            {abSwitch}
            <div className="mbar-meter">
              <Meters horizontal />
            </div>
          </footer>
        </>
      ) : (
        <>
          <main className="workspace">
            <section className="arrange">
              <Timeline status={status} params={params} onOffset={(o) => setParams((p) => ({ ...p, offset: o }))} onToggleTrack={(t, w) => upd(t, { [w]: !params[t][w] })} compact={false} songMode={songMode} />
              {!hasAudio && !status.recording && (
                <div className="empty">
                  <h1>{songMode ? 'Master your finished song.' : 'Turn a phone recording into a finished song.'}</h1>
                  <p>{songMode ? 'Upload your complete mix on the right. ToneCraft measures its tone, dynamics and stereo image, masters it to streaming loudness and gives you a 24-bit / 48 kHz WAV, all on your device.' : 'Load your raw vocal and the instrumental on the right — or load a beat and record straight into ToneCraft. Noise reduction, EQ, compression, de-essing, pitch, effects and mastering all run privately on your device.'}</p>
                </div>
              )}
            </section>
            <aside className="sidebar">
              <FilesPanel {...pp} />
              {!songMode && <RecordPanel {...pp} />}
              {!songMode && <SyncPanel {...pp} />}
              {!songMode && <MixPanel {...pp} />}
            </aside>
          </main>
          <section className="rack">
            <nav className="rack-tabs">
              {(songMode ? SONG_RACK_TABS : RACK_TABS).map((t) => (
                <button key={t.id} className={(songMode ? 'master' : tab) === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
                  {t.label}
                </button>
              ))}
            </nav>
            <div className="rack-body">
              <div className="rack-modules">{renderTab(tab)}</div>
              <Meters />
            </div>
          </section>
        </>
      )}
      {showIosInstall && <IosInstall onClose={() => setShowIosInstall(false)} />}
      {showFinish && <FinishTrack songMode={songMode} status={status} run={finishTrack} onClose={() => setShowFinish(false)} />}
      {showExport && <ExportDialog params={params} status={status} onClose={() => setShowExport(false)} />}
    </div>
  );
}
