// AudioEngine: file decoding, recording, the real-time preview graph, transport (with loop),
// non-destructive clip editing, metering, offline rendering (analysis / export), reference
// tracks, project files and orchestration of the DSP worker.

import type { LoudnessReport } from './dsp/loudness';
import { buildGraph, LIMITER_LATENCY, WORKLET_URL, type ABMode, type Graph, type GraphOptions } from './graph';
import { createImpulse } from './impulse';
import { DEFAULT_PARAMS, type EditParams, type SessionParams } from './params';
import { dsp, type PitchData } from './workerClient';

export const SAMPLE_RATE = 48000;

export interface TrackInfo {
  name: string;
  duration: number;
  channels: number;
  sourceRate: number;
  sizeBytes: number;
  loudness?: LoudnessReport;
}

export interface Peaks {
  bucket: number; // samples per bucket
  min: Float32Array;
  max: Float32Array;
  version: number;
}

export interface LoopRegion {
  start: number;
  end: number;
  on: boolean;
}

export interface EngineStatus {
  playing: boolean;
  recording: boolean;
  armed: boolean;
  ab: ABMode;
  levelMatch: boolean;
  duration: number;
  vocal: TrackInfo | null;
  beat: TrackInfo | null;
  reference: TrackInfo | null;
  task: { label: string; progress: number } | null;
  vocalReady: boolean; // processed vocal (denoise/pitch) available
  processedReport: LoudnessReport | null;
  originalReport: LoudnessReport | null;
  tonal: { master?: number[]; reference?: number[] };
  renderStale: boolean;
  error: string | null;
  peaksVersion: number;
  pitchVersion: number;
  loop: LoopRegion;
}

type Listener = () => void;

const computePeaks = (data: Float32Array, bucket = 256, version = 0): Peaks => {
  const n = Math.ceil(data.length / bucket);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let lo = 0;
    let hi = 0;
    const end = Math.min(data.length, (b + 1) * bucket);
    for (let i = b * bucket; i < end; i++) {
      const v = data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { bucket, min, max, version };
};

const mixToMono = (buf: AudioBuffer): Float32Array => {
  if (buf.numberOfChannels === 1) return buf.getChannelData(0).slice();
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) out[i] += d[i];
  }
  const k = 1 / buf.numberOfChannels;
  for (let i = 0; i < out.length; i++) out[i] *= k;
  return out;
};

/** Gain envelope for the non-destructive clip edits (trim, fades, cuts), or null when there are none. */
export function editEnvelope(len: number, fs: number, e: EditParams): Float32Array | null {
  if (!e.trimStart && !e.trimEnd && !e.fadeIn && !e.fadeOut && !e.cuts.length) return null;
  const env = new Float32Array(len).fill(1);
  const s0 = Math.max(0, Math.round(e.trimStart * fs));
  const s1 = Math.max(s0, len - Math.round(e.trimEnd * fs));
  env.fill(0, 0, Math.min(len, s0));
  env.fill(0, Math.min(len, s1));
  const fi = Math.round(e.fadeIn * fs);
  for (let i = 0; i < fi && s0 + i < s1; i++) env[s0 + i] *= Math.sin(((i / fi) * Math.PI) / 2) ** 2;
  const fo = Math.round(e.fadeOut * fs);
  for (let i = 0; i < fo && s1 - 1 - i >= s0; i++) env[s1 - 1 - i] *= Math.sin(((i / fo) * Math.PI) / 2) ** 2;
  const xf = Math.round(0.008 * fs); // 8 ms crossfades at cut edges, click-free
  for (const c of e.cuts) {
    const a = Math.max(0, Math.round(c.start * fs));
    const b = Math.min(len, Math.round(c.end * fs));
    for (let i = a; i < b; i++) {
      const edge = Math.min(i - a, b - 1 - i);
      env[i] *= edge < xf ? 1 - Math.sin(((edge / xf) * Math.PI) / 2) ** 2 : 0;
    }
  }
  return env;
}

const PROJECT_MAGIC = 'TCPRJ001';

export class AudioEngine {
  ctx: AudioContext;
  private ready: Promise<void>;
  private graph!: Graph;
  private listeners = new Set<Listener>();
  params: SessionParams = DEFAULT_PARAMS;
  status: EngineStatus = {
    playing: false,
    recording: false,
    armed: false,
    ab: 'processed',
    levelMatch: true,
    duration: 0,
    vocal: null,
    beat: null,
    reference: null,
    task: null,
    vocalReady: false,
    processedReport: null,
    originalReport: null,
    tonal: {},
    renderStale: true,
    error: null,
    peaksVersion: 0,
    pitchVersion: 0,
    loop: { start: 0, end: 0, on: false },
  };

