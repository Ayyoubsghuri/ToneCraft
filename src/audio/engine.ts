// AudioEngine: file decoding, the real-time preview graph, transport, metering,
// offline rendering (analysis / export) and orchestration of the DSP worker.

import type { LoudnessReport } from './dsp/loudness';
import { buildGraph, LIMITER_LATENCY, WORKLET_URL, type Graph, type GraphOptions } from './graph';
import { createImpulse } from './impulse';
import { DEFAULT_PARAMS, type SessionParams } from './params';
import { dsp } from './workerClient';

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

export interface EngineStatus {
  playing: boolean;
  ab: 'processed' | 'original';
  levelMatch: boolean;
  duration: number;
  vocal: TrackInfo | null;
  beat: TrackInfo | null;
  task: { label: string; progress: number } | null;
  vocalReady: boolean; // processed vocal (denoise/pitch) available
  processedReport: LoudnessReport | null;
  originalReport: LoudnessReport | null;
  renderStale: boolean;
  error: string | null;
  peaksVersion: number;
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

export class AudioEngine {
  ctx: AudioContext;
  private ready: Promise<void>;
  private graph!: Graph;
  private listeners = new Set<Listener>();
  params: SessionParams = DEFAULT_PARAMS;
  status: EngineStatus = {
    playing: false,
    ab: 'processed',
    levelMatch: true,
    duration: 0,
    vocal: null,
    beat: null,
    task: null,
    vocalReady: false,
    processedReport: null,
    originalReport: null,
    renderStale: true,
    error: null,
    peaksVersion: 0,
  };

  // audio data
  rawVocal: AudioBuffer | null = null; // original file (decoded @ 48 kHz)
  rawVocalMono: Float32Array | null = null;
  procVocal: AudioBuffer | null = null; // after RNNoise / pitch correction
  beat: AudioBuffer | null = null;
  vocalFile: File | null = null;
  beatFile: File | null = null;

  // display data
  peaks: { rawVocal?: Peaks; procVocal?: Peaks; beat?: Peaks; master?: Peaks } = {};

  // metering
  analyserL!: AnalyserNode;
  analyserR!: AnalyserNode;
  kAnalyserL!: AnalyserNode;
  kAnalyserR!: AnalyserNode;
  spectrum!: AnalyserNode;
  gr = { harsh: 0, deess: 0, limiter: 0 };

  // transport
  private sources: AudioBufferSourceNode[] = [];
  private startCtxTime = 0;
  private startPos = 0;
  private pausedPos = 0;

  private prepareTimer = 0;
  private prepareSeq = 0;
  private irTimer = 0;
  private renderTimer = 0;
  private renderSeq = 0;
  private lastIrKey = '';
  private lastPrepKey = '';

  constructor() {
    this.ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    this.ready = this.init();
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
    return { realtime: true, ab: this.status.ab, originalTrimDb: this.originalTrim() };
  }

