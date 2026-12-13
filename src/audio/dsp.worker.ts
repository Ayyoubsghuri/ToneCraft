/// <reference lib="webworker" />
// Heavy offline DSP runs here so the UI and real-time audio never stall.

import { analyzeVocal, tonalBalance } from './dsp/analysis';
import { breathControl } from './dsp/breath';
import { denoise } from './dsp/denoise';
import { encodeMp3, encodeWav, type WavDepth } from './dsp/encode';
import { measureLoudness } from './dsp/loudness';
import { estimateKey, pitchCorrect } from './dsp/pitch';
import { detectOffset } from './dsp/sync';
import { estimateBpm } from './dsp/tempo';
import type { ScaleName } from './params';

declare const self: DedicatedWorkerGlobalScope;

type Req =
  | { type: 'prepareVocal'; audio: Float32Array; fs: number; denoise: boolean; amount: number; breath: number; pitch: null | { key: number; scale: ScaleName; strength: number; speedMs: number } }
  | { type: 'tonalBalance'; channels: Float32Array[]; fs: number }
  | { type: 'loudness'; channels: Float32Array[]; fs: number }
  | { type: 'sync'; vocal: Float32Array; beat: Float32Array; fs: number }
  | { type: 'bpm'; audio: Float32Array; fs: number }
  | { type: 'analyzeVocal'; audio: Float32Array; fs: number }
  | { type: 'key'; audio: Float32Array; fs: number }
  | { type: 'encode'; channels: Float32Array[]; fs: number; format: 'wav' | 'mp3'; depth: WavDepth; kbps: number };

// Cache of the last denoise result so tweaking pitch settings doesn't redo the neural pass.
let denoiseCache: { src: Float32Array; amount: number; audio: Float32Array; vad: Float32Array } | null = null;
let lastVad: Float32Array | undefined;

self.onmessage = async (ev: MessageEvent<{ id: number; req: Req }>) => {
  const { id, req } = ev.data;
  const progress = (p: number) => self.postMessage({ id, progress: p });
  try {
    let result: unknown;
    const transfer: Transferable[] = [];
    switch (req.type) {
      case 'prepareVocal': {
        let audio = req.audio;
        const needRnn = req.denoise || req.breath > 0;
        const amount = req.denoise ? req.amount : 0; // breath-only: RNNoise just for voice activity
        const pitchShare = req.pitch ? 0.5 : 1;
        if (needRnn) {
          // req.audio is a fresh copy each time; compare content cheaply by length + a few probes
          const same =
            denoiseCache &&
            denoiseCache.amount === amount &&
            denoiseCache.src.length === audio.length &&
            [0.1, 0.3, 0.5, 0.7, 0.9].every((f) => denoiseCache!.src[Math.floor(f * audio.length)] === audio[Math.floor(f * audio.length)]);
          if (!same) {
            const r = await denoise(audio, amount, (p) => progress(p * pitchShare));
            denoiseCache = { src: audio, amount, audio: r.audio, vad: r.vad };
          }
          lastVad = denoiseCache!.vad;
          audio = breathControl(denoiseCache!.audio, denoiseCache!.vad, req.fs, req.breath);
        }
        let pitch: { hop: number; f0: Float32Array; semis: Float32Array } | null = null;
        if (req.pitch) {
          const r = pitchCorrect(audio, req.fs, req.pitch, (p) => progress(needRnn ? 0.5 + p * 0.5 : p));
          audio = r.audio;
          pitch = { hop: r.hop, f0: r.f0, semis: r.semis };
        } else if (audio === req.audio || (denoiseCache && audio === denoiseCache.audio)) {
          audio = audio.slice();
        }
        result = { audio, pitch };
        transfer.push(audio.buffer);
        break;
      }
      case 'tonalBalance':
        result = tonalBalance(req.channels, req.fs);
        break;
      case 'loudness':
        result = measureLoudness(req.channels, req.fs);
        break;
      case 'sync':
        result = detectOffset(req.vocal, req.beat, req.fs);
        break;
      case 'bpm':
        result = estimateBpm(req.audio, req.fs);
        break;
      case 'analyzeVocal':
        result = analyzeVocal(req.audio, req.fs, lastVad && lastVad.length * 480 >= req.audio.length ? lastVad : undefined);
        break;
      case 'key':
        result = estimateKey(req.audio, req.fs);
        break;
      case 'encode': {
        if (req.format === 'wav') {
          const buf = encodeWav(req.channels, req.fs, req.depth);
          result = buf;
          transfer.push(buf);
        } else {
          const bytes = encodeMp3(req.channels, req.fs, req.kbps, progress);
          result = bytes.buffer;
          transfer.push(bytes.buffer);
        }
        break;
      }
    }
    self.postMessage({ id, result }, transfer);
  } catch (e) {
    self.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
  }
};