  // audio data
  rawVocal: AudioBuffer | null = null; // original file (decoded @ 48 kHz)
  rawVocalMono: Float32Array | null = null;
  procVocal: AudioBuffer | null = null; // after RNNoise / breath control / pitch correction
  private editedRaw: AudioBuffer | null = null; // rawVocalMono × edit envelope
  private editedProc: AudioBuffer | null = null; // procVocal × edit envelope
  beat: AudioBuffer | null = null;
  reference: AudioBuffer | null = null;
  vocalFile: File | null = null;
  beatFile: File | null = null;
  referenceFile: File | null = null;
  pitchData: PitchData | null = null;

  // display data
  peaks: { rawVocal?: Peaks; procVocal?: Peaks; beat?: Peaks; master?: Peaks } = {};

  // metering
  analyserL!: AnalyserNode;
  analyserR!: AnalyserNode;
  kAnalyserL!: AnalyserNode;
  kAnalyserR!: AnalyserNode;
  spectrum!: AnalyserNode;
  gr = { harsh: 0, deess: 0, limiter: 0, gate: 0 };
  inputPeak = 0;

  // transport
  private sources: AudioBufferSourceNode[] = [];
  private startCtxTime = 0;
  private startPos = 0;
  private pausedPos = 0;
  private loopTimer = 0;

  // recording
  private input: {
    stream: MediaStream;
    src: MediaStreamAudioSourceNode;
    rec: AudioWorkletNode;
    sink: GainNode;
    monitor: GainNode;
  } | null = null;
  private take: { from: number; t0: number; chunks: { frame: number; data: Float32Array }[]; done?: () => void } | null = null;

  private prepareTimer = 0;
  private prepareSeq = 0;
  private irTimer = 0;
  private renderTimer = 0;
  private renderSeq = 0;
  private editTimer = 0;
  private lastIrKey = '';
  private lastPrepKey = '';
  private lastEditKey = '';

  constructor() {
    this.ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    // iOS/iPadOS: play through the speaker even when the ring/silent switch is on silent.
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession) {
      try {
        nav.audioSession.type = 'playback';
      } catch {
        /* unsupported */
      }
    }
    // Browsers only let audio start from a user gesture: resume on the very first tap/click/key.
    const unlock = () => {
      if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', unlock, { capture: true });
    window.addEventListener('keydown', unlock, { capture: true });
    this.ready = this.init();
    this.ready.catch((e) => {
      console.error('audio engine failed to start', e);
      this.patch({ error: `The audio engine could not start (${(e as Error).message}). Please reload the page.` });
    });
  }

  private async init() {
    await this.ctx.audioWorklet.addModule(WORKLET_URL);
    this.graph = buildGraph(this.ctx, this.params, this.graphOpts());
    const ctx = this.ctx;
    const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
    this.analyserL = new AnalyserNode(ctx, { fftSize: 2048 });
    this.analyserR = new AnalyserNode(ctx, { fftSize: 2048 });
    this.graph.output.connect(ctx.destination);
    this.graph.output.connect(split);
    split.connect(this.analyserL, 0);
    split.connect(this.analyserR, 1);
    // K-weighting (BS.1770) approximated with native biquads for the live momentary meter
    const mk = (ch: number) => {
      const shelf = new BiquadFilterNode(ctx, { type: 'highshelf', frequency: 1681, gain: 4 });
      const hp = new BiquadFilterNode(ctx, { type: 'highpass', frequency: 38, Q: -6.02 }); // Q 0.5 in dB
      const a = new AnalyserNode(ctx, { fftSize: 32768 });
      split.connect(shelf, ch).connect(hp).connect(a);
      return a;
    };
    this.kAnalyserL = mk(0);
    this.kAnalyserR = mk(1);
    this.spectrum = new AnalyserNode(ctx, { fftSize: 8192, smoothingTimeConstant: 0.82 });
    this.graph.vocalPost.connect(this.spectrum);
    this.graph.harsh.port.onmessage = (e) => (this.gr.harsh = e.data.gr);
    this.graph.deess.port.onmessage = (e) => (this.gr.deess = e.data.gr);
    this.graph.limiter.port.onmessage = (e) => (this.gr.limiter = e.data.gr);
    this.graph.gate.port.onmessage = (e) => (this.gr.gate = e.data.gr);
  }

  // ---------------------------------------------------------------- state plumbing
  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getStatus = () => this.status;
  private patch(s: Partial<EngineStatus>) {
    this.status = { ...this.status, ...s };
    this.listeners.forEach((l) => l());
  }

  private graphOpts(): GraphOptions {
    return { realtime: true, ab: this.status.ab, originalTrimDb: this.originalTrim(), referenceTrimDb: this.referenceTrim() };
  }

  /** Gain applied to the "Original" path so the A/B comparison is loudness-matched. */
  originalTrim(): number {
    const { processedReport: p, originalReport: o, levelMatch } = this.status;
    if (!levelMatch || !p || !o || !Number.isFinite(p.integrated) || !Number.isFinite(o.integrated)) return 0;
    return Math.max(-24, Math.min(24, p.integrated - o.integrated));
  }

