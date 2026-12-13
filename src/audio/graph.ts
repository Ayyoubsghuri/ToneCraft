// Builds the complete signal-processing graph. The same builder is used for the
// real-time AudioContext (preview) and for OfflineAudioContext (analysis & export).
//
//  vocal ─► HPF ─► Gate ─► Low shelf ─► Mud ─► Presence ─► Air ─► Harshness (dynamic band)
//        ─► Compressor ─► Make-up ─► De-esser ─► Saturation (dry/wet) ─► Fader ─► Pan ─┬─► Vocal bus
//                                        ├─► Doubler (2 modulated delays, L/R) ────────────┤
//                                        ├─► Pre-delay ─► Convolution reverb ──────────────┤
//                                        └─► Tempo delay (filtered feedback) ──────────────┘
//  instrumental ─► Fader ─► Pan ───────────────────────────────────────────────────────► Mix bus
//  Mix bus ─► Master EQ (shelf, bell, bell, shelf) ─► 3-band multiband (LR4 crossovers)
//          ─► Glue compressor ─► M/S width ─► Drive ─► True-peak limiter ─► Processed out
//  raw vocal + instrumental ─► latency compensation ─► level-match trim ─► Original out
//  reference track ─► level-match trim ─► Reference out                       (A / B / Ref)

import { HPF_Q_DB } from './eqResponse';
import { createImpulse } from './impulse';
import { dbToGain, delaySeconds, type SessionParams } from './params';

// Imported as a URL so the build gives it a content hash: an updated app can never pair with a
// stale, cached copy of the processors (which would leave the audio engine unable to start).
import workletUrl from './worklets/tonecraft-processors.js?url';
export const WORKLET_URL = workletUrl;
export const LIMITER_LATENCY = (fs: number) => Math.round(fs * 0.004) - 1 + 12;

export type ABMode = 'processed' | 'original' | 'reference';

export interface GraphOptions {
  realtime: boolean;
  ab: ABMode;
  originalTrimDb: number;
  referenceTrimDb: number;
}

export interface Graph {
  vocalIn: GainNode;
  rawVocalIn: GainNode;
  beatIn: GainNode;
  refIn: GainNode;
  output: GainNode;
  vocalPost: AudioNode;
  compressor: DynamicsCompressorNode;
  glue: DynamicsCompressorNode;
  mbComps: DynamicsCompressorNode[];
  harsh: AudioWorkletNode;
  deess: AudioWorkletNode;
  gate: AudioWorkletNode;
  limiter: AudioWorkletNode;
  update(p: SessionParams, o: GraphOptions): void;
  setImpulse(buf: AudioBuffer): void;
}

const BUTTERWORTH_DB = HPF_Q_DB; // Q of a Butterworth section, in dB (Web Audio LP/HP convention)

function saturationCurve(drive: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const k = 1 + drive * 9;
  const norm = Math.tanh(k);
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(k * x) / norm;
  }
  return c;
}

