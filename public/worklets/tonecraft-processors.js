/* ToneCraft AudioWorklet processors.
 * These run on the audio rendering thread, in both the real-time AudioContext (live preview)
 * and the OfflineAudioContext (export), so preview and export are bit-for-bit the same.
 *
 *  - dynamic-band : split-band de-esser and dynamic "harshness" (resonance) suppressor
 *  - tp-limiter   : look-ahead, true-peak-aware (4x oversampled detection) brickwall limiter
 *  - gate         : downward expander / noise gate with hold and hysteresis
 *  - recorder     : sample-accurate capture of the microphone input (lossless 32-bit float)
 */

const dbToLin = (db) => Math.pow(10, db / 20);
const linToDb = (g) => 20 * Math.log10(Math.max(g, 1e-9));
const coef = (ms, fs) => Math.exp(-1 / (Math.max(ms, 0.01) * 0.001 * fs));

function rbj(type, fs, f, q) {
  const w = (2 * Math.PI * Math.min(f, fs * 0.45)) / fs;
  const c = Math.cos(w);
  const al = Math.sin(w) / (2 * q);
  const a0 = 1 + al;
  if (type === 'hp') return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - al) / a0];
  // band-pass, constant 0 dB peak gain
  return [al / a0, 0, -al / a0, (-2 * c) / a0, (1 - al) / a0];
}

class DynamicBand extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.mode = o.mode || 'deess';
    this.p = { enabled: true, amount: 0.5, freq: this.mode === 'deess' ? 5500 : 3200, ...o.params };
    this.report = !!o.report;
    this.z = []; // per-channel filter state
    this.envBand = 0;
    this.envFull = 0;
    this.gr = 0; // current reduction in dB (positive)
    this.blocks = 0;
    this.maxGr = 0;
    this.port.onmessage = (e) => {
      Object.assign(this.p, e.data);
      this.updateCoefs();
    };
    this.updateCoefs();
  }

  updateCoefs() {
    this.c = this.mode === 'deess' ? rbj('hp', sampleRate, this.p.freq, 0.707) : rbj('bp', sampleRate, this.p.freq, 1.4);
    this.atk = coef(1, sampleRate);
    this.rel = coef(70, sampleRate);
    this.gAtk = coef(1.5, sampleRate);
    this.gRel = coef(60, sampleRate);
    const a = Math.max(0, Math.min(1, this.p.amount));
    if (this.mode === 'deess') {
      this.thr = -3 - a * 11; // band-to-full ratio threshold in dB
      this.slope = 0.85;
      this.maxRed = 3 + a * 11;
    } else {
      this.thr = -4 - a * 7;
      this.slope = 0.7;
      this.maxRed = 1.5 + a * 6;
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) {
      for (const ch of output) ch.fill(0);
      return true;
    }
    const nch = input.length;
    const len = input[0].length;
    while (this.z.length < nch) this.z.push([0, 0]);
    const [b0, b1, b2, a1, a2] = this.c;
    const enabled = this.p.enabled && this.p.amount > 0;
    let blockMax = 0;
    for (let i = 0; i < len; i++) {
      // detection on the channel average
      let full = 0;
      let band = 0;
      const bands = this.tmp || (this.tmp = new Float32Array(8));
      for (let c = 0; c < nch; c++) {
        const x = input[c][i];
        const z = this.z[c];
        const y = b0 * x + z[0];
        z[0] = b1 * x - a1 * y + z[1];
        z[1] = b2 * x - a2 * y;
        bands[c] = y;
        full += Math.abs(x);
        band += Math.abs(y);
      }
      full /= nch;
      band /= nch;
      this.envFull = full > this.envFull ? this.atk * this.envFull + (1 - this.atk) * full : this.rel * this.envFull + (1 - this.rel) * full;
      this.envBand = band > this.envBand ? this.atk * this.envBand + (1 - this.atk) * band : this.rel * this.envBand + (1 - this.rel) * band;
      let target = 0;
      if (enabled && this.envFull > 0.003) {
        const rel = linToDb(this.envBand / this.envFull);
        if (rel > this.thr) target = Math.min(this.maxRed, (rel - this.thr) * this.slope);
      }
      this.gr = target > this.gr ? this.gAtk * this.gr + (1 - this.gAtk) * target : this.gRel * this.gr + (1 - this.gRel) * target;
      if (this.gr > blockMax) blockMax = this.gr;
      const g = dbToLin(-this.gr);
      for (let c = 0; c < output.length; c++) {
        const ci = Math.min(c, nch - 1);
        const x = input[ci][i];
        // complementary split: x = (x - band) + band  →  (x - band) + g*band
        output[c][i] = x - bands[ci] * (1 - g);
      }
    }
    if (this.report) {
      this.maxGr = Math.max(this.maxGr, blockMax);
      if (++this.blocks >= 12) {
        this.port.postMessage({ gr: this.maxGr });
        this.blocks = 0;
        this.maxGr = 0;
      }
    }
    return true;
  }
}