  /** Gain applied to the reference track so it plays at the same loudness as your master. */
  referenceTrim(): number {
    const p = this.status.processedReport;
    const r = this.status.reference?.loudness;
    if (!this.status.levelMatch || !p || !r || !Number.isFinite(p.integrated) || !Number.isFinite(r.integrated)) return 0;
    return Math.max(-24, Math.min(24, p.integrated - r.integrated));
  }

  async resume() {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  // ---------------------------------------------------------------- layout
  get vocalStart() {
    return Math.max(0, this.params.offset);
  }
  get beatStart() {
    return Math.max(0, -this.params.offset);
  }
  private computeDuration() {
    const v = this.rawVocal ? this.vocalStart + this.rawVocal.duration - Math.max(0, this.params.edit.trimEnd) : 0;
    const b = this.beat ? this.beatStart + this.beat.duration : 0;
    return Math.max(v, b);
  }

  // ---------------------------------------------------------------- loading
  async decode(file: File): Promise<AudioBuffer> {
    const data = await file.arrayBuffer();
    try {
      return await this.ctx.decodeAudioData(data);
    } catch {
      throw new Error(
        `Your browser could not decode "${file.name}". Try WAV, MP3 or M4A/AAC (FLAC/OGG are supported in Chrome, Edge and Firefox).`,
      );
    }
  }

  async loadVocal(file: File) {
    await this.ready;
    this.patch({ task: { label: 'Decoding vocal…', progress: 0 }, error: null });
    try {
      const buf = await this.decode(file);
      this.setVocalBuffer(buf, file, await this.sourceRate(file, buf));
      this.patch({ task: null });
    } catch (e) {
      this.patch({ task: null, error: (e as Error).message });
    }
  }

  private setVocalBuffer(buf: AudioBuffer, file: File, sourceRate: number) {
    this.stop();
    this.vocalFile = file;
    this.rawVocal = buf;
    this.rawVocalMono = mixToMono(buf);
    this.procVocal = null;
    this.pitchData = null;
    this.lastPrepKey = '';
    this.lastEditKey = '';
    this.peaks.procVocal = undefined;
    this.rebuildEdited();
    const info: TrackInfo = { name: file.name, duration: buf.duration, channels: buf.numberOfChannels, sourceRate, sizeBytes: file.size };
    this.patch({ vocal: info, vocalReady: false, duration: this.computeDuration(), peaksVersion: Date.now(), pitchVersion: Date.now() });
    dsp.loudness([this.rawVocalMono], SAMPLE_RATE).then((l) => this.status.vocal === info && this.patch({ vocal: { ...info, loudness: l } }));
    this.schedulePrepare(0);
  }

  async loadBeat(file: File): Promise<{ bpm: number } | null> {
    await this.ready;
    this.patch({ task: { label: 'Decoding instrumental…', progress: 0 }, error: null });
    try {
      const buf = await this.decode(file);
      const sourceRate = await this.sourceRate(file, buf);
      this.stop();
      this.beatFile = file;
      this.beat = buf;
      const mono = mixToMono(buf);
      this.peaks.beat = computePeaks(mono, 256, Date.now());
      const info: TrackInfo = { name: file.name, duration: buf.duration, channels: buf.numberOfChannels, sourceRate, sizeBytes: file.size };
      this.patch({ beat: info, duration: this.computeDuration(), peaksVersion: Date.now(), task: { label: 'Detecting tempo…', progress: 0.5 } });
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      dsp.loudness(chans, SAMPLE_RATE).then((l) => this.status.beat === info && this.patch({ beat: { ...info, loudness: l } }));
      const { bpm } = await dsp.bpm(mono, SAMPLE_RATE);
      this.patch({ task: null });
      this.markStale();
      return { bpm };
    } catch (e) {
      this.patch({ task: null, error: (e as Error).message });
      return null;
    }
  }

  /** A finished commercial song to compare your master against (loudness-matched). */
  async loadReference(file: File) {
    await this.ready;
    this.patch({ task: { label: 'Analyzing reference track…', progress: 0.3 }, error: null });
    try {
      const buf = await this.decode(file);
      if (this.status.playing) this.pause();
      this.reference = buf;
      this.referenceFile = file;
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      const [loudness, tonal] = await Promise.all([dsp.loudness(chans, SAMPLE_RATE), dsp.tonalBalance(chans, SAMPLE_RATE)]);
      const info: TrackInfo = { name: file.name, duration: buf.duration, channels: buf.numberOfChannels, sourceRate: await this.sourceRate(file, buf), sizeBytes: file.size, loudness };
      this.patch({ reference: info, tonal: { ...this.status.tonal, reference: tonal }, task: null });
      this.graph.update(this.params, this.graphOpts());
    } catch (e) {
      this.patch({ task: null, error: (e as Error).message });
    }
  }

  removeReference() {
    if (this.status.ab === 'reference') this.setAB('processed');
    this.reference = null;
    this.referenceFile = null;
    this.patch({ reference: null, tonal: { master: this.status.tonal.master } });
    if (this.status.playing) this.play(this.position());
  }

  /** Best-effort original sample rate (WAV header), purely informational. */
  private async sourceRate(file: File, buf: AudioBuffer) {
    try {
      const head = new DataView(await file.slice(0, 64).arrayBuffer());
      if (head.getUint32(0) === 0x52494646 && head.getUint32(8) === 0x57415645) return head.getUint32(24, true);
    } catch {
      /* ignore */
    }
    return buf.sampleRate;
  }

  removeTrack(which: 'vocal' | 'beat') {
    this.stop();
    if (which === 'vocal') {
      this.rawVocal = this.rawVocalMono = this.procVocal = this.editedRaw = this.editedProc = null;
      this.vocalFile = null;
      this.pitchData = null;
      this.peaks.rawVocal = this.peaks.procVocal = undefined;
      this.patch({ vocal: null, vocalReady: false, pitchVersion: Date.now() });
    } else {
      this.beat = null;
      this.beatFile = null;
      this.peaks.beat = undefined;
      this.patch({ beat: null });
    }
    this.peaks.master = undefined;
    this.patch({ duration: this.computeDuration(), peaksVersion: Date.now(), processedReport: null, originalReport: null });
  }

  // ---------------------------------------------------------------- params
  setParams(p: SessionParams) {
    const prev = this.params;
    this.params = p;
    if (!this.graph) return;
    this.graph.update(p, this.graphOpts());
    const irKey = `${p.reverb.decay}|${p.reverb.damping}`;
    if (irKey !== this.lastIrKey) {
      clearTimeout(this.irTimer);
      this.irTimer = window.setTimeout(() => {
        this.lastIrKey = irKey;
        this.graph.setImpulse(createImpulse(this.ctx, p.reverb.decay, p.reverb.damping));
      }, 120);
    }
    if (this.prepKey(p) !== this.lastPrepKey) this.schedulePrepare(450);
    if (JSON.stringify(p.edit) !== this.lastEditKey) {
      clearTimeout(this.editTimer);
      this.editTimer = window.setTimeout(() => {
        this.rebuildEdited();
        this.patch({ duration: this.computeDuration(), peaksVersion: Date.now() });
        if (this.status.playing) this.play(this.position());
      }, 60);
    }
    if (prev.offset !== p.offset) {
      this.patch({ duration: this.computeDuration() });
      if (this.status.playing) this.play(this.position());
    }
    if (prev !== p) this.markStale();
  }

  setAB(ab: ABMode) {
    if (ab === 'reference' && !this.reference) return;
    this.patch({ ab });
    this.graph?.update(this.params, this.graphOpts());
  }

  setLevelMatch(on: boolean) {
    this.patch({ levelMatch: on });
    this.graph?.update(this.params, this.graphOpts());
  }

  // ---------------------------------------------------------------- clip edits
  private rebuildEdited() {
    this.lastEditKey = JSON.stringify(this.params.edit);
    if (!this.rawVocalMono) return;
    const env = editEnvelope(this.rawVocalMono.length, SAMPLE_RATE, this.params.edit);
    const apply = (src: Float32Array) => {
      const buf = this.ctx.createBuffer(1, src.length, SAMPLE_RATE);
      const d = buf.getChannelData(0);
      if (env) for (let i = 0; i < src.length; i++) d[i] = src[i] * (env[i] ?? 1);
      else d.set(src);
      return buf;
    };
    this.editedRaw = apply(this.rawVocalMono);
    this.peaks.rawVocal = computePeaks(this.editedRaw.getChannelData(0), 256, Date.now());
    if (this.procVocal) {
      this.editedProc = apply(this.procVocal.getChannelData(0));
      this.peaks.procVocal = computePeaks(this.editedProc.getChannelData(0), 256, Date.now());
    } else {
      this.editedProc = null;
    }
  }

  // ---------------------------------------------------------------- vocal pre-processing (worker)
  private prepKey(p: SessionParams) {
    const e = p.enhance;
    const pc = p.pitch;
    return `${e.denoise}|${e.denoiseAmount.toFixed(2)}|${e.breath}|${pc.enabled}|${pc.key}|${pc.scale}|${pc.strength.toFixed(2)}|${pc.speedMs}`;
  }

  private schedulePrepare(delay: number) {
    clearTimeout(this.prepareTimer);
    this.prepareTimer = window.setTimeout(() => this.prepareVocal(), delay);
  }

  private async prepareVocal() {
    if (!this.rawVocalMono) return;
    const p = this.params;
    const key = this.prepKey(p);
    const seq = ++this.prepareSeq;
    if (!p.enhance.denoise && !p.pitch.enabled && p.enhance.breath <= 0) {
      this.lastPrepKey = key;
      this.procVocal = null;
      this.pitchData = null;
      this.rebuildEdited();
      this.patch({ vocalReady: true, peaksVersion: Date.now(), pitchVersion: Date.now() });
      this.swapSources();
      this.markStale();
      return;
    }
    const label = [p.enhance.denoise && 'AI noise reduction', p.enhance.breath > 0 && 'breath control', p.pitch.enabled && 'pitch correction']
      .filter(Boolean)
      .join(' + ');
    this.patch({ task: { label: `Running ${label}…`, progress: 0 } });
    try {
      const out = await dsp.prepareVocal(
        this.rawVocalMono,
        SAMPLE_RATE,
        {
          denoise: p.enhance.denoise,
          amount: p.enhance.denoiseAmount,
          breath: p.enhance.breath,
          pitch: p.pitch.enabled ? { key: p.pitch.key, scale: p.pitch.scale, strength: p.pitch.strength, speedMs: p.pitch.speedMs } : null,
        },
        (pr) => seq === this.prepareSeq && this.patch({ task: { label: `Running ${label}…`, progress: pr } }),
      );
      if (seq !== this.prepareSeq) return;
      const buf = this.ctx.createBuffer(1, out.audio.length, SAMPLE_RATE);
      buf.copyToChannel(out.audio as Float32Array<ArrayBuffer>, 0);
      this.procVocal = buf;
      this.pitchData = out.pitch;
      this.lastPrepKey = key;
      this.rebuildEdited();
      this.patch({ task: null, vocalReady: true, peaksVersion: Date.now(), pitchVersion: Date.now() });
      this.swapSources();
      this.markStale();
    } catch (e) {
      if (seq === this.prepareSeq) this.patch({ task: null, error: `Vocal processing failed: ${(e as Error).message}` });
    }
  }

  /** Make sure the denoised / pitch-corrected vocal matches the current settings. */
  async ensurePrepared() {
    if (this.rawVocalMono && this.prepKey(this.params) !== this.lastPrepKey) {
      clearTimeout(this.prepareTimer);
      await this.prepareVocal();
    }
    if (JSON.stringify(this.params.edit) !== this.lastEditKey) this.rebuildEdited();
  }

  private swapSources() {
    if (this.status.playing && !this.status.recording) this.play(this.position());
  }

  private get vocalPlayback() {
    return this.editedProc ?? this.editedRaw;
  }

  // ---------------------------------------------------------------- transport
  position(): number {
    if (!this.status.playing) return this.pausedPos;
    return this.startPos + (this.ctx.currentTime - this.startCtxTime);
  }

  async play(from = this.pausedPos, opts: { beatOnly?: boolean } = {}) {
    // resume synchronously inside the click/tap (required by Safari), before any await
    const resumed = this.ctx.state !== 'running' ? this.ctx.resume() : null;
    await this.ready;
    if (resumed) await resumed.catch(() => {});
    await this.resume();
    this.killSources();
    const dur = this.status.duration;
    if (!dur && !opts.beatOnly) return;
    const loop = this.status.loop;
    if (loop.on && loop.end > loop.start && (from < loop.start || from >= loop.end)) from = loop.start;
    if (!opts.beatOnly && from >= dur - 0.05) from = 0;
    const t0 = this.ctx.currentTime + 0.03;
    const startSrc = (buf: AudioBuffer, dest: AudioNode, at: number) => {
      const s = new AudioBufferSourceNode(this.ctx, { buffer: buf });
      s.connect(dest);
      const rel = from - at;
      if (rel >= buf.duration) return;
      if (rel >= 0) s.start(t0, rel);
      else s.start(t0 - rel, 0);
      this.sources.push(s);
    };
    if (this.editedRaw && !opts.beatOnly) {
      startSrc(this.vocalPlayback!, this.graph.vocalIn, this.vocalStart);
      startSrc(this.editedRaw, this.graph.rawVocalIn, this.vocalStart);
    }
    if (this.beat) startSrc(this.beat, this.graph.beatIn, this.beatStart);
    if (this.reference && !opts.beatOnly) startSrc(this.reference, this.graph.refIn, 0);
    this.startCtxTime = t0;
    this.startPos = from;
    this.patch({ playing: true });
    clearInterval(this.loopTimer);
    this.loopTimer = window.setInterval(() => {
      const l = this.status.loop;
      if (this.status.playing && !this.status.recording && l.on && l.end > l.start && this.position() >= l.end) this.play(l.start);
    }, 15);
    return t0;
  }

  pause() {
    if (!this.status.playing) return;
    this.pausedPos = Math.min(this.position(), this.status.duration);
    this.killSources();
    clearInterval(this.loopTimer);
    this.patch({ playing: false });
  }

  stop() {
    this.killSources();
    clearInterval(this.loopTimer);
    this.pausedPos = this.status.loop.on ? this.status.loop.start : 0;
    if (this.status.playing) this.patch({ playing: false });
  }

  seek(t: number) {
    const pos = Math.max(0, Math.min(t, this.status.duration || t));
    if (this.status.playing && !this.status.recording) this.play(pos);
    else {
      this.pausedPos = pos;
      this.listeners.forEach((l) => l());
    }
  }

  setLoop(loop: Partial<LoopRegion>) {
    const l = { ...this.status.loop, ...loop };
    if (l.end < l.start) [l.start, l.end] = [l.end, l.start];
    this.patch({ loop: l });
  }

  private killSources() {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
    this.sources = [];
  }

  // ---------------------------------------------------------------- recording
  async listInputs(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  }

  /** Open the microphone (raw: no echo cancellation / noise suppression / AGC) for metering & recording. */
  async armInput(deviceId?: string, monitor = false) {
    await this.ready;
    await this.resume();
    this.disarmInput();
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Recording needs a secure (https) page and a browser with microphone support.');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    const src = this.ctx.createMediaStreamSource(stream);
    const rec = new AudioWorkletNode(this.ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const sink = new GainNode(this.ctx, { gain: 0 });
    const monitorGain = new GainNode(this.ctx, { gain: monitor ? 1 : 0 });
    src.connect(rec).connect(sink).connect(this.ctx.destination);
    src.connect(monitorGain).connect(this.ctx.destination);
    rec.port.onmessage = (e) => {
      const d = e.data;
      if (d.peak !== undefined) this.inputPeak = d.peak;
      else if (d.data && this.take) this.take.chunks.push({ frame: d.frame, data: d.data });
      else if (d.done) this.take?.done?.();
    };
    this.input = { stream, src, rec, sink, monitor: monitorGain };
    this.patch({ armed: true });
  }

  setMonitor(on: boolean) {
    if (this.input) this.input.monitor.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.01);
  }

  disarmInput() {
    if (!this.input) return;
    this.input.stream.getTracks().forEach((t) => t.stop());
    this.input.src.disconnect();
    this.input.rec.disconnect();
    this.input.monitor.disconnect();
    this.input = null;
    this.inputPeak = 0;
    this.patch({ armed: false });
  }

  /** Round-trip latency estimate: output (speakers/headphones) + input (mic) + user calibration. */
  latencyEstimate(extraMs = 0) {
    const track = this.input?.stream.getAudioTracks()[0];
    const inLat = (track?.getSettings() as MediaTrackSettings & { latency?: number })?.latency ?? 0;
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0) + inLat + extraMs / 1000;
  }