export function buildGraph(ctx: BaseAudioContext, p: SessionParams, o: GraphOptions): Graph {
  const fs = ctx.sampleRate;
  const gain = (v = 1) => new GainNode(ctx, { gain: v });
  // NB: for lowpass/highpass, BiquadFilterNode.Q is in dB (−3.01 dB = Butterworth); for peaking/allpass it is linear.
  const bq = (type: BiquadFilterType, frequency: number, Q = 1, g = 0) => new BiquadFilterNode(ctx, { type, frequency, Q, gain: g });
  const mono = { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' as const };

  // ---------- vocal chain ----------
  const vocalIn = gain();
  const hpf = bq('highpass', p.eq.lowCut, HPF_Q_DB);
  const gate = new AudioWorkletNode(ctx, 'gate', { ...mono, processorOptions: { report: o.realtime, params: p.gate } });
  const low = bq('lowshelf', p.eq.lowFreq, 1, p.eq.lowGain);
  const mud = bq('peaking', p.eq.mudFreq, 1.2, p.eq.mudGain);
  const pres = bq('peaking', p.eq.presenceFreq, 0.9, p.eq.presenceGain);
  const air = bq('highshelf', p.eq.airFreq, 1, p.eq.airGain);
  const harsh = new AudioWorkletNode(ctx, 'dynamic-band', {
    ...mono,
    processorOptions: { mode: 'harsh', report: o.realtime, params: { amount: p.enhance.harshAmount, freq: p.enhance.harshFreq } },
  });
  const comp = new DynamicsCompressorNode(ctx);
  const makeup = gain();
  const deess = new AudioWorkletNode(ctx, 'dynamic-band', {
    ...mono,
    processorOptions: { mode: 'deess', report: o.realtime, params: { amount: p.deess.amount, freq: p.deess.freq, enabled: p.deess.enabled } },
  });
  // saturation: parallel (dry + tanh-shaped wet), 4x oversampled to avoid aliasing
  const satDry = gain();
  const satWet = gain(0);
  const shaper = new WaveShaperNode(ctx, { curve: saturationCurve(p.saturation.drive), oversample: '4x' });
  const satSum = gain();
  const vocalFader = gain();
  const vocalPan = new StereoPannerNode(ctx);
  const vocalBus = gain();
  vocalIn.connect(hpf).connect(gate).connect(low).connect(mud).connect(pres).connect(air).connect(harsh).connect(comp).connect(makeup).connect(deess);
  deess.connect(satDry).connect(satSum);
  deess.connect(shaper).connect(satWet).connect(satSum);
  satSum.connect(vocalFader).connect(vocalPan).connect(vocalBus);

  // doubler: two short, slowly modulated delays panned hard left/right
  const dblSend = gain(0);
  const dblHp = bq('highpass', 160, BUTTERWORTH_DB);
  vocalFader.connect(dblSend).connect(dblHp);
  const doubles = [
    { base: 0.013, rate: 0.37, pan: -1 },
    { base: 0.021, rate: 0.29, pan: 1 },
  ].map(({ base, rate, pan }) => {
    const d = new DelayNode(ctx, { maxDelayTime: 0.1, delayTime: base });
    const lfo = new OscillatorNode(ctx, { frequency: rate });
    const depth = gain(0.0015);
    lfo.connect(depth).connect(d.delayTime);
    lfo.start(0);
    const pn = new StereoPannerNode(ctx, { pan });
    dblHp.connect(d).connect(pn).connect(vocalBus);
    return { d, depth, base };
  });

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
  const mLowMid = bq('peaking', p.master.lowMidFreq, 1);
  const mHighMid = bq('peaking', p.master.highMidFreq, 1);
  const mHigh = bq('highshelf', 9000);
  mixBus.connect(mLow).connect(mLowMid).connect(mHighMid).connect(mHigh);

  // 3-band multiband compressor with Linkwitz-Riley 4th-order crossovers (flat magnitude sum).
  const lr4 = (type: 'lowpass' | 'highpass', f: number) => {
    const a = bq(type, f, BUTTERWORTH_DB);
    const b = bq(type, f, BUTTERWORTH_DB);
    a.connect(b);
    return { input: a, output: b, nodes: [a, b] };
  };
  const lowLP = lr4('lowpass', p.multiband.lowX);
  const lowAP = bq('allpass', p.multiband.highX, Math.SQRT1_2); // phase-match the low band to the mid/high split
  const restHP = lr4('highpass', p.multiband.lowX);
  const midLP = lr4('lowpass', p.multiband.highX);
  const highHP = lr4('highpass', p.multiband.highX);
  const mbComps = [0, 1, 2].map(() => new DynamicsCompressorNode(ctx, { knee: 6 }));
  const mbSum = gain();
  const mbDry = gain(); // true bypass when the multiband is off
  const mbOut = gain();
  mbSum.connect(mbOut);
  mHigh.connect(mbDry).connect(mbOut);
  mHigh.connect(lowLP.input);
  lowLP.output.connect(lowAP).connect(mbComps[0]).connect(mbSum);
  mHigh.connect(restHP.input);
  restHP.output.connect(midLP.input);
  restHP.output.connect(highHP.input);
  midLP.output.connect(mbComps[1]).connect(mbSum);
  highHP.output.connect(mbComps[2]).connect(mbSum);

  const glue = new DynamicsCompressorNode(ctx);
  const glueMakeup = gain();
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
  const merge = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  const ll = gain();
  const lr = gain();
  const rl = gain();
  const rr = gain();
  const glueDry = gain(); // true bypass when glue is 0
  mbOut.connect(glue).connect(glueMakeup).connect(split);
  mbOut.connect(glueDry).connect(split);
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

  // ---------- reference track ----------
  const refIn = gain();
  const refTrim = gain();
  const refOut = gain(0);
  refIn.connect(refTrim).connect(refOut).connect(output);

  const set = (param: AudioParam, v: number) => {
    if (!Number.isFinite(v)) return;
    if (o.realtime && ctx instanceof AudioContext) param.setTargetAtTime(v, ctx.currentTime, 0.015);
    else param.value = v;
  };
  let lastDrive = p.saturation.drive;

  const update = (p: SessionParams, opt: GraphOptions) => {
    const anySolo = p.vocal.solo || p.beat.solo;
    const vocalOn = !p.vocal.mute && (!anySolo || p.vocal.solo);
    const beatOn = !p.beat.mute && (!anySolo || p.beat.solo);

    set(hpf.frequency, p.eq.lowCut);
    gate.port.postMessage({ ...p.gate });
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

    const sat = p.saturation;
    if (sat.drive !== lastDrive) {
      shaper.curve = saturationCurve(sat.drive);
      lastDrive = sat.drive;
    }
    const wet = sat.drive > 0 ? sat.mix : 0;
    set(satWet.gain, wet);
    set(satDry.gain, 1 - wet * 0.5);

    set(vocalFader.gain, vocalOn ? dbToGain(p.vocal.gain) : 0);
    set(vocalPan.pan, p.vocal.pan);
    set(dblSend.gain, p.doubler.mix * 0.7);
    for (const d of doubles) {
      set(d.d.delayTime, d.base * (0.6 + p.doubler.spread * 0.8));
      set(d.depth.gain, 0.0004 + p.doubler.spread * 0.0022);
    }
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
    set(mLowMid.frequency, m.lowMidFreq);
    set(mLowMid.gain, m.enabled ? m.lowMidGain : 0);
    set(mHighMid.frequency, m.highMidFreq);
    set(mHighMid.gain, m.enabled ? m.highMidGain : 0);
    set(mHigh.gain, m.enabled ? m.highTone : 0);

    const mb = p.multiband;
    const mbOn = m.enabled && mb.enabled;
    for (const n of lowLP.nodes) set(n.frequency, mb.lowX);
    for (const n of restHP.nodes) set(n.frequency, mb.lowX);
    for (const n of [...midLP.nodes, ...highHP.nodes]) set(n.frequency, mb.highX);
    set(lowAP.frequency, mb.highX);
    const bandTimes = [
      [0.03, 0.25],
      [0.012, 0.15],
      [0.004, 0.08],
    ];
    set(mbSum.gain, mbOn ? 1 : 0);
    set(mbDry.gain, mbOn ? 0 : 1);
    [mb.lowThr, mb.midThr, mb.highThr].forEach((thr, i) => {
      set(mbComps[i].threshold, mbOn ? thr : 0);
      set(mbComps[i].ratio, mbOn ? mb.ratio : 1);
      set(mbComps[i].attack, bandTimes[i][0]);
      set(mbComps[i].release, bandTimes[i][1]);
    });

    const thr = -6 - m.glue * 14;
    const ratio = 1.5 + m.glue * 1.5;
    set(glue.threshold, m.enabled && m.glue > 0 ? thr : 0);
    set(glue.ratio, m.enabled && m.glue > 0 ? ratio : 1);
    set(glue.knee, 8);
    set(glue.attack, 0.03);
    set(glue.release, 0.25);
    const glueOn = m.enabled && m.glue > 0;
    set(glueMakeup.gain, glueOn ? dbToGain(-thr * (1 - 1 / ratio) * 0.25) : 0);
    set(glueDry.gain, glueOn ? 0 : 1);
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
    set(refTrim.gain, dbToGain(opt.referenceTrimDb));
    set(processedOut.gain, opt.ab === 'processed' ? 1 : 0);
    set(originalOut.gain, opt.ab === 'original' ? 1 : 0);
    set(refOut.gain, opt.ab === 'reference' ? 1 : 0);
  };
  update(p, o);

  return {
    vocalIn,
    rawVocalIn,
    beatIn,
    refIn,
    output,
    vocalPost: satSum,
    compressor: comp,
    glue,
    mbComps,
    harsh,
    deess,
    gate,
    limiter,
    update,
    setImpulse: (buf) => {
      convolver.buffer = buf;
    },
  };
}