// 4x polyphase interpolator (windowed sinc, 24 taps/phase) for inter-sample peak detection.
const OS = 4;
const TPP = 24;
const PHASES = (() => {
  const N = OS * TPP;
  const h = new Float64Array(N);
  const cn = (N - 1) / 2;
  for (let i = 0; i < N; i++) {
    const t = (i - cn) / OS;
    const s = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    h[i] = s * (0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (N - 1)));
  }
  const out = [];
  for (let p = 0; p < OS; p++) {
    const ph = new Float64Array(TPP);
    let sum = 0;
    for (let k = 0; k < TPP; k++) sum += ph[k] = h[k * OS + p];
    for (let k = 0; k < TPP; k++) ph[k] /= sum;
    out.push(ph);
  }
  return out;
})();
const DET_DELAY = TPP / 2; // detector group delay in samples

class TruePeakLimiter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.p = { enabled: true, ceiling: -1, release: 80, ...o.params };
    this.report = !!o.report;
    this.L = Math.round(sampleRate * 0.004); // 4 ms look-ahead window
    this.D = this.L - 1 + DET_DELAY; // total audio delay
    this.size = this.D + 1;
    this.delay = [new Float32Array(this.size), new Float32Array(this.size)];
    this.hist = [new Float64Array(TPP), new Float64Array(TPP)];
    this.hpos = 0;
    this.wpos = 0;
    // monotonic deque for sliding-window minimum of target gains
    this.dqV = new Float64Array(this.L + 1);
    this.dqI = new Float64Array(this.L + 1);
    this.dqHead = 0;
    this.dqLen = 0;
    this.n = 0;
    this.env = 1;
    this.box = new Float64Array(this.L).fill(1);
    this.boxSum = this.L;
    this.boxPos = 0;
    this.blocks = 0;
    this.minG = 1;
    this.port.onmessage = (e) => {
      Object.assign(this.p, e.data);
      this.relC = coef(this.p.release, sampleRate);
    };
    this.relC = coef(this.p.release, sampleRate);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const len = output[0].length;
    const ceil = dbToLin(this.p.ceiling - 0.15); // small safety margin for reconstruction-filter differences
    const L = this.L;
    const cap = L + 1;
    let blockMin = 1;
    for (let i = 0; i < len; i++) {
      // --- detection (true peak, delayed by DET_DELAY) ---
      let peak = 0;
      this.hpos = (this.hpos + 1) % TPP;
      for (let c = 0; c < 2; c++) {
        const src = input && input.length ? input[Math.min(c, input.length - 1)] : null;
        const x = src ? src[i] : 0;
        const h = this.hist[c];
        h[this.hpos] = x;
        for (let p = 0; p < OS; p++) {
          const ph = PHASES[p];
          let y = 0;
          for (let k = 0; k < TPP; k++) y += ph[k] * h[(this.hpos - k + TPP) % TPP];
          const a = Math.abs(y);
          if (a > peak) peak = a;
        }
        const raw = Math.abs(h[(this.hpos - DET_DELAY + TPP) % TPP]);
        if (raw > peak) peak = raw;
        this.delay[c][this.wpos] = x;
      }
      const target = this.p.enabled && peak > ceil ? ceil / peak : 1;
      // --- sliding window minimum over L samples ---
      const n = this.n++;
      while (this.dqLen > 0 && this.dqV[(this.dqHead + this.dqLen - 1) % cap] >= target) this.dqLen--;
      const tail = (this.dqHead + this.dqLen) % cap;
      this.dqV[tail] = target;
      this.dqI[tail] = n;
      this.dqLen++;
      while (this.dqI[this.dqHead] <= n - L) {
        this.dqHead = (this.dqHead + 1) % cap;
        this.dqLen--;
      }
      const wmin = this.dqV[this.dqHead];
      // --- release smoothing then box-car attack smoothing (guarantees no overshoot) ---
      this.env = wmin < this.env ? wmin : wmin + (this.env - wmin) * this.relC;
      this.boxSum += this.env - this.box[this.boxPos];
      this.box[this.boxPos] = this.env;
      this.boxPos = (this.boxPos + 1) % L;
      const g = Math.min(1, this.boxSum / L);
      if (g < blockMin) blockMin = g;
      // --- output delayed audio ---
      const rpos = (this.wpos - this.D + this.size) % this.size;
      for (let c = 0; c < output.length; c++) {
        let y = this.delay[Math.min(c, 1)][rpos] * g;
        // final safety clip at the ceiling (inactive in normal operation)
        if (this.p.enabled) y = y > ceil ? ceil : y < -ceil ? -ceil : y;
        output[c][i] = y;
      }
      this.wpos = (this.wpos + 1) % this.size;
    }
    if (this.report) {
      this.minG = Math.min(this.minG, blockMin);
      if (++this.blocks >= 12) {
        this.port.postMessage({ gr: -linToDb(this.minG) });
        this.blocks = 0;
        this.minG = 1;
      }
    }
    return true;
  }
}

