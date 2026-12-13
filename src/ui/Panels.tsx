import { useRef, useState } from 'react';
import type { EngineStatus, TrackInfo } from '../audio/engine';
import { NOTE_NAMES, PRESETS, type SessionParams } from '../audio/params';
import { Knob, Module, Select, fmtDb, fmtHz, fmtTime } from './controls';
import { EqDisplay } from './EqDisplay';
import { DoublerModule, GateModule, MasterEqModule, MultibandModule, PitchGraph, ReferencePanel, SaturationModule, type RecSettings } from './Studio';

export type Section = Exclude<keyof SessionParams, 'offset' | 'bpm'>;
export interface PanelProps {
  p: SessionParams;
  status: EngineStatus;
  upd: <K extends Section>(k: K, patch: Partial<SessionParams[K]>) => void;
  setP: (fn: (p: SessionParams) => SessionParams) => void;
  rec: RecSettings;
  setRec: (r: RecSettings) => void;
  /** Finished-song mode: one stereo mix in the instrumental slot, mastered as a whole. */
  songMode: boolean;
  setSongMode: (v: boolean) => void;
  actions: {
    load: (which: 'vocal' | 'beat', f: File) => void;
    remove: (which: 'vocal' | 'beat') => void;
    autoSync: () => void;
    smartAssist: () => void;
    autoBalance: () => void;
    detectKey: () => void;
    optimize: () => void;
    preview: (which: 'vocal' | 'beat') => void;
    record: () => void;
    loadReference: (f: File) => void;
  };
  notes: { sync?: string; smart?: string[]; balance?: string; key?: string; master?: string };
}

const busy = (s: EngineStatus) => !!s.task;
const lufs = (v?: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(1));

// ------------------------------------------------------------------ Files
function UploadCard({ which, info, onFile, onRemove, onPreview, color, song }: { which: 'vocal' | 'beat'; info: TrackInfo | null; onFile: (f: File) => void; onRemove: () => void; onPreview: () => void; color: string; song?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const title = song ? 'Your finished song' : which === 'vocal' ? 'Vocal recording' : 'Instrumental / beat';
  return (
    <div
      className={`upload ${over ? 'over' : ''} ${info ? 'has' : ''}`}
      style={{ ['--lane' as string]: color }}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const f = e.dataTransfer.files[0];
        if (f) onFile(f);
      }}
    >
      <input
        ref={input}
        type="file"
        accept="audio/*,video/mp4,.wav,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm,.caf,.aiff,.aif"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = '';
        }}
      />
      {info ? (
        <>
          <div className="upload-head">
            <span className="th-dot" />
            <div className="upload-name">
              <strong title={info.name}>{info.name}</strong>
              <small>
                {fmtTime(info.duration)} · {info.channels === 1 ? 'mono' : 'stereo'} · {(info.sourceRate / 1000).toFixed(1)} kHz · {(info.sizeBytes / 1048576).toFixed(1)} MB
              </small>
            </div>
          </div>
          <div className="upload-stats">
            <span>
              <em>{lufs(info.loudness?.integrated)}</em> LUFS
            </span>
            <span>
              <em>{lufs(info.loudness?.truePeak)}</em> dBTP
            </span>
            <span>
              <em>{lufs(info.loudness?.lra)}</em> LRA
            </span>
          </div>
          <div className="upload-actions">
            {!song && (
              <button className="btn ghost sm" onClick={onPreview}>
                ▶ Preview solo
              </button>
            )}
            <button className="btn ghost sm" onClick={() => input.current?.click()}>
              Replace
            </button>
            <button className="btn ghost sm danger" onClick={onRemove}>
              Remove
            </button>
          </div>
        </>
      ) : (
        <button className="upload-empty" onClick={() => input.current?.click()}>
          <span className="upload-icon">{song ? '🎧' : which === 'vocal' ? '🎙' : '🎹'}</span>
          <strong>{title}</strong>
          <small>Drop or tap to choose · WAV, MP3, M4A, AAC, FLAC, OGG</small>
        </button>
      )}
    </div>
  );
}

