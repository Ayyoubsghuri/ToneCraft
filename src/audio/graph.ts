// Builds the complete signal-processing graph. The same builder is used for the
// real-time AudioContext (preview) and for OfflineAudioContext (analysis & export).
//
//  processed vocal ─► HPF ─► Low shelf ─► Mud bell ─► Presence bell ─► Air shelf
//      ─► Harshness (dynamic band) ─► Compressor ─► Make-up ─► De-esser ─► Fader ─► Pan ─┬─► Vocal bus
//                                                     ├─► Pre-delay ─► Convolution reverb ─┤
//                                                     └─► Tempo delay (filtered feedback) ─┘
//  instrumental ─► Fader ─► Pan ─────────────────────────────────────────────────────────► Mix bus
//  Mix bus ─► Tone (shelves) ─► Glue compressor ─► M/S width ─► Drive ─► True-peak limiter ─► Processed out
//  raw vocal + instrumental ─► latency-compensation ─► level-match trim ─► Original out  (A/B)

import { HPF_Q_DB } from './eqResponse';
import { createImpulse } from './impulse';
import { dbToGain, delaySeconds, type SessionParams } from './params';

export const WORKLET_URL = `${import.meta.env.BASE_URL}worklets/tonecraft-processors.js`;
export const LIMITER_LATENCY = (fs: number) => Math.round(fs * 0.004) - 1 + 12;

export interface GraphOptions {
  realtime: boolean;
  ab: 'processed' | 'original';
  originalTrimDb: number;
}

export interface Graph {
  vocalIn: GainNode;
  rawVocalIn: GainNode;
  beatIn: GainNode;
  output: GainNode;
  vocalPost: AudioNode;
  compressor: DynamicsCompressorNode;
  glue: DynamicsCompressorNode;
  harsh: AudioWorkletNode;
  deess: AudioWorkletNode;
  limiter: AudioWorkletNode;
  eqNodes: BiquadFilterNode[];
  update(p: SessionParams, o: GraphOptions): void;
  setImpulse(buf: AudioBuffer): void;
}