  /** Gain applied to the "Original" path so the A/B comparison is loudness-matched. */
  originalTrim(): number {
    const { processedReport: p, originalReport: o, levelMatch } = this.status;
    if (!levelMatch || !p || !o || !Number.isFinite(p.integrated) || !Number.isFinite(o.integrated)) return 0;
    return Math.max(-24, Math.min(24, p.integrated - o.integrated));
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
    const v = this.rawVocal ? this.vocalStart + this.rawVocal.duration : 0;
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
      const sourceRate = await this.sourceRate(file, buf);
      this.stop();
      this.vocalFile = file;
      this.rawVocal = buf;
      this.rawVocalMono = mixToMono(buf);
      this.procVocal = null;
      this.lastPrepKey = '';
      this.peaks.rawVocal = computePeaks(this.rawVocalMono, 256, Date.now());
      this.peaks.procVocal = undefined;
      const info: TrackInfo = { name: file.name, duration: buf.duration, channels: buf.numberOfChannels, sourceRate, sizeBytes: file.size };
      this.patch({ vocal: info, vocalReady: false, duration: this.computeDuration(), peaksVersion: Date.now(), task: null });
      dsp.loudness([this.rawVocalMono], SAMPLE_RATE).then((l) => this.patch({ vocal: { ...info, loudness: l } }));
      this.schedulePrepare(0);
    } catch (e) {
      this.patch({ task: null, error: (e as Error).message });
    }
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
      dsp.loudness(chans, SAMPLE_RATE).then((l) => this.patch({ beat: { ...info, loudness: l } }));
      const { bpm } = await dsp.bpm(mono, SAMPLE_RATE);
      this.patch({ task: null });
      this.markStale();
      return { bpm };
    } catch (e) {
      this.patch({ task: null, error: (e as Error).message });
      return null;
    }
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
      this.rawVocal = this.rawVocalMono = this.procVocal = null;
      this.vocalFile = null;
      this.peaks.rawVocal = this.peaks.procVocal = undefined;
      this.patch({ vocal: null, vocalReady: false });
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
    if (prev.offset !== p.offset) {
      this.patch({ duration: this.computeDuration() });
      if (this.status.playing) this.play(this.position());
    }
    if (prev !== p) this.markStale();
  }

  setAB(ab: 'processed' | 'original') {
    this.patch({ ab });
    this.graph?.update(this.params, this.graphOpts());
  }

  setLevelMatch(on: boolean) {
    this.patch({ levelMatch: on });
    this.graph?.update(this.params, this.graphOpts());
  }

  // ---------------------------------------------------------------- vocal pre-processing (worker)
  private prepKey(p: SessionParams) {
    const e = p.enhance;
    const pc = p.pitch;
    return `${e.denoise}|${e.denoiseAmount.toFixed(2)}|${pc.enabled}|${pc.key}|${pc.scale}|${pc.strength.toFixed(2)}|${pc.speedMs}`;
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
    if (!p.enhance.denoise && !p.pitch.enabled) {
      this.lastPrepKey = key;
      this.procVocal = null;
      this.peaks.procVocal = undefined;
      this.patch({ vocalReady: true, peaksVersion: Date.now() });
      this.swapSources();
      this.markStale();
      return;
    }
    const label = [p.enhance.denoise && 'AI noise reduction', p.pitch.enabled && 'pitch correction'].filter(Boolean).join(' + ');
    this.patch({ task: { label: `Running ${label}…`, progress: 0 } });
    try {
      const out = await dsp.prepareVocal(
        this.rawVocalMono,
        SAMPLE_RATE,
        {
          denoise: p.enhance.denoise,
          amount: p.enhance.denoiseAmount,
          pitch: p.pitch.enabled ? { key: p.pitch.key, scale: p.pitch.scale, strength: p.pitch.strength, speedMs: p.pitch.speedMs } : null,
        },
        (pr) => seq === this.prepareSeq && this.patch({ task: { label: `Running ${label}…`, progress: pr } }),
      );
      if (seq !== this.prepareSeq) return;
      const buf = this.ctx.createBuffer(1, out.length, SAMPLE_RATE);
      buf.copyToChannel(out as Float32Array<ArrayBuffer>, 0);
      this.procVocal = buf;
      this.lastPrepKey = key;
      this.peaks.procVocal = computePeaks(out, 256, Date.now());
      this.patch({ task: null, vocalReady: true, peaksVersion: Date.now() });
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
  }

  private swapSources() {
    if (this.status.playing) this.play(this.position());
  }

  // ---------------------------------------------------------------- transport
  position(): number {
    if (!this.status.playing) return this.pausedPos;
    return this.startPos + (this.ctx.currentTime - this.startCtxTime);
  }

  async play(from = this.pausedPos) {
    await this.ready;
    await this.resume();
    this.killSources();
    const dur = this.status.duration;
    if (!dur) return;
    if (from >= dur - 0.05) from = 0;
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
    if (this.rawVocal) {
      startSrc(this.procVocal ?? this.rawVocal, this.graph.vocalIn, this.vocalStart);
      startSrc(this.rawVocal, this.graph.rawVocalIn, this.vocalStart);
    }
    if (this.beat) startSrc(this.beat, this.graph.beatIn, this.beatStart);
    this.startCtxTime = t0;
    this.startPos = from;
    this.patch({ playing: true });
  }

  pause() {
    if (!this.status.playing) return;
    this.pausedPos = Math.min(this.position(), this.status.duration);
    this.killSources();
    this.patch({ playing: false });
  }

  stop() {
    this.killSources();
    this.pausedPos = 0;
    if (this.status.playing) this.patch({ playing: false });
  }

  seek(t: number) {
    const pos = Math.max(0, Math.min(t, this.status.duration));
    if (this.status.playing) this.play(pos);
    else {
      this.pausedPos = pos;
      this.listeners.forEach((l) => l());
    }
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
    const g = buildGraph(off, params, { realtime: false, ab, originalTrimDb: 0 });
    g.setImpulse(createImpulse(off, params.reverb.decay, params.reverb.damping));
    g.output.connect(off.destination);
    const add = (buf: AudioBuffer, dest: AudioNode, at: number) => {
      const s = new AudioBufferSourceNode(off, { buffer: buf });
      s.connect(dest);
      s.start(at);
    };
    if (this.rawVocal) {
      add(this.procVocal ?? this.rawVocal, g.vocalIn, this.vocalStart);
      add(this.rawVocal, g.rawVocalIn, this.vocalStart);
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

  /** Background render: master waveform, processed/original loudness (for A/B level-match). */
  async refreshPreview() {
    if (!this.rawVocal && !this.beat) return;
    if (this.status.task) {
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
      const [pr, orig] = await Promise.all([
        this.measure(proc),
        this.status.originalReport && this.origKey === this.originalKey(p) ? Promise.resolve(this.status.originalReport) : this.render(p, 'original').then((b) => this.measure(b)),
      ]);
      if (seq !== this.renderSeq) return;
      this.origKey = this.originalKey(p);
      const mono = new Float32Array(proc.length);
      const l = proc.getChannelData(0);
      const r = proc.getChannelData(1);
      for (let i = 0; i < mono.length; i++) mono[i] = Math.abs(l[i]) > Math.abs(r[i]) ? l[i] : r[i];
      this.peaks.master = computePeaks(mono, 256, Date.now());
      this.patch({ processedReport: pr, originalReport: orig, renderStale: false, peaksVersion: Date.now() });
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