export function FilesPanel({ status, actions, songMode, setSongMode }: PanelProps) {
  return (
    <Module title="Session files" accent="#3ee6c4">
      <div className="seg mode-seg" role="group" aria-label="What are you uploading?">
        <button className={!songMode ? 'on' : ''} onClick={() => setSongMode(false)} disabled={!!status.task}>
          Vocal + beat
        </button>
        <button className={songMode ? 'on' : ''} onClick={() => setSongMode(true)} disabled={!!status.task}>
          Finished song
        </button>
      </div>
      {songMode ? (
        <div className="uploads">
          <UploadCard which="beat" song info={status.beat} color="#c6f432" onFile={(f) => actions.load('beat', f)} onRemove={() => actions.remove('beat')} onPreview={() => {}} />
          <p className="note muted">Upload a complete mix (vocals and music together). ToneCraft analyses it and masters it as a whole: EQ, compression, stereo width and loudness.</p>
        </div>
      ) : (
      <div className="uploads">
        <UploadCard which="vocal" info={status.vocal} color="#3ee6c4" onFile={(f) => actions.load('vocal', f)} onRemove={() => actions.remove('vocal')} onPreview={() => actions.preview('vocal')} />
        <UploadCard which="beat" info={status.beat} color="#9b7bff" onFile={(f) => actions.load('beat', f)} onRemove={() => actions.remove('beat')} onPreview={() => actions.preview('beat')} />
      </div>
      )}
    </Module>
  );
}

export function SyncPanel({ p, setP, status, actions, notes }: PanelProps) {
  const nudge = (ms: number) => setP((q) => ({ ...q, offset: Math.round((q.offset + ms / 1000) * 1000) / 1000 }));
  return (
    <Module title="Sync" accent="#9b7bff" right={<span className="hint">drag the vocal clip to align</span>}>
      <div className="sync">
        <div className="sync-readout">
          <small>Vocal offset</small>
          <strong>{(p.offset * 1000).toFixed(0)} ms</strong>
        </div>
        <div className="nudges">
          {[-100, -10, -1, 1, 10, 100].map((ms) => (
            <button key={ms} className="btn ghost xs" onClick={() => nudge(ms)}>
              {ms > 0 ? '+' : ''}
              {ms}
            </button>
          ))}
        </div>
        <div className="row">
          <button className="btn" disabled={!status.vocal || !status.beat || busy(status)} onClick={actions.autoSync}>
            Auto-sync
          </button>
          <button className="btn ghost" onClick={() => setP((q) => ({ ...q, offset: 0 }))}>
            Reset
          </button>
          <label className="bpm">
            BPM
            <input type="number" min={40} max={240} step={0.5} value={p.bpm} onChange={(e) => setP((q) => ({ ...q, bpm: Number(e.target.value) || 120 }))} />
          </label>
        </div>
        {notes.sync && <p className="note">{notes.sync}</p>}
      </div>
    </Module>
  );
}

export function MixPanel({ p, upd, status, actions, notes }: PanelProps) {
  return (
    <Module title="Mix balance" accent="#c6f432" right={<button className="btn xs" disabled={!status.vocal || !status.beat || busy(status)} onClick={actions.autoBalance}>Auto-balance</button>}>
      <div className="knob-row">
        <Knob label="Vocal" value={p.vocal.gain} min={-24} max={12} unit=" dB" defaultValue={0} bipolar onChange={(v) => upd('vocal', { gain: v })} format={(v) => `${fmtDb(v)} dB`} color="#3ee6c4" />
        <Knob label="Vocal pan" value={p.vocal.pan} min={-1} max={1} step={0.01} defaultValue={0} bipolar onChange={(v) => upd('vocal', { pan: v })} format={(v) => (Math.abs(v) < 0.01 ? 'C' : `${v < 0 ? 'L' : 'R'}${Math.round(Math.abs(v) * 100)}`)} color="#3ee6c4" />
        <Knob label="Beat" value={p.beat.gain} min={-24} max={12} unit=" dB" defaultValue={0} bipolar onChange={(v) => upd('beat', { gain: v })} format={(v) => `${fmtDb(v)} dB`} color="#9b7bff" />
        <Knob label="Beat pan" value={p.beat.pan} min={-1} max={1} step={0.01} defaultValue={0} bipolar onChange={(v) => upd('beat', { pan: v })} format={(v) => (Math.abs(v) < 0.01 ? 'C' : `${v < 0 ? 'L' : 'R'}${Math.round(Math.abs(v) * 100)}`)} color="#9b7bff" />
      </div>
      <p className="note muted">The instrumental is never re-encoded or filtered on its own path — only gain/pan and the shared master bus.</p>
      {notes.balance && <p className="note">{notes.balance}</p>}
    </Module>
  );
}

