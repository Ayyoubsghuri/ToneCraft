import type { VocalAnalysis } from './dsp/analysis';
import type { LoudnessReport } from './dsp/loudness';
import type { SyncResult } from './dsp/sync';
import type { ScaleName } from './params';

export interface PitchData {
  hop: number;
  f0: Float32Array;
  semis: Float32Array;
}
export interface PreparedVocal {
  audio: Float32Array;
  pitch: PitchData | null;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; onProgress?: (p: number) => void };

class DspClient {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL('./dsp.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev) => {
      const { id, progress, result, error } = ev.data;
      const p = this.pending.get(id);
      if (!p) return;
      if (progress !== undefined) return p.onProgress?.(progress);
      this.pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    };
  }

  private call<T>(req: object, transfer: Transferable[] = [], onProgress?: (p: number) => void): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ id, req }, transfer);
    });
  }

  prepareVocal(
    audio: Float32Array,
    fs: number,
    opts: { denoise: boolean; amount: number; breath: number; pitch: null | { key: number; scale: ScaleName; strength: number; speedMs: number } },
    onProgress?: (p: number) => void,
  ) {
    const copy = audio.slice();
    return this.call<PreparedVocal>({ type: 'prepareVocal', audio: copy, fs, ...opts }, [copy.buffer], onProgress);
  }

  tonalBalance(channels: Float32Array[], fs: number) {
    return this.call<number[]>({ type: 'tonalBalance', channels, fs });
  }

  loudness(channels: Float32Array[], fs: number) {
    return this.call<LoudnessReport>({ type: 'loudness', channels, fs });
  }

  sync(vocal: Float32Array, beat: Float32Array, fs: number) {
    return this.call<SyncResult>({ type: 'sync', vocal, beat, fs });
  }

  bpm(audio: Float32Array, fs: number) {
    return this.call<{ bpm: number; confidence: number }>({ type: 'bpm', audio, fs });
  }

  analyzeVocal(audio: Float32Array, fs: number) {
    return this.call<VocalAnalysis>({ type: 'analyzeVocal', audio, fs });
  }

  key(audio: Float32Array, fs: number) {
    return this.call<{ key: number; scale: 'major' | 'minor'; confidence: number }>({ type: 'key', audio, fs });
  }

  encode(
    channels: Float32Array[],
    fs: number,
    opts: { format: 'wav' | 'mp3'; depth: 16 | 24 | 32; kbps: number },
    onProgress?: (p: number) => void,
  ) {
    return this.call<ArrayBuffer>({ type: 'encode', channels, fs, ...opts }, [], onProgress);
  }
}

export const dsp = new DspClient();
