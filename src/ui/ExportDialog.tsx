import { useEffect, useState } from 'react';
import { engine, type EngineStatus } from '../audio/engine';
import type { LoudnessReport } from '../audio/dsp/loudness';
import type { SessionParams } from '../audio/params';
import { Select } from './controls';

export function ExportDialog({ params, status, onClose }: { params: SessionParams; status: EngineStatus; onClose: () => void }) {
  const [format, setFormat] = useState<'wav' | 'mp3'>('wav');
  const [depth, setDepth] = useState<16 | 24 | 32>(24);
  const [kbps, setKbps] = useState(320);
  const [what, setWhat] = useState<'master' | 'vocal' | 'original'>('master');
  const [result, setResult] = useState<{ url: string; name: string; size: number; report: LoudnessReport } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result.url);
  }, [result]);

  const base = (status.vocal?.name ?? status.beat?.name ?? 'mix').replace(/\.[^.]+$/, '');
  const run = async () => {
    setError(null);
    setResult(null);
    try {
      engine.pause();
      const { blob, report } = await engine.exportMix(params, { format, depth, kbps, what });
      const suffix = what === 'master' ? 'master' : what === 'vocal' ? 'vocal-stem' : 'original-mix';
      setResult({ url: URL.createObjectURL(blob), name: `${base}-${suffix}.${format}`, size: blob.size, report });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Export">
        <header>
          <h2>Export</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <Select
            label="Render"
            value={what}
            options={[
              { value: 'master', label: 'Mastered mix (vocal + beat)' },
              { value: 'vocal', label: 'Processed vocal stem (no master)' },
              { value: 'original', label: 'Original mix (unprocessed)' },
            ]}
            onChange={setWhat}
          />
          <div className="seg">
            {(['wav', 'mp3'] as const).map((f) => (
              <button key={f} className={format === f ? 'on' : ''} onClick={() => setFormat(f)}>
                {f.toUpperCase()}
              </button>
            ))}
          </div>
          {format === 'wav' ? (
            <Select
              label="Bit depth"
              value={depth}
              options={[
                { value: 16, label: '16-bit (TPDF dither) · CD' },
                { value: 24, label: '24-bit · studio' },
                { value: 32, label: '32-bit float' },
              ]}
              onChange={setDepth}
            />
          ) : (
            <Select
              label="Bitrate"
              value={kbps}
              options={[
                { value: 320, label: '320 kbps' },
                { value: 256, label: '256 kbps' },
                { value: 192, label: '192 kbps' },
                { value: 128, label: '128 kbps' },
              ]}
              onChange={setKbps}
            />
          )}
          <p className="note muted">48 kHz stereo. Rendered offline through the same processing graph you hear — not a recording of the speakers.{format === 'mp3' ? ' MP3 encoding itself can add ~0.3–0.5 dB of inter-sample peaks; keep the ceiling at −1 dBTP or lower.' : ''}</p>
          {status.task && (
            <div className="progress">
              <span>{status.task.label}</span>
              <i>
                <b style={{ width: `${Math.round(status.task.progress * 100)}%` }} />
              </i>
            </div>
          )}
          {error && <p className="note error">{error}</p>}
          {result && (
            <div className="export-result">
              <div className="stats">
                <div>
                  <small>Integrated</small>
                  <strong>{result.report.integrated.toFixed(1)}</strong>
                  <em>LUFS</em>
                </div>
                <div>
                  <small>True peak</small>
                  <strong>{result.report.truePeak.toFixed(1)}</strong>
                  <em>dBTP</em>
                </div>
                <div>
                  <small>Range</small>
                  <strong>{result.report.lra.toFixed(1)}</strong>
                  <em>LU</em>
                </div>
              </div>
              <a className="btn primary block" href={result.url} download={result.name}>
                ⬇ Download {result.name} ({(result.size / 1048576).toFixed(1)} MB)
              </a>
            </div>
          )}
        </div>
        <footer>
          <button className="btn ghost" onClick={onClose}>
            Close
          </button>
          <button className="btn primary" disabled={!!status.task || (!status.vocal && !status.beat)} onClick={run}>
            {status.task ? 'Working…' : 'Render & export'}
          </button>
        </footer>
      </div>
    </div>
  );
}