// ------------------------------------------------------------------ Processing
export function EnhancePanel({ p, upd, setP, status, actions, notes }: PanelProps) {
  return (
    <>
      <Module title="AI noise reduction" on={p.enhance.denoise} onToggle={(v) => upd('enhance', { denoise: v })} accent="#3ee6c4" right={<span className="tag">RNNoise · on-device</span>}>
        <div className="knob-row">
          <Knob label="Amount" value={p.enhance.denoiseAmount * 100} min={0} max={100} step={1} unit="%" defaultValue={85} onChange={(v) => upd('enhance', { denoiseAmount: v / 100 })} disabled={!p.enhance.denoise} />
        </div>
        <p className="note muted">A recurrent neural network trained on speech separates voice from room noise, hiss, hum and fans — frame by frame, 48 kHz.</p>
      </Module>
      <Module title="Breath control" accent="#8b90a0" right={<span className="tag">voice activity</span>}>
        <div className="knob-row">
          <Knob label="Reduce" value={p.enhance.breath} min={0} max={30} step={1} unit=" dB" format={(v) => (v < 0.5 ? 'Off' : `−${Math.round(v)} dB`)} defaultValue={0} onChange={(v) => upd('enhance', { breath: v })} />
        </div>
        <p className="note muted">Uses the neural network's voice-activity estimate to turn down breaths and mouth noise between words, with look-ahead so consonants stay intact.</p>
      </Module>
      <Module title="Clarity / harshness" accent="#ffcf4a" right={<span className="tag">dynamic EQ</span>}>
        <div className="knob-row">
          <Knob label="Tame" value={p.enhance.harshAmount * 100} min={0} max={100} step={1} unit="%" defaultValue={40} onChange={(v) => upd('enhance', { harshAmount: v / 100 })} />
          <Knob label="Focus" value={p.enhance.harshFreq} min={1500} max={6000} log step={10} format={fmtHz} defaultValue={3200} onChange={(v) => upd('enhance', { harshFreq: v })} />
        </div>
        <p className="note muted">Cuts the 2–5 kHz band only at moments it pokes out, so presence stays natural.</p>
      </Module>
      <Module title="Smart assist" accent="#c6f432" right={<span className="tag">analysis</span>}>
        <p className="note muted">Measures your vocal's spectrum, dynamics, sibilance and noise floor and sets EQ, compression, de-essing and noise reduction to match a polished reference balance.</p>
        <div className="row">
          <button className="btn primary" disabled={!status.vocal || busy(status)} onClick={actions.smartAssist}>
            ✦ Analyze & enhance
          </button>
          <Select
            label="Preset"
            value=""
            options={[{ value: '', label: 'Choose…' }, ...PRESETS.map((x) => ({ value: x.name, label: x.name }))]}
            onChange={(name) => {
              const pr = PRESETS.find((x) => x.name === name);
              if (pr) setP(pr.apply);
            }}
          />
        </div>
        {notes.smart && (
          <ul className="notes">
            {notes.smart.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </Module>
    </>
  );
}

export function EqPanel({ p, upd }: PanelProps) {
  const e = p.eq;
  return (
    <Module title="Vocal EQ" accent="#c6f432" className="wide" right={<span className="hint">drag the points</span>}>
      <EqDisplay eq={e} onChange={(patch) => upd('eq', patch)} />
      <div className="knob-row eq-knobs">
        <Knob label="Low cut" value={e.lowCut} min={20} max={300} log step={1} format={fmtHz} defaultValue={90} onChange={(v) => upd('eq', { lowCut: v })} color="#8b90a0" />
        <Knob label="Body" value={e.lowGain} min={-12} max={12} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('eq', { lowGain: v })} color="#ff9f5a" />
        <Knob label="Mud" value={e.mudGain} min={-12} max={12} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('eq', { mudGain: v })} color="#ffcf4a" />
        <Knob label="Mud freq" value={e.mudFreq} min={150} max={1200} log step={1} format={fmtHz} defaultValue={320} onChange={(v) => upd('eq', { mudFreq: v })} color="#ffcf4a" />
        <Knob label="Presence" value={e.presenceGain} min={-12} max={12} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('eq', { presenceGain: v })} color="#3ee6c4" />
        <Knob label="Pres. freq" value={e.presenceFreq} min={1000} max={8000} log step={10} format={fmtHz} defaultValue={3200} onChange={(v) => upd('eq', { presenceFreq: v })} color="#3ee6c4" />
        <Knob label="Air" value={e.airGain} min={-12} max={12} bipolar defaultValue={0} format={fmtDb} onChange={(v) => upd('eq', { airGain: v })} color="#9b7bff" />
        <Knob label="Air freq" value={e.airFreq} min={6000} max={18000} log step={100} format={fmtHz} defaultValue={11000} onChange={(v) => upd('eq', { airFreq: v })} color="#9b7bff" />
      </div>
    </Module>
  );
}

