import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { engine, SAMPLE_RATE } from './audio/engine';
import { DEFAULT_PARAMS, NOTE_NAMES, type SessionParams } from './audio/params';
import { smartSettings } from './audio/smart';
import { dsp } from './audio/workerClient';
import { Switch, fmtTime, useMediaQuery, useRaf } from './ui/controls';
import { ExportDialog } from './ui/ExportDialog';
import { useInstallPrompt } from './ui/install';
import { Meters } from './ui/Meters';
import {
  DynamicsPanel,
  EnhancePanel,
  EqPanel,
  FilesPanel,
  MasterPanel,
  MixPanel,
  PitchPanel,
  SpacePanel,
  SyncPanel,
  type PanelProps,
  type Section,
} from './ui/Panels';
import { Timeline } from './ui/Timeline';

const STORE_KEY = 'tonecraft.params.v1';

function loadParams(): SessionParams {
  try {
    const raw = localStorage.getItem(STORE_KEY);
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
    out.master = { ...(out.master as object), drive: 0 };
    return out as unknown as SessionParams;
  } catch {
    return DEFAULT_PARAMS;
  }
}

type Tab = 'files' | 'mix' | 'enhance' | 'eq' | 'dynamics' | 'pitch' | 'space' | 'master';
const RACK_TABS: { id: Tab; label: string }[] = [
  { id: 'enhance', label: 'Enhance' },
  { id: 'eq', label: 'EQ' },
  { id: 'dynamics', label: 'Dynamics' },
  { id: 'pitch', label: 'Pitch' },
  { id: 'space', label: 'Space' },
  { id: 'master', label: 'Master' },
];
const MOBILE_TABS: { id: Tab; label: string }[] = [{ id: 'files', label: 'Files' }, { id: 'mix', label: 'Mix' }, ...RACK_TABS];