export function buildGraph(ctx: BaseAudioContext, p: SessionParams, o: GraphOptions): Graph {
  const fs = ctx.sampleRate;
  const gain = (v = 1) => new GainNode(ctx, { gain: v });
  // NB: for lowpass/highpass, BiquadFilterNode.Q is in dB (−3.01 dB = Butterworth); for peaking it is linear.
  const bq = (type: BiquadFilterType, frequency: number, Q = 1, g = 0) => new BiquadFilterNode(ctx, { type, frequency, Q, gain: g });

  // ---------- vocal chain ----------
  const vocalIn = gain();
  const hpf = bq('highpass', p.eq.lowCut, HPF_Q_DB);
  const low = bq('lowshelf', p.eq.lowFreq, 1, p.eq.lowGain);
  const mud = bq('peaking', p.eq.mudFreq, 1.2, p.eq.mudGain);
  const pres = bq('peaking', p.eq.presenceFreq, 0.9, p.eq.presenceGain);
  const air = bq('highshelf', p.eq.airFreq, 1, p.eq.airGain);
  const harsh = new AudioWorkletNode(ctx, 'dynamic-band', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { mode: 'harsh', report: o.realtime, params: { amount: p.enhance.harshAmount, freq: p.enhance.harshFreq } },
  });
  const comp = new DynamicsCompressorNode(ctx);
  const makeup = gain();
  const deess = new AudioWorkletNode(ctx, 'dynamic-band', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { mode: 'deess', report: o.realtime, params: { amount: p.deess.amount, freq: p.deess.freq, enabled: p.deess.enabled } },
  });
  const vocalFader = gain();
  const vocalPan = new StereoPannerNode(ctx);
  const vocalBus = gain();
  vocalIn.connect(hpf).connect(low).connect(mud).connect(pres).connect(air).connect(harsh).connect(comp).connect(makeup).connect(deess).connect(vocalFader).connect(vocalPan).connect(vocalBus);

  // reverb send
  const revSend = gain();
  const preDelay = new DelayNode(ctx, { maxDelayTime: 0.5 });
  const convolver = new ConvolverNode(ctx, { disableNormalization: true });
  convolver.buffer = createImpulse(ctx, p.reverb.decay, p.reverb.damping);
  const revHp = bq('highpass', 180, -4.4);
  vocalPan.connect(revSend).connect(preDelay).connect(revHp).connect(convolver).connect(vocalBus);

  // delay send
  const dlySend = gain();
  const dly = new DelayNode(ctx, { maxDelayTime: 2.5 });
  const dlyLp = bq('lowpass', p.delay.tone, -4.4);
  const dlyHp = bq('highpass', 250, -4.4);
  const dlyFb = gain(p.delay.feedback);
  vocalPan.connect(dlySend).connect(dly).connect(dlyLp).connect(dlyHp);
  dlyHp.connect(dlyFb).connect(dly);
  dlyHp.connect(vocalBus);

  // ---------- instrumental ----------
  const beatIn = gain();
  const beatFader = gain();
  const beatPan = new StereoPannerNode(ctx);
  const mixBus = gain();
  beatIn.connect(beatFader).connect(beatPan).connect(mixBus);
  vocalBus.connect(mixBus);

  // ---------- master ----------
  const mLow = bq('lowshelf', 110);
  const mHigh = bq('highshelf', 9000);
  const glue = new DynamicsCompressorNode(ctx);
  const glueMakeup = gain();
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
  const merge = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  const ll = gain();
  const lr = gain();
  const rl = gain();
  const rr = gain();
  mixBus.connect(mLow).connect(mHigh).connect(glue).connect(glueMakeup).connect(split);
  split.connect(ll, 0).connect(merge, 0, 0);
  split.connect(rl, 1).connect(merge, 0, 0);
  split.connect(rr, 1).connect(merge, 0, 1);
  split.connect(lr, 0).connect(merge, 0, 1);
  const drive = gain();
  const limiter = new AudioWorkletNode(ctx, 'tp-limiter', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { report: o.realtime, params: { ceiling: p.master.ceiling, enabled: p.master.enabled } },
  });
  const processedOut = gain();
  const output = gain();
  merge.connect(drive).connect(limiter).connect(processedOut).connect(output);

  // ---------- original (A/B reference) ----------
  const rawVocalIn = gain();
  const rawVocalGate = gain();
  const rawBeatGate = gain();
  const origBus = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit' });
  const origDelay = new DelayNode(ctx, { maxDelayTime: 0.1, delayTime: LIMITER_LATENCY(fs) / fs });
  const origTrim = gain();
  const originalOut = gain(0);
  rawVocalIn.connect(rawVocalGate).connect(origBus);
  beatIn.connect(rawBeatGate).connect(origBus);
  origBus.connect(origDelay).connect(origTrim).connect(originalOut).connect(output);

  const set = (param: AudioParam, v: number) => {
    if (!Number.isFinite(v)) return;
    if (o.realtime && ctx instanceof AudioContext) param.setTargetAtTime(v, ctx.currentTime, 0.015);
    else param.value = v;
  };

  const update = (p: SessionParams, opt: GraphOptions) => {
    const anySolo = p.vocal.solo || p.beat.solo;
    const vocalOn = !p.vocal.mute && (!anySolo || p.vocal.solo);
    const beatOn = !p.beat.mute && (!anySolo || p.beat.solo);

    set(hpf.frequency, p.eq.lowCut);
    set(low.frequency, p.eq.lowFreq);
    set(low.gain, p.eq.lowGain);
    set(mud.frequency, p.eq.mudFreq);
    set(mud.gain, p.eq.mudGain);
    set(pres.frequency, p.eq.presenceFreq);
    set(pres.gain, p.eq.presenceGain);
    set(air.frequency, p.eq.airFreq);
    set(air.gain, p.eq.airGain);
    harsh.port.postMessage({ amount: p.enhance.harshAmount, freq: p.enhance.harshFreq, enabled: true });

    const c = p.comp;
    set(comp.threshold, c.enabled ? c.threshold : 0);
    set(comp.ratio, c.enabled ? c.ratio : 1);
    set(comp.knee, c.knee);
    set(comp.attack, c.attack / 1000);
    set(comp.release, c.release / 1000);
    set(makeup.gain, c.enabled ? dbToGain(c.makeup) : 1);
    deess.port.postMessage({ amount: p.deess.amount, freq: p.deess.freq, enabled: p.deess.enabled });

    set(vocalFader.gain, vocalOn ? dbToGain(p.vocal.gain) : 0);
    set(vocalPan.pan, p.vocal.pan);
    set(revSend.gain, p.reverb.mix);
    set(preDelay.delayTime, p.reverb.predelay / 1000);
    set(dlySend.gain, p.delay.mix * 0.8);
    set(dly.delayTime, delaySeconds(p.delay, p.bpm));
    set(dlyFb.gain, Math.min(0.9, p.delay.feedback));
    set(dlyLp.frequency, p.delay.tone);

    set(beatFader.gain, beatOn ? dbToGain(p.beat.gain) : 0);
    set(beatPan.pan, p.beat.pan);

    const m = p.master;
    set(mLow.gain, m.enabled ? m.lowTone : 0);
    set(mHigh.gain, m.enabled ? m.highTone : 0);
    const thr = -6 - m.glue * 14;
    const ratio = 1.5 + m.glue * 1.5;
    set(glue.threshold, m.enabled && m.glue > 0 ? thr : 0);
    set(glue.ratio, m.enabled && m.glue > 0 ? ratio : 1);
    set(glue.knee, 8);
    set(glue.attack, 0.03);
    set(glue.release, 0.25);
    set(glueMakeup.gain, m.enabled ? dbToGain(-thr * (1 - 1 / ratio) * 0.25) : 1);
    const w = m.enabled ? m.width : 1;
    set(ll.gain, (1 + w) / 2);
    set(rr.gain, (1 + w) / 2);
    set(lr.gain, (1 - w) / 2);
    set(rl.gain, (1 - w) / 2);
    set(drive.gain, m.enabled ? dbToGain(m.drive) : 1);
    limiter.port.postMessage({ ceiling: m.ceiling, enabled: m.enabled });

    set(rawVocalGate.gain, vocalOn ? 1 : 0);
    set(rawBeatGate.gain, beatOn ? 1 : 0);
    set(origTrim.gain, dbToGain(opt.originalTrimDb));
    set(processedOut.gain, opt.ab === 'processed' ? 1 : 0);
    set(originalOut.gain, opt.ab === 'original' ? 1 : 0);
  };
  update(p, o);

  return {
    vocalIn,
    rawVocalIn,
    beatIn,
    output,
    vocalPost: deess,
    compressor: comp,
    glue,
    harsh,
    deess,
    limiter,
    eqNodes: [hpf, low, mud, pres, air],
    update,
    setImpulse: (buf) => {
      convolver.buffer = buf;
    },
  };
}