export function DynamicsPanel(props: PanelProps) {
  const { p, upd } = props;
  const c = p.comp;
  return (
    <>
      <GateModule {...props} />
      <Module title="Compressor" on={c.enabled} onToggle={(v) => upd('comp', { enabled: v })} accent="#3ee6c4">
        <div className="knob-row">
          <Knob label="Threshold" value={c.threshold} min={-50} max={0} unit=" dB" defaultValue={-22} onChange={(v) => upd('comp', { threshold: v })} disabled={!c.enabled} />
          <Knob label="Ratio" value={c.ratio} min={1} max={20} log step={0.1} format={(v) => `${v.toFixed(1)}:1`} defaultValue={3.5} onChange={(v) => upd('comp', { ratio: v })} disabled={!c.enabled} />
          <Knob label="Attack" value={c.attack} min={0.5} max={100} log step={0.5} unit=" ms" defaultValue={6} onChange={(v) => upd('comp', { attack: v })} disabled={!c.enabled} />
          <Knob label="Release" value={c.release} min={20} max={1000} log step={5} unit=" ms" format={(v) => `${Math.round(v)} ms`} defaultValue={120} onChange={(v) => upd('comp', { release: v })} disabled={!c.enabled} />
          <Knob label="Knee" value={c.knee} min={0} max={30} unit=" dB" defaultValue={8} onChange={(v) => upd('comp', { knee: v })} disabled={!c.enabled} />
          <Knob label="Make-up" value={c.makeup} min={0} max={24} unit=" dB" defaultValue={5} onChange={(v) => upd('comp', { makeup: v })} disabled={!c.enabled} />
        </div>
      </Module>
      <Module title="De-esser" on={p.deess.enabled} onToggle={(v) => upd('deess', { enabled: v })} accent="#ff9f5a" right={<span className="tag">split-band</span>}>
        <div className="knob-row">
          <Knob label="Amount" value={p.deess.amount * 100} min={0} max={100} step={1} unit="%" defaultValue={50} onChange={(v) => upd('deess', { amount: v / 100 })} disabled={!p.deess.enabled} />
          <Knob label="Frequency" value={p.deess.freq} min={3000} max={10000} log step={50} format={fmtHz} defaultValue={5500} onChange={(v) => upd('deess', { freq: v })} disabled={!p.deess.enabled} />
        </div>
        <p className="note muted">Detects "s", "sh" and "t" energy relative to the whole voice and turns down only the band above the frequency.</p>
      </Module>
    </>
  );
}