  /** Start recording at the playhead while the instrumental plays. */
  async startRecording(deviceId?: string, monitor = false) {
    if (!this.input) await this.armInput(deviceId, monitor);
    const from = this.position();
    const t0 = (await this.play(from, { beatOnly: true })) ?? this.ctx.currentTime;
    this.take = { from, t0, chunks: [] };
    this.input!.rec.port.postMessage({ cmd: 'start' });
    this.patch({ recording: true });
  }

  /**
   * Stop and place the take on the timeline. Each recorded sample is aligned to the beat by
   * subtracting the measured output + input latency (plus the user's calibration offset).
   */
  async stopRecording(extraLatencyMs = 0): Promise<{ offset: number } | null> {
    const take = this.take;
    if (!take || !this.input) return null;
    await new Promise<void>((resolve) => {
      take.done = resolve;
      this.input!.rec.port.postMessage({ cmd: 'stop' });
      setTimeout(resolve, 1000);
    });
    const latency = this.latencyEstimate(extraLatencyMs);
    this.take = null;
    this.killSources();
    clearInterval(this.loopTimer);
    this.patch({ recording: false, playing: false });
    const total = take.chunks.reduce((a, c) => a + c.data.length, 0);
    if (total < SAMPLE_RATE * 0.25) {
      this.patch({ error: 'Recording too short — nothing was captured.' });
      return null;
    }
    const firstFrame = take.chunks[0].frame;
    const buf = this.ctx.createBuffer(1, total, SAMPLE_RATE);
    const d = buf.getChannelData(0);
    let o = 0;
    for (const c of take.chunks) {
      d.set(c.data, o);
      o += c.data.length;
    }
    // beat time of the take's first sample
    const offset = take.from + (firstFrame / SAMPLE_RATE - take.t0) - latency;
    const wav = await dsp.encode([d.slice()], SAMPLE_RATE, { format: 'wav', depth: 24, kbps: 0 });
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
    const file = new File([wav], `Recording ${stamp}.wav`, { type: 'audio/wav' });
    // vocal sample 0 sits at `offset` on the beat's timeline
    this.params = { ...this.params, offset };
    this.setVocalBuffer(buf, file, SAMPLE_RATE);
    this.pausedPos = Math.max(0, take.from);
    return { offset: Math.round(offset * 1000) / 1000 };
  }