// Downward expander / noise gate. Attenuates by up to `range` dB when the signal falls
// below the threshold; 3 dB hysteresis and a 40 ms hold prevent chattering on word tails.
class Gate extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.p = { enabled: false, threshold: -50, range: 18, attack: 2, release: 120, ...o.params };
    this.report = !!o.report;
    this.env = 0;
    this.g = 1;
    this.open = false;
    this.hold = 0;
    this.blocks = 0;
    this.maxRed = 0;
    this.port.onmessage = (e) => Object.assign(this.p, e.data);
  }
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) {
      for (const ch of output) ch.fill(0);
      return true;
    }
    const len = input[0].length;
    const p = this.p;
    const thrOpen = dbToLin(p.threshold);
    const thrClose = dbToLin(p.threshold - 3);
    const floor = dbToLin(-p.range);
    const envA = coef(0.5, sampleRate);
    const envR = coef(20, sampleRate);
    const atk = coef(p.attack, sampleRate);
    const rel = coef(p.release, sampleRate);
    const holdN = Math.round(0.04 * sampleRate);
    let blockMax = 0;
    for (let i = 0; i < len; i++) {
      let x = 0;
      for (let c = 0; c < input.length; c++) x = Math.max(x, Math.abs(input[c][i]));
      this.env = x > this.env ? envA * this.env + (1 - envA) * x : envR * this.env + (1 - envR) * x;
      if (this.env > thrOpen) {
        this.open = true;
        this.hold = holdN;
      } else if (this.env < thrClose) {
        if (this.hold > 0) this.hold--;
        else this.open = false;
      }
      const target = !p.enabled || this.open ? 1 : floor;
      this.g = target > this.g ? atk * this.g + (1 - atk) * target : rel * this.g + (1 - rel) * target;
      const red = -linToDb(this.g);
      if (red > blockMax) blockMax = red;
      for (let c = 0; c < output.length; c++) output[c][i] = input[Math.min(c, input.length - 1)][i] * this.g;
    }
    if (this.report) {
      this.maxRed = Math.max(this.maxRed, blockMax);
      if (++this.blocks >= 12) {
        this.port.postMessage({ gr: this.maxRed });
        this.blocks = 0;
        this.maxRed = 0;
      }
    }
    return true;
  }
}

// Records channel 0 of its input. Sends ~85 ms chunks to the main thread, stamped with the
// context frame of their first sample so recordings can be placed with sample accuracy.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.chunk = new Float32Array(4096);
    this.fill = 0;
    this.chunkStart = 0;
    this.port.onmessage = (e) => {
      if (e.data.cmd === 'start') {
        this.recording = true;
        this.fill = 0;
      } else if (e.data.cmd === 'stop') {
        this.flush();
        this.recording = false;
        this.port.postMessage({ done: true });
      }
    };
  }
  flush() {
    if (this.fill > 0) {
      this.port.postMessage({ frame: this.chunkStart, data: this.chunk.slice(0, this.fill) });
      this.fill = 0;
    }
  }
  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    let peak = 0;
    if (ch) {
      for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
      if (this.recording) {
        for (let i = 0; i < ch.length; i++) {
          if (this.fill === 0) this.chunkStart = currentFrame + i;
          this.chunk[this.fill++] = ch[i];
          if (this.fill === this.chunk.length) this.flush();
        }
      }
    }
    this.peakAcc = Math.max(this.peakAcc || 0, peak);
    if ((currentFrame / 128) % 8 === 0) {
      this.port.postMessage({ peak: this.peakAcc });
      this.peakAcc = 0;
    }
    for (const o of outputs[0]) o.fill(0);
    return true;
  }
}

registerProcessor('gate', Gate);
registerProcessor('recorder', Recorder);
registerProcessor('dynamic-band', DynamicBand);
registerProcessor('tp-limiter', TruePeakLimiter);