export function PitchPanel({ p, upd, status, actions, notes }: PanelProps) {
  const pc = p.pitch;
  return (
    <>
    <Module title="Pitch correction" on={pc.enabled} onToggle={(v) => upd('pitch', { enabled: v })} accent="#9b7bff" right={<span className="tag">YIN + PSOLA</span>}>
      <div className="row wrap">
        <Select label="Key" value={pc.key} options={NOTE_NAMES.map((n, i) => ({ value: i, label: n }))} onChange={(v) => upd('pitch', { key: v })} />
        <Select
          label="Scale"
          value={pc.scale}
          options={[
            { value: 'major', label: 'Major' },
            { value: 'minor', label: 'Minor' },
            { value: 'chromatic', label: 'Chromatic' },
          ]}
          onChange={(v) => upd('pitch', { scale: v })}
        />
        <button className="btn ghost sm" disabled={!status.vocal || busy(status)} onClick={actions.detectKey}>
          Detect key
        </button>
      </div>
      <div className="knob-row">
        <Knob label="Strength" value={pc.strength * 100} min={0} max={100} step={1} unit="%" defaultValue={70} onChange={(v) => upd('pitch', { strength: v / 100 })} disabled={!pc.enabled} />
        <Knob label="Retune" value={pc.speedMs} min={0} max={250} step={1} unit=" ms" format={(v) => (v < 5 ? 'Hard' : `${Math.round(v)} ms`)} defaultValue={60} onChange={(v) => upd('pitch', { speedMs: v })} disabled={!pc.enabled} />
      </div>
      {notes.key && <p className="note">{notes.key}</p>}
      <p className="note muted">Optional. Tracks your pitch every 8 ms and gently moves each note toward the scale; fast retune gives the "auto-tune" effect.</p>
    </Module>
    <Module title="Pitch graph" accent="#9b7bff" className="wide" right={<span className="hint">follows the playhead</span>}>
      <PitchGraph p={p} status={status} />
    </Module>
    </>
  );
}

export function FxPanel(props: PanelProps) {
  const { p, upd } = props;
  const r = p.reverb;
  const d = p.delay;
  return (
    <>
      <Module title="Reverb" accent="#3ee6c4" right={<span className="tag">convolution</span>}>
        <div className="knob-row">
          <Knob label="Mix" value={r.mix * 100} min={0} max={100} step={1} unit="%" defaultValue={18} onChange={(v) => upd('reverb', { mix: v / 100 })} />
          <Knob label="Decay" value={r.decay} min={0.3} max={6} step={0.1} unit=" s" defaultValue={1.6} onChange={(v) => upd('reverb', { decay: v })} />
          <Knob label="Pre-delay" value={r.predelay} min={0} max={150} step={1} unit=" ms" defaultValue={25} onChange={(v) => upd('reverb', { predelay: v })} />
          <Knob label="Damping" value={r.damping * 100} min={0} max={100} step={1} unit="%" defaultValue={55} onChange={(v) => upd('reverb', { damping: v / 100 })} />
        </div>
      </Module>
      <Module title="Delay" accent="#9b7bff" right={<span className="tag">tempo-synced</span>}>
        <div className="row wrap">
          <Select
            label="Time"
            value={d.division}
            options={[
              { value: '1/4', label: '1/4 note' },
              { value: '1/8d', label: '1/8 dotted' },
              { value: '1/8', label: '1/8 note' },
              { value: '1/16', label: '1/16 note' },
              { value: 'ms', label: 'Free (ms)' },
            ]}
            onChange={(v) => upd('delay', { division: v })}
          />
        </div>
        <div className="knob-row">
          <Knob label="Mix" value={d.mix * 100} min={0} max={100} step={1} unit="%" defaultValue={8} onChange={(v) => upd('delay', { mix: v / 100 })} />
          {d.division === 'ms' && <Knob label="Time" value={d.timeMs} min={20} max={2000} log step={1} unit=" ms" format={(v) => `${Math.round(v)} ms`} defaultValue={350} onChange={(v) => upd('delay', { timeMs: v })} />}
          <Knob label="Feedback" value={d.feedback * 100} min={0} max={90} step={1} unit="%" defaultValue={30} onChange={(v) => upd('delay', { feedback: v / 100 })} />
          <Knob label="Tone" value={d.tone} min={1000} max={16000} log step={50} format={fmtHz} defaultValue={4500} onChange={(v) => upd('delay', { tone: v })} />
        </div>
      </Module>
      <SaturationModule {...props} />
      <DoublerModule {...props} />
    </>
  );
}