  // ---------------------------------------------------------------- offline rendering
  /**
   * Render the session through the exact same graph offline. Returns a stereo AudioBuffer.
   */
  async render(p: SessionParams, ab: 'processed' | 'original', opts: { tail?: boolean; stem?: 'vocal' | 'beat' } = {}): Promise<AudioBuffer> {
    await this.ready;
    const params: SessionParams = opts.stem
      ? { ...p, vocal: { ...p.vocal, mute: opts.stem !== 'vocal', solo: false }, beat: { ...p.beat, mute: opts.stem !== 'beat', solo: false } }
      : p;
    const tail = opts.tail && ab === 'processed' ? Math.min(6, p.reverb.decay * 0.8 + delayTail(p)) : 0;
    const dur = this.computeDuration() + tail + 0.01;
    const len = Math.max(1, Math.ceil(dur * SAMPLE_RATE));
    const off = new OfflineAudioContext(2, len, SAMPLE_RATE);
    await off.audioWorklet.addModule(WORKLET_URL);
    const g = buildGraph(off, params, { realtime: false, ab, originalTrimDb: 0, referenceTrimDb: 0 });
    g.setImpulse(createImpulse(off, params.reverb.decay, params.reverb.damping));
    g.output.connect(off.destination);
    const add = (buf: AudioBuffer, dest: AudioNode, at: number) => {
      const s = new AudioBufferSourceNode(off, { buffer: buf });
      s.connect(dest);
      s.start(at);
    };
    if (this.editedRaw) {
      add(this.vocalPlayback!, g.vocalIn, this.vocalStart);
      add(this.editedRaw, g.rawVocalIn, this.vocalStart);
    }
    if (this.beat) add(this.beat, g.beatIn, this.beatStart);
    const out = await off.startRendering();
    // remove limiter latency so the export starts exactly at t = 0
    return trimStart(out, latencySamples(off.sampleRate), len - Math.round(0.01 * SAMPLE_RATE));
  }