export default function App() {
  const status = useSyncExternalStore(engine.subscribe, engine.getStatus);
  const [params, setParams] = useState<SessionParams>(loadParams);
  const [tab, setTab] = useState<Tab>('enhance');
  const [mTab, setMTab] = useState<Tab>('files');
  const [showExport, setShowExport] = useState(false);
  const [notes, setNotes] = useState<PanelProps['notes']>({});
  const mobile = useMediaQuery('(max-width: 900px)');
  const timeRef = useRef<HTMLSpanElement>(null);
  const install = useInstallPrompt();

  useEffect(() => {
    engine.setParams(params);
    const t = setTimeout(() => localStorage.setItem(STORE_KEY, JSON.stringify(params)), 300);
    return () => clearTimeout(t);
  }, [params]);

  useRaf(() => {
    if (!timeRef.current) return;
    const pos = engine.position();
    timeRef.current.textContent = fmtTime(pos);
    if (status.playing && pos >= status.duration) engine.stop();
  });

  const upd = useCallback(<K extends Section>(k: K, patch: Partial<SessionParams[K]>) => {
    setParams((p) => ({ ...p, [k]: { ...p[k], ...patch } }));
  }, []);
  const setP = useCallback((fn: (p: SessionParams) => SessionParams) => setParams(fn), []);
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

  const actions: PanelProps['actions'] = {
    load: async (which, f) => {
      if (which === 'vocal') await engine.loadVocal(f);
      else {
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
        const p = paramsRef.current;
        const dry = { ...p, master: { ...p.master, enabled: false } };
        const [v, b] = await Promise.all([engine.render(dry, 'processed', { stem: 'vocal' }), engine.render(dry, 'processed', { stem: 'beat' })]);
        const [lv, lb] = await Promise.all([engine.measure(v), engine.measure(b)]);
        if (!Number.isFinite(lv.integrated) || !Number.isFinite(lb.integrated)) return;
        // A lead vocal typically sits ~1 LU above the instrumental's integrated loudness.
        const delta = lb.integrated + 1 - lv.integrated;
        const gain = Math.max(-24, Math.min(12, Math.round((p.vocal.gain + delta) * 10) / 10));
        upd('vocal', { gain });
        setNotes((o) => ({
          ...o,
          balance: `Vocal ${lv.integrated.toFixed(1)} LUFS vs. beat ${lb.integrated.toFixed(1)} LUFS → vocal fader set to ${gain > 0 ? '+' : ''}${gain} dB.`,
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
  };

  const togglePlay = () => (status.playing ? engine.pause() : engine.play());

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (engine.status.playing) engine.pause();
        else engine.play();
      } else if (e.key === 'b' || e.key === 'B') {
        engine.setAB(engine.status.ab === 'processed' ? 'original' : 'processed');
      } else if (e.key === 'Home' || e.key === 'Enter') {
        engine.seek(0);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const pp: PanelProps = { p: params, status, upd, setP, actions, notes };
  const hasAudio = !!(status.vocal || status.beat);

  const renderTab = (t: Tab) => {
    switch (t) {
      case 'files':
        return (
          <>
            <FilesPanel {...pp} />
            <SyncPanel {...pp} />
          </>
        );
      case 'mix':
        return <MixPanel {...pp} />;
      case 'enhance':
        return <EnhancePanel {...pp} />;
      case 'eq':
        return <EqPanel {...pp} />;
      case 'dynamics':
        return <DynamicsPanel {...pp} />;
      case 'pitch':
        return <PitchPanel {...pp} />;
      case 'space':
        return <SpacePanel {...pp} />;
      case 'master':
        return <MasterPanel {...pp} />;
    }
  };

  const abSwitch = (
    <div className="ab" role="group" aria-label="Before / after">
      <button className={status.ab === 'original' ? 'on' : ''} onClick={() => engine.setAB('original')} title="Hear the unprocessed recording (B)">
        Before
      </button>
      <button className={status.ab === 'processed' ? 'on' : ''} onClick={() => engine.setAB('processed')} title="Hear the processed mix (B)">
        After
      </button>
    </div>
  );

  const transport = (
    <div className="transport">
      <button className="icon-btn" onClick={() => engine.seek(0)} aria-label="Back to start" title="Back to start">
        ⏮
      </button>
      <button className="play" onClick={togglePlay} disabled={!hasAudio} aria-label={status.playing ? 'Pause' : 'Play'}>
        {status.playing ? '❚❚' : '▶'}
      </button>
      <button className="icon-btn" onClick={() => engine.stop()} aria-label="Stop" title="Stop">
        ■
      </button>
      <div className="clock">
        <span ref={timeRef}>0:00.0</span>
        <small>/ {fmtTime(status.duration)}</small>
      </div>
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
        {!mobile && transport}
        <div className="top-right">
          {!mobile && (
            <>
              {abSwitch}
              <label className="lm" title="Match the loudness of Before to After for a fair comparison">
                <Switch on={status.levelMatch} onChange={(v) => engine.setLevelMatch(v)} label="Level match" />
                Level match
              </label>
            </>
          )}
          {install && (
            <button className="btn ghost install" onClick={install} title="Install ToneCraft as a desktop app — works offline, opens in its own window">
              ⤓ {mobile ? 'Install' : 'Install app'}
            </button>
          )}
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
          <section className="arrange">
            <Timeline status={status} params={params} onOffset={(o) => setParams((p) => ({ ...p, offset: o }))} onToggleTrack={(t, w) => upd(t, { [w]: !params[t][w] })} compact />
          </section>
          <nav className="mtabs">
            {MOBILE_TABS.map((t) => (
              <button key={t.id} className={mTab === t.id ? 'on' : ''} onClick={() => setMTab(t.id)}>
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
              <Timeline status={status} params={params} onOffset={(o) => setParams((p) => ({ ...p, offset: o }))} onToggleTrack={(t, w) => upd(t, { [w]: !params[t][w] })} compact={false} />
              {!hasAudio && (
                <div className="empty">
                  <h1>Turn a phone recording into a finished song.</h1>
                  <p>Load your raw vocal and the instrumental on the right. Noise reduction, EQ, compression, de-essing, pitch, space and mastering all run privately in your browser.</p>
                </div>
              )}
            </section>
            <aside className="sidebar">
              <FilesPanel {...pp} />
              <SyncPanel {...pp} />
              <MixPanel {...pp} />
            </aside>
          </main>
          <section className="rack">
            <nav className="rack-tabs">
              {RACK_TABS.map((t) => (
                <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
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
      {showExport && <ExportDialog params={params} status={status} onClose={() => setShowExport(false)} />}
    </div>
  );
}