const TARGETS = [
  { value: -14, label: 'Streaming · −14 LUFS (Spotify / YouTube)' },
  { value: -16, label: 'Apple Music · −16 LUFS' },
  { value: -11, label: 'Loud · −11 LUFS' },
  { value: -9, label: 'Club / Hip-hop · −9 LUFS' },
  { value: -23, label: 'Broadcast · −23 LUFS (EBU R128)' },
];

export function MasterPanel(props: PanelProps) {
  const { p, upd, status, actions, notes } = props;
  const m = p.master;
  const r = status.processedReport;
  return (
    <>
      <Module title="Mastering" on={m.enabled} onToggle={(v) => upd('master', { enabled: v })} accent="#c6f432" className="wide">
        <div className="row wrap">
          <Select label="Loudness target" value={m.targetLufs} options={TARGETS} onChange={(v) => upd('master', { targetLufs: v })} />
          <button className="btn primary" disabled={(!status.vocal && !status.beat) || busy(status) || !m.enabled} onClick={actions.optimize}>
            ⚡ Optimize loudness
          </button>
        </div>
        <div className="knob-row">
          <Knob label="Drive" value={m.drive} min={-12} max={24} bipolar defaultValue={0} format={(v) => `${fmtDb(v)} dB`} onChange={(v) => upd('master', { drive: v })} disabled={!m.enabled} color="#c6f432" />
          <Knob label="Ceiling" value={m.ceiling} min={-3} max={0} step={0.1} format={(v) => `${v.toFixed(1)} dBTP`} defaultValue={-1} onChange={(v) => upd('master', { ceiling: v })} disabled={!m.enabled} color="#ff5a6a" />
          <Knob label="Glue" value={m.glue * 100} min={0} max={100} step={1} unit="%" defaultValue={35} onChange={(v) => upd('master', { glue: v / 100 })} disabled={!m.enabled} />
          <Knob label="Width" value={m.width * 100} min={0} max={200} step={1} unit="%" defaultValue={110} onChange={(v) => upd('master', { width: v / 100 })} disabled={!m.enabled} color="#9b7bff" />
        </div>
        {notes.master && <p className="note">{notes.master}</p>}
      </Module>
      <Module title="Master analysis" accent="#c6f432" right={<span className="tag">{status.renderStale ? 'updating…' : 'ITU-R BS.1770'}</span>}>
        <div className="stats">
          <div>
            <small>Integrated</small>
            <strong>{lufs(r?.integrated)}</strong>
            <em>LUFS</em>
          </div>
          <div className={r && r.truePeak > m.ceiling + 0.05 ? 'warn' : ''}>
            <small>True peak</small>
            <strong>{lufs(r?.truePeak)}</strong>
            <em>dBTP</em>
          </div>
          <div>
            <small>Range</small>
            <strong>{lufs(r?.lra)}</strong>
            <em>LU</em>
          </div>
          <div>
            <small>Max short-term</small>
            <strong>{lufs(r?.maxShortTerm)}</strong>
            <em>LUFS</em>
          </div>
        </div>
        <p className="note muted">
          Original mix: {lufs(status.originalReport?.integrated)} LUFS / {lufs(status.originalReport?.truePeak)} dBTP. Measured on a full offline render of the exact export chain.
        </p>
      </Module>
      <MasterEqModule {...props} />
      <MultibandModule {...props} />
      <ReferencePanel {...props} />
    </>
  );
}