  private channels(buf: AudioBuffer) {
    return Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  }

  async measure(buf: AudioBuffer) {
    return dsp.loudness(this.channels(buf), buf.sampleRate);
  }

  private markStale() {
    if (!this.status.renderStale) this.patch({ renderStale: true });
    clearTimeout(this.renderTimer);
    this.renderTimer = window.setTimeout(() => this.refreshPreview(), 1400);
  }

  /** Background render: master waveform, loudness (for A/B level-match) and tonal balance. */
  async refreshPreview() {
    if (!this.rawVocal && !this.beat) return;
    if (this.status.task || this.status.recording) {
      // don't compete with foreground work; retry shortly
      clearTimeout(this.renderTimer);
      this.renderTimer = window.setTimeout(() => this.refreshPreview(), 1500);
      return;
    }
    const seq = ++this.renderSeq;
    const p = this.params;
    try {
      const proc = await this.render(p, 'processed');
      if (seq !== this.renderSeq) return;
      const [pr, orig, tonal] = await Promise.all([
        this.measure(proc),
        this.status.originalReport && this.origKey === this.originalKey(p) ? Promise.resolve(this.status.originalReport) : this.render(p, 'original').then((b) => this.measure(b)),
        dsp.tonalBalance(this.channels(proc), SAMPLE_RATE),
      ]);
      if (seq !== this.renderSeq) return;
      this.origKey = this.originalKey(p);
      const mono = new Float32Array(proc.length);
      const l = proc.getChannelData(0);
      const r = proc.getChannelData(1);
      for (let i = 0; i < mono.length; i++) mono[i] = Math.abs(l[i]) > Math.abs(r[i]) ? l[i] : r[i];
      this.peaks.master = computePeaks(mono, 256, Date.now());
      this.patch({ processedReport: pr, originalReport: orig, tonal: { ...this.status.tonal, master: tonal }, renderStale: false, peaksVersion: Date.now() });
      this.graph.update(this.params, this.graphOpts());
    } catch (e) {
      console.warn('preview render failed', e);
    }
  }
  private origKey = '';
  private originalKey(p: SessionParams) {
    return `${p.offset}|${p.vocal.mute}|${p.vocal.solo}|${p.beat.mute}|${p.beat.solo}|${this.vocalFile?.name}|${this.beatFile?.name}|${this.peaks.rawVocal?.version}|${this.peaks.beat?.version}`;
  }

