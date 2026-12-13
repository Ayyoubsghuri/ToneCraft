// One-tap "Finish track": either deliver the originals untouched, or enhance → balance →
// master → deliver a 24-bit / 48 kHz WAV. Every step is the real processing chain, run locally.

import { useEffect, useState } from 'react';
import { engine, type EngineStatus } from '../audio/engine';
import type { LoudnessReport } from '../audio/dsp/loudness';

export type FinishStep = 'enhance' | 'tune' | 'balance' | 'analyze' | 'eq' | 'dynamics' | 'master' | 'deliver';
export interface FinishOptions {
  mode: 'original' | 'enhance';
  tune: boolean;
}
export type FinishRunner = (opts: FinishOptions, onStep: (s: FinishStep) => void) => Promise<{ blob: Blob; report: LoudnessReport; notes?: string[] }>;

const STEPS: { id: FinishStep; title: string; detail: string }[] = [
  { id: 'enhance', title: 'Clean & enhance the vocal', detail: 'AI noise reduction, EQ, compression and de-essing tuned to your recording' },
  { id: 'tune', title: 'Tune the vocal', detail: 'Detects the key and gently corrects pitch' },
  { id: 'balance', title: 'Balance vocal with the beat', detail: 'Sets the vocal level from measured loudness' },
  { id: 'master', title: 'Master for streaming', detail: '−14 LUFS loudness, −1 dBTP true-peak ceiling' },
  { id: 'deliver', title: 'Deliver a high-res WAV', detail: '24-bit · 48 kHz — the format distributors ask for' },
];

/** Steps for a finished song (full mix): mastering only — vocal tools don't apply to a mix. */
const SONG_STEPS: { id: FinishStep; title: string; detail: string }[] = [
  { id: 'analyze', title: 'Analyze your song', detail: 'Tonal balance, loudness range and stereo image' },
  { id: 'eq', title: 'Balance the tone', detail: 'Master EQ toward a commercial-master target (or your reference track)' },
  { id: 'dynamics', title: 'Control dynamics', detail: 'Multiband and glue compression sized to the song' },
  { id: 'master', title: 'Master for streaming', detail: 'Stereo width, −14 LUFS loudness, −1 dBTP true-peak ceiling' },
  { id: 'deliver', title: 'Deliver a high-res WAV', detail: '24-bit · 48 kHz — the format distributors ask for' },
];

export function FinishTrack({ status, run, onClose, songMode = false }: { status: EngineStatus; run: FinishRunner; onClose: () => void; songMode?: boolean }) {
  const [mode, setMode] = useState<'original' | 'enhance'>('enhance');
  const [tune, setTune] = useState(false);
  const [step, setStep] = useState<FinishStep | null>(null);
  const [done, setDone] = useState<FinishStep[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ url: string; name: string; size: number; report: LoudnessReport; notes?: string[] } | null>(null);

  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result.url);
  }, [result]);

  const base = (status.vocal?.name ?? status.beat?.name ?? 'track').replace(/\.[^.]+$/, '');
  const steps = songMode ? SONG_STEPS : STEPS.filter((s) => s.id !== 'tune' || tune);
  const go = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    setDone([]);
    try {
      engine.pause();
      const r = await run({ mode, tune }, (s) => {
        setStep((prev) => {
          if (prev) setDone((d) => [...d, prev]);
          return s;
        });
      });
      setDone(steps.map((s) => s.id));
      setStep(null);
      const name = `${base}-${mode === 'enhance' ? 'enhanced-master' : 'original'}-24bit-48k.wav`;
      setResult({ url: URL.createObjectURL(r.blob), name, size: r.blob.size, report: r.report, notes: r.notes });
    } catch (e) {
      setError((e as Error).message);
      setStep(null);
    } finally {
      setBusy(false);
    }
  };

  const fmt = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '—');

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal finish" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Finish track">
        <header>
          <h2>Finish your track</h2>
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <label className={`choice ${mode === 'original' ? 'on' : ''}`}>
            <input type="radio" name="finish" checked={mode === 'original'} onChange={() => setMode('original')} disabled={busy} />
            <span className="dot" />
            <div>
              <strong>Use my originals</strong>
              <small>{songMode ? 'Your song exactly as uploaded, no processing.' : 'Vocal and beat exactly as recorded, no processing.'}</small>
            </div>
          </label>

          <label className={`choice ${mode === 'enhance' ? 'on' : ''}`}>
            <input type="radio" name="finish" checked={mode === 'enhance'} onChange={() => setMode('enhance')} disabled={busy} />
            <span className="dot" />
            <div className="grow">
              <strong>Enhance this track</strong>
              <small>Mixed and mastered on your device — your audio is never uploaded.</small>
              {mode === 'enhance' && (
                <ul className="steps">
                  {steps.map((s) => {
                    const state = done.includes(s.id) ? 'done' : step === s.id ? 'active' : busy ? 'pending' : '';
                    return (
                      <li key={s.id} className={state}>
                        <i>{state === 'active' ? '' : state === 'pending' ? '○' : '✓'}</i>
                        <div>
                          <b>
                            {s.title}
                            {s.id === 'deliver' && <em className="badge">HI-RES</em>}
                          </b>
                          <span>{s.detail}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </label>
          {mode === 'enhance' && !songMode && (
            <label className="opt">
              <input type="checkbox" checked={tune} onChange={(e) => setTune(e.target.checked)} disabled={busy} /> Also tune the vocal (pitch correction)
            </label>
          )}

          {error && <p className="note err">{error}</p>}
          {result && (
            <div className="export-result">
              <div className="stats">
                <div>
                  <small>Loudness</small>
                  <strong>{fmt(result.report.integrated)}</strong>
                  <em>LUFS</em>
                </div>
                <div>
                  <small>True peak</small>
                  <strong>{fmt(result.report.truePeak)}</strong>
                  <em>dBTP</em>
                </div>
                <div>
                  <small>Format</small>
                  <strong>24/48</strong>
                  <em>WAV</em>
                </div>
              </div>
              <div className="row">
                {mode === 'enhance' && (
                  <div className="ab" role="group" aria-label="Compare">
                    <button className={status.ab === 'original' ? 'on' : ''} onClick={() => (engine.setAB('original'), engine.play(0))}>
                      Before
                    </button>
                    <button className={status.ab === 'processed' ? 'on' : ''} onClick={() => (engine.setAB('processed'), engine.play(0))}>
                      After
                    </button>
                  </div>
                )}
                <button className="btn ghost sm" onClick={() => (status.playing ? engine.pause() : engine.play(0))}>
                  {status.playing ? '❚❚ Pause' : '▶ Listen'}
                </button>
              </div>
              {result.notes && result.notes.length > 0 && (
                <ul className="notes">
                  {result.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              <a className="btn primary block" href={result.url} download={result.name}>
                ⬇ Download {result.name} ({(result.size / 1048576).toFixed(1)} MB)
              </a>
              <p className="note muted">Upload this file to your distributor. Hi-res badges (such as Tidal MAX) depend on the distributor delivering it as 24-bit.</p>
            </div>
          )}
        </div>
        <footer>
          {result ? (
            <button className="btn ghost" onClick={onClose}>
              Fine-tune in the studio
            </button>
          ) : (
            <button className="btn primary block big" onClick={go} disabled={busy || (!status.vocal && !status.beat)}>
              {busy ? 'Working…' : mode === 'enhance' ? '✦ Enhance my sound — free' : 'Export my originals'}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
