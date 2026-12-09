class DelayLine {
  constructor(maxDelay) {
    let size = 1;
    while (size <= maxDelay) size <<= 1;
    this.buf = new Float32Array(size);
    this.mask = size - 1;
    this.offset = size - maxDelay;
    this.taps = {};
  }

  setTap(name, delay) {
    this.taps[name] = this.mask + 1 - delay;
  }

  write(t, v) {
    this.buf[t & this.mask] = v;
  }

  read(t) {
    return this.buf[(t + this.offset) & this.mask];
  }

  readTapAt(t, off) {
    return off !== undefined ? this.buf[(t + off) & this.mask] : 0;
  }

  readFrac(t, offset) {
    const pos = t + offset;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = this.buf[i0 & this.mask];
    const b = this.buf[(i0 + 1) & this.mask];
    return a + (b - a) * frac;
  }
}

const INPUT_DIFF_MS = [4.771345, 3.595309, 12.734787, 9.307483]; // 142, 107, 379, 277
const MOD_DELAY_MS = [22.579886, 30.509727]; // 672, 908
const PRE_DAMP_MS = [149.625349, 141.695508]; // 4453, 4217
const PRE_DAMP_TAPS_MS = [
  [8.937872, 99.929438, 66.866033], // 266, 2974, 1990
  [11.861161, 121.870905, 70.931756], // 353, 3627, 2111
];
const DECAY_DIFF2_MS = [60.481839, 89.244313]; // 1800, 2656
const DECAY_DIFF2_TAPS_MS = [
  [6.283391, 41.262054], // 187, 1228
  [11.256342, 64.278754], // 335, 1913
];
const POST_DAMP_MS = [124.9958, 106.280031]; // 3720, 3163
const POST_DAMP_TAPS_MS = [
  [35.818689, 89.81553], // 1066, 2673
  [4.065724, 67.067639], // 121, 1996
];

class DattorroReverbProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.port.onmessage = (e) => this.handleMessage(e.data);
    this.allocate();
    this.init();
  }

  handleMessage(data) {
    if (data.type === 'reset') {
      this.softReset();
      return;
    }
    if (data.type === 'setParams') {
      const p = data.params || {};
      if (Number.isFinite(p.preDelay)) this.predelay = this.clamp(p.preDelay, 0, 0.99);
      if (Number.isFinite(p.preFilter)) this.preFilterAmt = this.clamp(p.preFilter, 0, 0.99);
      if (Number.isFinite(p.inputDiff1)) this.inputDiff1Amt = this.clamp(p.inputDiff1, 0, 0.99);
      if (Number.isFinite(p.inputDiff2)) this.inputDiff2Amt = this.clamp(p.inputDiff2, 0, 0.99);
      if (Number.isFinite(p.decayDiff1)) this.decayDiff1Amt = this.clamp(p.decayDiff1, 0, 0.99);
      if (Number.isFinite(p.decay)) {
        this.decayAmt = Math.min(0.95, Math.max(0, p.decay));
        this.decayDiff2Amt = Math.min(Math.max(this.decayAmt + 0.15, 0.25), 0.50);
      }
      if (Number.isFinite(p.damping)) this.dampingAmt = this.clamp(p.damping, 0, 0.99);
      if (Number.isFinite(p.wetGain)) {
        const wasDry = this.wetGain === 0 && this.wetTarget === 0;
        this.wetTarget = this.clamp(p.wetGain, 0, 4);
        if (wasDry && this.wetTarget > 0) this.queuePriming();
        if (this.wetTarget === 0) { this.primeBuf = null; this.primeIdx = 0; }
      }
    }
  }

  np2(x) {
    let s = 1;
    while (s < x) s <<= 1;
    return s;
  }

  clamp(x, lo, hi) {
    return Math.min(hi, Math.max(lo, x));
  }

  msToSamples(ms) {
    return Math.round((ms * this.sr) / 1000);
  }

  allpassLine(ms) {
    const delay = this.msToSamples(ms);
    const size = this.np2(delay);
    return { buf: new Float32Array(size), mask: size - 1, off: size - delay };
  }

  modDelay(ms) {
    const delay = this.msToSamples(ms);
    const dl = new DelayLine(delay + this.modDepth);
    dl.base = dl.buf.length - delay;
    return dl;
  }

  allocate() {
    this.sr = sampleRate;
    this.modDepth = 8;
    this.lfoInc = 44100 / (2048 * this.sr);
    const hpfFc = (-Math.log(1 - 0.025) * 44100) / (2 * Math.PI);
    const lpfFc = (-Math.log(1 - 0.5) * 44100) / (2 * Math.PI);
    this.hpfCoeff = 1 - Math.exp((-2 * Math.PI * hpfFc) / this.sr);
    this.lpfCoeff = 1 - Math.exp((-2 * Math.PI * lpfFc) / this.sr);
    this.damping = [0, 0];
    this.wetLpf = [0, 0];
    this.preBuf = new Float32Array(Math.ceil(sampleRate * 0.1));
    this.histBuf = new Float32Array(Math.ceil(sampleRate));
    this.inDiff = INPUT_DIFF_MS.map((ms) => this.allpassLine(ms));
    this.modDelay1 = this.modDelay(MOD_DELAY_MS[0]);
    this.modDelay2 = this.modDelay(MOD_DELAY_MS[1]);

    this.preDampDL = [new DelayLine(this.msToSamples(PRE_DAMP_MS[0])), new DelayLine(this.msToSamples(PRE_DAMP_MS[1]))];
    this.preDampDL[0].setTap('out1', this.msToSamples(PRE_DAMP_TAPS_MS[0][0]));
    this.preDampDL[0].setTap('out2', this.msToSamples(PRE_DAMP_TAPS_MS[0][1]));
    this.preDampDL[0].setTap('out3', this.msToSamples(PRE_DAMP_TAPS_MS[0][2]));
    this.preDampDL[1].setTap('out1', this.msToSamples(PRE_DAMP_TAPS_MS[1][0]));
    this.preDampDL[1].setTap('out2', this.msToSamples(PRE_DAMP_TAPS_MS[1][1]));
    this.preDampDL[1].setTap('out3', this.msToSamples(PRE_DAMP_TAPS_MS[1][2]));

    this.decayDiff2 = [new DelayLine(this.msToSamples(DECAY_DIFF2_MS[0])), new DelayLine(this.msToSamples(DECAY_DIFF2_MS[1]))];
    this.decayDiff2[0].setTap('out1', this.msToSamples(DECAY_DIFF2_TAPS_MS[0][0]));
    this.decayDiff2[0].setTap('out2', this.msToSamples(DECAY_DIFF2_TAPS_MS[0][1]));
    this.decayDiff2[1].setTap('out1', this.msToSamples(DECAY_DIFF2_TAPS_MS[1][0]));
    this.decayDiff2[1].setTap('out2', this.msToSamples(DECAY_DIFF2_TAPS_MS[1][1]));

    this.postDampDL = [new DelayLine(this.msToSamples(POST_DAMP_MS[0])), new DelayLine(this.msToSamples(POST_DAMP_MS[1]))];
    this.postDampDL[0].setTap('out1', this.msToSamples(POST_DAMP_TAPS_MS[0][0]));
    this.postDampDL[0].setTap('out2', this.msToSamples(POST_DAMP_TAPS_MS[0][1]));
    this.postDampDL[1].setTap('out1', this.msToSamples(POST_DAMP_TAPS_MS[1][0]));
    this.postDampDL[1].setTap('out2', this.msToSamples(POST_DAMP_TAPS_MS[1][1]));
  }

  clearTank() {
    this.preBuf.fill(0);
    this.histBuf.fill(0);
    for (const d of this.inDiff) d.buf.fill(0);
    this.modDelay1.buf.fill(0);
    this.modDelay2.buf.fill(0);
    for (const dl of this.preDampDL) dl.buf.fill(0);
    for (const dl of this.decayDiff2) dl.buf.fill(0);
    for (const dl of this.postDampDL) dl.buf.fill(0);
    this.preIdx = 0;
    this.histIdx = 0;
    this.histFilled = false;
    this.primeBuf = null;
    this.primeIdx = 0;
    this.modPhase = 0;
    this.modDir = 1;
    this.preFilter = 0;
    this.damping[0] = 0;
    this.damping[1] = 0;
    this.hpf = 0;
    this.wetLpf[0] = 0;
    this.wetLpf[1] = 0;
  }

  softReset() {
    this.resetTotal = Math.max(1, Math.ceil(0.008 * this.sr));
    this.resetCountdown = this.resetTotal;
  }

  init() {
    this.t = 0;
    this.predelay = 0.1;
    this.preFilterAmt = 0.85;
    this.inputDiff1Amt = 0.75;
    this.inputDiff2Amt = 0.625;
    this.decayDiff1Amt = 0.70;
    this.decayAmt = 0.75;
    this.decayDiff2Amt = 0.50;
    this.dampingAmt = 0.95;
    this.wetGain = 0;
    this.wetTarget = 0;
    this.wasDry = true;
    this.flushCount = 0;
    this.resetTotal = 0;
    this.resetCountdown = 0;
    this.clearTank();
  }

  allpassAp(buf, mask, off, gain, x) {
    const idx = this.t & mask;
    const delayed = buf[(this.t + off) & mask];
    const temp = x - gain * delayed;
    buf[idx] = temp;
    return delayed + gain * temp;
  }

  allpassDL(dl, gain, x) {
    const delayed = dl.read(this.t);
    const temp = x - gain * delayed;
    dl.write(this.t, temp);
    return delayed + gain * temp;
  }

  allpassMod(dl, gain, x) {
    const delayed = dl.readFrac(this.t, dl.offset);
    const temp = x - gain * delayed;
    dl.write(this.t, temp);
    return delayed + gain * temp;
  }

  flushDenormals() {
    const flushBuf = (buf) => {
      for (let i = 0; i < buf.length; i++) {
        if (Math.abs(buf[i]) < 1e-20) buf[i] = 0;
      }
    };
    flushBuf(this.preBuf);
    for (const d of this.inDiff) flushBuf(d.buf);
    flushBuf(this.modDelay1.buf);
    flushBuf(this.modDelay2.buf);
    for (const dl of this.preDampDL) flushBuf(dl.buf);
    for (const dl of this.decayDiff2) flushBuf(dl.buf);
    for (const dl of this.postDampDL) flushBuf(dl.buf);
    if (Math.abs(this.preFilter) < 1e-20) this.preFilter = 0;
    if (Math.abs(this.hpf) < 1e-20) this.hpf = 0;
    for (let c = 0; c < 2; c++) {
      if (Math.abs(this.damping[c]) < 1e-20) this.damping[c] = 0;
      if (Math.abs(this.wetLpf[c]) < 1e-20) this.wetLpf[c] = 0;
    }
  }

  queuePriming() {
    const len = this.histBuf.length;
    const count = this.histFilled ? len : this.histIdx;
    if (count === 0) return;
    const first = this.histFilled ? this.histIdx : 0;
    let live = false;
    for (let i = 0; i < count; i++) {
      if (this.histBuf[(first + i) % len] !== 0) {
        live = true;
        break;
      }
    }
    if (!live) return;
    this.primeBuf = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      this.primeBuf[k] = this.histBuf[(first + k) % len];
    }
    this.primeIdx = 0;
  }

  stepPriming() {
    if (!this.primeBuf) return;
    const budget = 512;
    let used = 0;
    while (used < budget && this.primeIdx < this.primeBuf.length) {
      this.tankSample(this.primeBuf[this.primeIdx]);
      this.primeIdx += 1;
      this.t += 1;
      used += 1;
    }
    if (this.primeIdx >= this.primeBuf.length) {
      this.primeBuf = null;
      this.primeIdx = 0;
    }
  }

  inputSample(L, R, i, pdFloat) {
    this.preBuf[this.preIdx] = L && R ? (L[i] + R[i]) * 0.5 : 0;
    this.preIdx = (this.preIdx + 1) % this.preBuf.length;
    let rPos = this.preIdx - pdFloat;
    if (rPos < 0) rPos += this.preBuf.length;
    const r0 = Math.floor(rPos);
    const rFrac = rPos - r0;
    const rA = this.preBuf[r0 % this.preBuf.length];
    const rB = this.preBuf[(r0 + 1) % this.preBuf.length];
    const x = rA + (rB - rA) * rFrac;
    this.histBuf[this.histIdx] = x;
    this.histIdx = (this.histIdx + 1) % this.histBuf.length;
    if (this.histIdx === 0) this.histFilled = true;
    return x;
  }

  tankSample(x) {
    this.preFilter += (x - this.preFilter) * this.preFilterAmt;
    x = this.preFilter;

    this.hpf += this.hpfCoeff * (x - this.hpf);
    x = x - this.hpf;

    for (let j = 0; j < 4; j++) {
      const d = this.inDiff[j];
      const g = j < 2 ? this.inputDiff1Amt : this.inputDiff2Amt;
      x = this.allpassAp(d.buf, d.mask, d.off, g, x);
    }

    this.modPhase += this.modDir * this.lfoInc;
    if (this.modPhase >= this.modDepth) {
      this.modPhase = this.modDepth;
      this.modDir = -1;
    } else if (this.modPhase <= -this.modDepth) {
      this.modPhase = -this.modDepth;
      this.modDir = 1;
    }
    this.modDelay1.offset = this.modDelay1.base + this.modPhase;
    this.modDelay2.offset = this.modDelay2.base + this.modPhase;

    let x1 = x + this.postDampDL[1].read(this.t) * this.decayAmt;
    x1 = this.allpassMod(this.modDelay1, -this.decayDiff1Amt, x1);
    this.preDampDL[0].write(this.t, x1);
    x1 = this.preDampDL[0].read(this.t);
    this.damping[0] += (x1 - this.damping[0]) * this.dampingAmt;
    x1 = this.damping[0];
    x1 *= this.decayAmt;
    x1 = this.allpassDL(this.decayDiff2[0], this.decayDiff2Amt, x1);
    this.postDampDL[0].write(this.t, x1);

    let x2 = x + this.postDampDL[0].read(this.t) * this.decayAmt;
    x2 = this.allpassMod(this.modDelay2, -this.decayDiff1Amt, x2);
    this.preDampDL[1].write(this.t, x2);
    x2 = this.preDampDL[1].read(this.t);
    this.damping[1] += (x2 - this.damping[1]) * this.dampingAmt;
    x2 = this.damping[1];
    x2 *= this.decayAmt;
    x2 = this.allpassDL(this.decayDiff2[1], this.decayDiff2Amt, x2);
    this.postDampDL[1].write(this.t, x2);
  }

  process(inputs, outputs) {
    const inp = inputs[0];
    const out = outputs[0];
    if (!out || !out.length || !out[0]) return true;

    const hasInput = Boolean(inp && inp.length && inp[0] && inp[0].length);
    const L = hasInput ? inp[0] : null;
    const R = hasInput ? (inp.length > 1 ? inp[1] : inp[0]) : null;
    const outL = out[0];
    const n = outL.length;
    const outR = out.length > 1 ? out[1] : out[0];
    const sr = this.sr;
    const wetAlpha = 1 - Math.exp(-1 / (0.005 * sr));
    const pdFloat = Math.min(this.preBuf.length - 1, Math.max(0, this.predelay * sr * 0.1));
    const lpfCoeff = this.lpfCoeff;
    const dry = this.wetGain === 0 && this.wetTarget === 0;

    this.flushCount += 1;
    if (!dry) {
      if (this.flushCount % 64 === 0) this.flushDenormals();
    } else if (!this.wasDry) {
      this.flushDenormals();
    }
    this.wasDry = dry;

    if (dry) {
      for (let i = 0; i < n; i++) {
        this.inputSample(L, R, i, pdFloat);
        outL[i] = 0;
        outR[i] = 0;
        if (this.resetCountdown > 0) {
          this.resetCountdown -= 1;
          if (this.resetCountdown === 0) this.clearTank();
        }
      }
      return true;
    }

    const p0 = this.preDampDL[0].taps;
    const p1 = this.preDampDL[1].taps;
    const d0 = this.decayDiff2[0].taps;
    const d1 = this.decayDiff2[1].taps;
    const o0 = this.postDampDL[0].taps;
    const o1 = this.postDampDL[1].taps;
    const p0o1 = p0.out1;
    const p0o2 = p0.out2;
    const p0o3 = p0.out3;
    const p1o1 = p1.out1;
    const p1o2 = p1.out2;
    const p1o3 = p1.out3;
    const d0o1 = d0.out1;
    const d0o2 = d0.out2;
    const d1o1 = d1.out1;
    const d1o2 = d1.out2;
    const o0o1 = o0.out1;
    const o0o2 = o0.out2;
    const o1o1 = o1.out1;
    const o1o2 = o1.out2;
    const preDamp0 = this.preDampDL[0];
    const preDamp1 = this.preDampDL[1];
    const decay2_0 = this.decayDiff2[0];
    const decay2_1 = this.decayDiff2[1];
    const postDamp0 = this.postDampDL[0];
    const postDamp1 = this.postDampDL[1];

    this.stepPriming();

    for (let i = 0; i < n; i++) {
      const x = this.inputSample(L, R, i, pdFloat);

      this.tankSample(x);
      this.wetGain += (this.wetTarget - this.wetGain) * wetAlpha;
      if (Math.abs(this.wetGain) < 1e-6) this.wetGain = 0;

      const wL = (preDamp1.readTapAt(this.t, p1o1)
            + preDamp1.readTapAt(this.t, p1o2)
            - decay2_1.readTapAt(this.t, d1o2)
            + postDamp1.readTapAt(this.t, o1o2)
            - preDamp0.readTapAt(this.t, p0o3)
            - decay2_0.readTapAt(this.t, d0o1)
            + postDamp0.readTapAt(this.t, o0o1));
      const wR = (preDamp0.readTapAt(this.t, p0o1)
            + preDamp0.readTapAt(this.t, p0o2)
            - decay2_0.readTapAt(this.t, d0o2)
            + postDamp0.readTapAt(this.t, o0o2)
            - preDamp1.readTapAt(this.t, p1o3)
            - decay2_1.readTapAt(this.t, d1o1)
            + postDamp1.readTapAt(this.t, o1o1));

      this.wetLpf[0] += lpfCoeff * (wL - this.wetLpf[0]);
      this.wetLpf[1] += lpfCoeff * (wR - this.wetLpf[1]);

      let l = Math.tanh(0.55 * this.wetGain * this.wetLpf[0]);
      let r = Math.tanh(0.55 * this.wetGain * this.wetLpf[1]);
      if (this.resetCountdown > 0) {
        const scale = this.resetCountdown / this.resetTotal;
        l *= scale;
        r *= scale;
        this.resetCountdown -= 1;
        if (this.resetCountdown === 0) this.clearTank();
      }
      outL[i] = l;
      outR[i] = r;
      this.t++;
    }

    return true;
  }
}

registerProcessor('dattorro-reverb', DattorroReverbProcessor);