  /**
   * Loudness optimisation: iteratively renders the full master and adjusts the drive into
   * the true-peak limiter until the integrated loudness meets the target (±0.3 LU).
   */
  async optimizeLoudness(p: SessionParams): Promise<{ drive: number; report: LoudnessReport }> {
    await this.ensurePrepared();
    let drive = 0;
    let report: LoudnessReport | null = null;
    let lastDelta = 0;
    for (let i = 0; i < 6; i++) {
      this.patch({ task: { label: `Mastering: loudness pass ${i + 1}…`, progress: i / 6 } });
      const buf = await this.render({ ...p, master: { ...p.master, drive } }, 'processed');
      report = await this.measure(buf);
      const delta = p.master.targetLufs - report.integrated;
      if (!Number.isFinite(delta) || Math.abs(delta) < 0.3) break;
      // when the limiter is working hard, each dB of drive yields < 1 dB of loudness
      const step = i > 0 && Math.sign(delta) === Math.sign(lastDelta) ? delta * 1.3 : delta;
      lastDelta = delta;
      drive = Math.max(-24, Math.min(24, drive + step));
    }
    this.patch({ task: null });
    return { drive: Math.round(drive * 10) / 10, report: report! };
  }

  // ---------------------------------------------------------------- export
  async exportMix(
    p: SessionParams,
    opts: { format: 'wav' | 'mp3'; depth: 16 | 24 | 32; kbps: number; what: 'master' | 'vocal' | 'original' },
  ): Promise<{ blob: Blob; report: LoudnessReport }> {
    await this.ensurePrepared();
    this.patch({ task: { label: 'Rendering mix…', progress: 0.05 } });
    try {
      let buf: AudioBuffer;
      if (opts.what === 'vocal') {
        // processed vocal stem, master bus bypassed (so it can be re-mixed elsewhere)
        buf = await this.render({ ...p, master: { ...p.master, enabled: false } }, 'processed', { tail: true, stem: 'vocal' });
      } else if (opts.what === 'original') {
        buf = await this.render(p, 'original');
      } else {
        buf = await this.render(p, 'processed', { tail: true });
      }
      this.patch({ task: { label: 'Measuring loudness…', progress: 0.4 } });
      const report = await this.measure(buf);
      this.patch({ task: { label: opts.format === 'mp3' ? 'Encoding MP3 (LAME)…' : 'Writing WAV…', progress: 0.5 } });
      const data = await dsp.encode(this.channels(buf), SAMPLE_RATE, opts, (pr) =>
        this.patch({ task: { label: 'Encoding MP3 (LAME)…', progress: 0.5 + pr * 0.5 } }),
      );
      return { blob: new Blob([data], { type: opts.format === 'mp3' ? 'audio/mpeg' : 'audio/wav' }), report };
    } finally {
      this.patch({ task: null });
    }
  }

  // ---------------------------------------------------------------- projects
  /**
   * A .tonecraft project bundles every setting plus the original audio files, so a session
   * can be reopened anywhere (browser or desktop) exactly as it was.
   * Layout: "TCPRJ001" | uint32 LE header length | JSON header | file bytes…
   */
  saveProject(p: SessionParams): Blob {
    const files = (
      [
        ['vocal', this.vocalFile],
        ['beat', this.beatFile],
        ['reference', this.referenceFile],
      ] as const
    ).filter((f): f is readonly ['vocal' | 'beat' | 'reference', File] => !!f[1]);
    const header = {
      app: 'ToneCraft',
      format: 1,
      savedAt: new Date().toISOString(),
      params: p,
      loop: this.status.loop,
      files: files.map(([role, f]) => ({ role, name: f.name, type: f.type, size: f.size })),
    };
    const json = new TextEncoder().encode(JSON.stringify(header));
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, json.length, true);
    return new Blob([PROJECT_MAGIC, len, json, ...files.map(([, f]) => f)], { type: 'application/octet-stream' });
  }

  async openProject(file: File): Promise<SessionParams> {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (new TextDecoder().decode(head.slice(0, 8)) !== PROJECT_MAGIC) throw new Error(`"${file.name}" is not a ToneCraft project.`);
    const jsonLen = new DataView(head.buffer).getUint32(8, true);
    const header = JSON.parse(await file.slice(12, 12 + jsonLen).text()) as {
      params: SessionParams;
      loop?: LoopRegion;
      files: { role: 'vocal' | 'beat' | 'reference'; name: string; type: string; size: number }[];
    };
    this.stop();
    this.removeTrack('vocal');
    this.removeTrack('beat');
    this.removeReference();
    const params = { ...DEFAULT_PARAMS, ...header.params };
    this.setParams(params);
    if (header.loop) this.setLoop(header.loop);
    let o = 12 + jsonLen;
    for (const f of header.files) {
      const part = new File([file.slice(o, o + f.size)], f.name, { type: f.type });
      o += f.size;
      if (f.role === 'vocal') await this.loadVocal(part);
      else if (f.role === 'beat') await this.loadBeat(part);
      else await this.loadReference(part);
    }
    return params;
  }

  // ---------------------------------------------------------------- helpers exposed to UI
  setTask(task: EngineStatus['task']) {
    this.patch({ task });
  }
  setError(error: string | null) {
    this.patch({ error });
  }

  /** The vocal as currently pre-processed (denoised/pitched) — for analysis. */
  currentVocalSamples(): Float32Array | null {
    return this.procVocal?.getChannelData(0) ?? this.rawVocalMono;
  }

  beatMono(): Float32Array | null {
    return this.beat ? mixToMono(this.beat) : null;
  }

  compReduction() {
    return this.graph ? -this.graph.compressor.reduction : 0;
  }
  glueReduction() {
    return this.graph ? -this.graph.glue.reduction : 0;
  }
  multibandReduction() {
    return this.graph ? this.graph.mbComps.map((c) => -c.reduction) : [0, 0, 0];
  }
}

const latencySamples = LIMITER_LATENCY;

function delayTail(p: SessionParams) {
  if (p.delay.mix <= 0) return 0;
  return 1.5;
}

function trimStart(buf: AudioBuffer, start: number, length: number): AudioBuffer {
  const len = Math.max(1, Math.min(length, buf.length - start));
  const out = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length: len, sampleRate: buf.sampleRate });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(start, start + len), c);
  return out;
}

export const engine = new AudioEngine();
