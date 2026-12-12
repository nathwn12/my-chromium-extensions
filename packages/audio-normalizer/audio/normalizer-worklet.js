
const LOUDNESS_OFFSET = -0.691;
const TARGET_LUFS_DEFAULT = -16;
const TARGET_LUFS_MIN = -23;
const TARGET_LUFS_MAX = -11;
const CEILING_DB_MIN = -6;
const CEILING_DB_MAX = -0.5;
const ABS_GATE_LUFS = -70;
const ABS_GATE_ENERGY = Math.pow(10, (ABS_GATE_LUFS + 0.691) / 10);
const REL_GATE_FACTOR = Math.pow(10, -10 / 10);

const MAX_BOOST_DB = 30;
const MAX_CUT_DB = 20;

const RISE_SLEW_DB_PER_SECOND = 20;
const UP_TC_SECONDS = 3.0;
const DOWN_TC_SECONDS = 0.6;
const FAST_ONSET_SECONDS = 0.05;
const FAST_ONSET_TC_SECONDS = 0.08;

const CEILING_DB = -1;
const CEILING_LINEAR = Math.pow(10, CEILING_DB / 20);
const TP_DETECTOR_MARGIN_DB = 1.0;
const TP_DETECTOR_GUARD_DB = 0.7;

const LOOKAHEAD_SECONDS = 0.005;
const LIMITER_ATTACK_SECONDS = 0.002;
const LIMITER_FLAT_SAMPLES = 64;
const LIMITER_RELEASE_SECONDS = 0.1;

const AGC_BAND_DB = 2.5;
const AGC_BOOST_CAP_DB = 6;
const AGC_ATTACK_TC_SECONDS = 0.003; // 3 ms conventional program-AGC attack: follows a level rise before it is audible
const AGC_RELEASE_TC_SECONDS = 0.25; // 250 ms conventional program-AGC release: recovers without audible pumping
const AGC_SLEW_DB_PER_QUANTUM = 0.05; // hard per-quantum ceiling that the attack constant alone cannot guarantee at high sample rates
const AGC_SILENCE_FLOOR_LUFS = -70;
const SLOW_LOCK_LO_DB = 6;
const SLOW_LOCK_HI_DB = 15;

const WARM_SECONDS = 0;
const SLOW_WINDOW_SECONDS = 30;
const SLOW_WINDOW_BLOCKS = SLOW_WINDOW_SECONDS * 10;
const MAX_BLOCKS = 50000;
const METER_EVERY_QUANTA = 12;
const MIN_GAIN_DB = -12;
const MAX_GAIN_DB = 12;

function dbToGain(db) { return Math.pow(10, db / 20); }
function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}
function clampTargetLufsDb(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return TARGET_LUFS_DEFAULT;
  return Math.max(TARGET_LUFS_MIN, Math.min(TARGET_LUFS_MAX, Math.round(n)));
}
function clampCeilingDbValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return CEILING_DB;
  return Math.max(CEILING_DB_MIN, Math.min(CEILING_DB_MAX, Math.round(n * 2) / 2));
}
function energyToLoudness(energy) {
  if (!(energy > 0)) return -Infinity;
  return 10 * Math.log10(energy) + LOUDNESS_OFFSET;
}
function channelWeight(index, total) {
  if (total <= 1) return 1;
  if (total === 2) return 1;
  if (total === 3) return 1;
  if (total === 4) return index < 2 ? 1 : 1.41;
  if (total === 5) return index < 3 ? 1 : 1.41;
  if (index === 3) return 0;
  if (index === 4 || index === 5) return 1.41;
  return index < 3 ? 1 : 0;
}

function initKCoeffs(sr) {
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / sr);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  const pb0 = (Vh + Vb * K / Q + K * K) / a0;
  const pb1 = 2 * (K * K - Vh) / a0;
  const pb2 = (Vh - Vb * K / Q + K * K) / a0;
  const pa1 = 2 * (K * K - 1) / a0;
  const pa2 = (1 - K / Q + K * K) / a0;

  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan(Math.PI * f0 / sr);
  const denom = 1 + K / Q + K * K;
  const ra1 = 2 * (K * K - 1) / denom;
  const ra2 = (1 - K / Q + K * K) / denom;

  return {
    b0: pb0,
    b1: pb0 * -2 + pb1,
    b2: pb0 + pb1 * -2 + pb2,
    b3: pb1 + pb2 * -2,
    b4: pb2,
    a1: ra1 + pa1,
    a2: ra2 + pa1 * ra1 + pa2,
    a3: pa1 * ra2 + pa2 * ra1,
    a4: pa2 * ra2
  };
}

function besselI0(x) {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 40; k++) {
    term *= (x * x) / (4 * k * k);
    sum += term;
    if (term < 1e-15) break;
  }
  return sum;
}
function buildInterpPhases() {
  const taps = 97;
  const factor = 4;
  const beta = 6.0;
  const half = (taps - 1) / 2;
  const denom = besselI0(beta);
  const phasesC = [[], [], [], []];
  const phasesI = [[], [], [], []];
  for (let j = 0; j < taps; j++) {
    const m = j - half;
    let c = 1;
    if (m > 0.000001 || m < -0.000001) {
      c = Math.sin(m * Math.PI / factor) / (m * Math.PI / factor);
    }
    const r = (2 * j) / (taps - 1) - 1;
    c = c * besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / denom;
    if (c > 0.000001 || c < -0.000001) {
      const f = j % factor;
      phasesC[f].push(c);
      phasesI[f].push(Math.floor(j / factor));
    }
  }
  return { c: phasesC, idx: phasesI, delay: Math.floor(taps / factor) + 1 };
}

class LoudnessNormalizerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    this.sr = sr;

    const k = initKCoeffs(sr);
    this.kB0 = k.b0;
    this.kB1 = k.b1;
    this.kB2 = k.b2;
    this.kB3 = k.b3;
    this.kB4 = k.b4;
    this.kA1 = k.a1;
    this.kA2 = k.a2;
    this.kA3 = k.a3;
    this.kA4 = k.a4;

    let ch;
    this.filtV = [];
    for (ch = 0; ch < 6; ch++) this.filtV.push(new Float64Array(5));
    this.filtVLev = [];
    for (ch = 0; ch < 6; ch++) this.filtVLev.push(new Float64Array(5));

    this.samples100 = Math.floor((sr + 5) / 10);
    if (this.samples100 < 1) this.samples100 = 1;
    this.blockSize = this.samples100 * 4;
    this.shortWin = this.samples100 * 30;

    this.pRing = new Float64Array(this.shortWin);
    this.pIndex = 0;
    this.pCount = 0;
    this.sumShort = 0;
    this.sumBlock = 0;
    this.hopCounter = 0;

    this.blocks = new Float64Array(MAX_BLOCKS);
    this.blockWrite = 0;
    this.blockCount = 0;
    this.integratedEnergy = 0;
    this.integratedLufs = -Infinity;
    this.hasGated = false;
    this.meanAbsRaw = 0;
    this.sumBlocksAll = 0;

    this.pRingLev = new Float64Array(this.shortWin);
    this.sumShortLev = 0;
    this.sumBlockLev = 0;
    this.blocksLev = new Float64Array(SLOW_WINDOW_BLOCKS);
    this.blockSampleLev = new Float64Array(SLOW_WINDOW_BLOCKS);
    this.blockAgcDbLev = new Float64Array(SLOW_WINDOW_BLOCKS);
    this.slowWindowSamples = Math.max(1, Math.round(SLOW_WINDOW_SECONDS * sr));
    this.blockWriteLev = 0;
    this.blockCountLev = 0;
    this.integratedEnergyLev = 0;
    this.integratedLufsLev = -Infinity;
    this.hasGatedLev = false;

    this.fastWindow = Math.max(1, Math.round(FAST_ONSET_SECONDS * sr));
    this.fastRing = new Float64Array(this.fastWindow);
    this.fastIndex = 0;
    this.fastCount = 0;
    this.fastSum = 0;
    this.onsetCutDb = 0;

    this.delayFrames = Math.max(128, Math.round(sr * LOOKAHEAD_SECONDS));
    this.bufferLength = 1;
    while (this.bufferLength < this.delayFrames + 2048) this.bufferLength <<= 1;
    this.channelBuffers = [];
    for (ch = 0; ch < 6; ch++) this.channelBuffers.push(new Float32Array(this.bufferLength));
    this.limiterTargets = new Float32Array(this.bufferLength);
    this.limiterTargets.fill(1);
    this.writeIndex = 0;
    this.limiterAttackFrames = Math.max(1, Math.round(sr * LIMITER_ATTACK_SECONDS));
    this.limiterReleaseCoeff = Math.exp(-1 / (sr * LIMITER_RELEASE_SECONDS));
    this.currentLimiterGain = 1;

    const ph = buildInterpPhases();
    this.interpC = ph.c;
    this.interpI = ph.idx;
    this.interpDelay = ph.delay;
    this.interpZ = [];
    for (ch = 0; ch < 6; ch++) this.interpZ.push(new Float64Array(ph.delay));
    this.interpZi = 0;
    this.outInterpZ = [];
    for (ch = 0; ch < 6; ch++) this.outInterpZ.push(new Float64Array(ph.delay));
    this.outInterpZi = 0;
    this.inInterpZ = [];
    for (ch = 0; ch < 6; ch++) this.inInterpZ.push(new Float64Array(ph.delay));
    this.inInterpZi = 0;
    this.inputPeakTrack = 0;
    this.headroomLimitDb = Infinity;
    this.appliedTotalDb = 0;

    this.currentAgcDb = 0;

    this.targetLufsDb = TARGET_LUFS_DEFAULT;
    this.targetLufs = this.targetLufsDb;
    this.ceilingDb = CEILING_DB;
    this.ceilingDbActive = CEILING_DB;
    this.trimTargetDb = 0;
    this.trimCurrentDb = 0;
    this.mode = 'normalize';
    this.currentLoudnessDb = 0;
    this.totalFrames = 0;
    this.carriedIntegratedLufs = -Infinity;
    this.carriedBlockCount = 0;
    this.programCold = true;
    this.coldRise = true;
    this.warm = false;
    this.momentaryLufs = -Infinity;
    this.shortTermLufs = -Infinity;
    this.truePeakTrack = 0;
    this.appliedGainDb = 0;
    this.meterCounter = 0;
    this.lastAppliedResetGeneration = 0;
    this.metering = false;

    this.rawScratch = new Float64Array(6);
    this.preScratch = new Float64Array(6);
    this.outScratch = new Float64Array(6);

    this.telemetry = {
      integratedLufs: -Infinity,
      shortTermLufs: -Infinity,
      momentaryLufs: -Infinity,
      truePeakDb: -Infinity,
      appliedGainDb: 0,
      normGainDb: 0,
      userTrimDb: 0,
      targetLufs: this.targetLufsDb,
      ceilingDb: this.ceilingDb,
      mode: 'normalize',
      warm: false
    };
    this.meterMsg = {
      type: 'meter',
      integratedLufs: -Infinity,
      shortTermLufs: -Infinity,
      momentaryLufs: -Infinity,
      truePeakDb: -Infinity,
      appliedGainDb: 0,
      normGainDb: 0,
      userTrimDb: 0,
      targetLufs: this.targetLufsDb,
      ceilingDb: this.ceilingDb,
      mode: 'normalize',
      warm: false
    };

    const self = this;
    this.port.onmessage = function (event) {
      const data = event && event.data ? event.data : null;
      if (!data || typeof data.type !== 'string') return;
      if (data.type === 'set-gain-db') {
        const trimRaw = Number(data.gainDb);
        if (!Number.isFinite(trimRaw) || trimRaw < MIN_GAIN_DB || trimRaw > MAX_GAIN_DB) return;
        self.trimTargetDb = Math.round(trimRaw * 2) / 2;
        return;
      }
      if (data.type === 'start-normalizing') return;
      if (data.type === 'set-metering') {
        self.metering = data.enabled === true;
        return;
      }
      if (data.type === 'set-target-lufs') {
        const t = Number(data.targetLufs);
        if (Number.isFinite(t)) {
          self.targetLufsDb = clampTargetLufsDb(t);
          self.targetLufs = self.targetLufsDb;
        }
        return;
      }
      if (data.type === 'set-ceiling-db') {
        const c = Number(data.ceilingDb);
        if (Number.isFinite(c)) self.ceilingDb = clampCeilingDbValue(c);
        return;
      }
      if (data.type === 'set-mode') {
        if (data.mode === 'level' || data.mode === 'normalize') {
          if (self.mode !== data.mode) {
            self.mode = data.mode;
            self.resetMeasurementForModeSwitch();
          }
        }
        return;
      }
      if (data.type === 'reset-meter') {
        self.resetMeter();
      }
      if (data.type === 'reset-program') {
        const gen = data.generation;
        if (typeof gen === 'number' && Number.isInteger(gen)) {
          if (gen <= self.lastAppliedResetGeneration) return;
          self.lastAppliedResetGeneration = gen;
        }
        self.resetProgram();
      }
    };
  }

  // The loudness shown for the current program once it has its own gated
  // measurement; before that, the retained feed-session anchor. Never -Infinity
  // while a previous program in this session produced a measurement.
  reportedIntegratedLufs() {
    if (Number.isFinite(this.integratedLufs)) return this.integratedLufs;
    return this.carriedIntegratedLufs;
  }

  clearIntegratedMeasurement() {
    this.blocks.fill(0);
    this.blockWrite = 0;
    this.blockCount = 0;
    this.integratedEnergy = 0;
    this.integratedLufs = -Infinity;
    this.hasGated = false;
    this.meanAbsRaw = 0;
    this.sumBlocksAll = 0;
    this.clearLevelledMeasurement();
  }

  clearLevelledMeasurement() {
    this.blocksLev.fill(0);
    this.blockSampleLev.fill(0);
    this.blockAgcDbLev.fill(0);
    this.blockWriteLev = 0;
    this.blockCountLev = 0;
    this.integratedEnergyLev = 0;
    this.integratedLufsLev = -Infinity;
    this.hasGatedLev = false;
  }

  clearProgramState() {
    let ch;
    for (ch = 0; ch < 6; ch++) {
      const v = this.filtV[ch];
      v[0] = 0; v[1] = 0; v[2] = 0; v[3] = 0; v[4] = 0;
      const vL = this.filtVLev[ch];
      vL[0] = 0; vL[1] = 0; vL[2] = 0; vL[3] = 0; vL[4] = 0;
    }
    this.pRing.fill(0);
    this.pIndex = 0;
    this.pCount = 0;
    this.sumShort = 0;
    this.sumBlock = 0;
    this.hopCounter = 0;
    this.pRingLev.fill(0);
    this.sumShortLev = 0;
    this.sumBlockLev = 0;
    this.fastRing.fill(0);
    this.fastIndex = 0;
    this.fastCount = 0;
    this.fastSum = 0;
    this.onsetCutDb = 0;
    // A program boundary re-arms the fast onset probe. The levelled measurement is
    // per-program: it is the AGC-corrected history of THIS program and drives the
    // slow-loop gain, so it is rebuilt from the new program rather than inherited.
    // The raw integrated measurement is cleared here too (resetProgram retains it
    // separately as the reported feed-session anchor); inheriting it would bias the
    // AGC reference toward the previous program and defeat the F3 onset cut.
    this.clearLevelledMeasurement();
    this.programCold = true;
    this.coldRise = true;
    this.warm = false;
    this.momentaryLufs = -Infinity;
    this.shortTermLufs = -Infinity;
    this.telemetry.shortTermLufs = -Infinity;
    this.telemetry.momentaryLufs = -Infinity;
    this.telemetry.warm = false;
    this.meterMsg.shortTermLufs = -Infinity;
    this.meterMsg.momentaryLufs = -Infinity;
    this.meterMsg.warm = false;
  }

  clearMeasurementState() {
    this.clearProgramState();
    this.clearIntegratedMeasurement();
    this.carriedIntegratedLufs = -Infinity;
    this.carriedBlockCount = 0;
    this.telemetry.integratedLufs = -Infinity;
    this.meterMsg.integratedLufs = -Infinity;
  }

  resetMeasurementForModeSwitch() {
    this.clearMeasurementState();
    this.telemetry.mode = this.mode;
    this.meterMsg.mode = this.mode;
  }

  resetProgram() {
    let folded = this.currentLoudnessDb + this.currentAgcDb;
    if (!Number.isFinite(folded)) folded = 0;
    // A cut may carry across the boundary: it is the safety side, and dropping
    // it would slam a louder next item to unity for a moment. A boost may not
    // carry: the next item must earn its lift from its own measured loudness,
    // otherwise a quiet item's boost lands on the next (louder) item and the
    // boundary is heard as a jump.
    if (folded > 0) folded = 0;
    if (folded < -MAX_CUT_DB) folded = -MAX_CUT_DB;
    this.currentLoudnessDb = folded;
    this.currentAgcDb = 0;
    // A program boundary is not a measurement boundary. The gated integrated
    // measurement is retained for this tab's feed session instead of being thrown
    // away, so the meter never drops back to a cold -Infinity readout on a scroll.
    // The retained anchor is kept OUT of the gain paths: the AGC reference and the
    // slow-loop levelled history are per-program, because a louder next program
    // must still be caught by the fast onset probe (SPEC_FEED F3). Measurement
    // carries; gain re-derives; the applied gain never moves at the reset instant.
    if (Number.isFinite(this.integratedLufs)) {
      this.carriedIntegratedLufs = this.integratedLufs;
      this.carriedBlockCount = this.blockCount;
    }
    this.clearProgramState();
    this.clearIntegratedMeasurement();
    this.appliedGainDb = this.currentLoudnessDb;
    this.appliedTotalDb = this.currentLoudnessDb;
    this.telemetry.normGainDb = this.currentLoudnessDb;
    this.telemetry.integratedLufs = this.reportedIntegratedLufs();
    this.telemetry.truePeakDb = this.truePeakTrack > 0 ? 20 * Math.log10(this.truePeakTrack) : -Infinity;
    this.telemetry.appliedGainDb = this.appliedGainDb;
    this.telemetry.userTrimDb = this.trimCurrentDb;
    this.telemetry.targetLufs = this.targetLufsDb;
    this.telemetry.ceilingDb = this.ceilingDb;
    this.telemetry.mode = this.mode;
    this.meterMsg.targetLufs = this.targetLufsDb;
    this.meterMsg.ceilingDb = this.ceilingDb;
    this.meterMsg.integratedLufs = this.telemetry.integratedLufs;
    this.meterMsg.truePeakDb = this.telemetry.truePeakDb;
    this.meterMsg.appliedGainDb = this.appliedGainDb;
    this.meterMsg.normGainDb = this.currentLoudnessDb;
    this.meterMsg.userTrimDb = this.trimCurrentDb;
    this.meterMsg.mode = this.mode;
  }

  resetMeter() {
    this.clearMeasurementState();
    let ch, i;
    this.totalFrames = 0;
    this.truePeakTrack = 0;
    this.inputPeakTrack = 0;
    this.headroomLimitDb = Infinity;
    this.currentLoudnessDb = 0;
    this.currentAgcDb = 0;
    this.trimCurrentDb = this.trimTargetDb;
    this.appliedGainDb = 0;
    this.appliedTotalDb = 0;
    for (ch = 0; ch < 6; ch++) this.channelBuffers[ch].fill(0);
    for (i = 0; i < this.bufferLength; i++) this.limiterTargets[i] = 1;
    this.writeIndex = 0;
    this.currentLimiterGain = 1;
    for (ch = 0; ch < 6; ch++) this.interpZ[ch].fill(0);
    this.interpZi = 0;
    for (ch = 0; ch < 6; ch++) this.outInterpZ[ch].fill(0);
    this.outInterpZi = 0;
    this.meterCounter = 0;
    this.rawScratch.fill(0);
    this.preScratch.fill(0);
    this.outScratch.fill(0);
    this.telemetry.truePeakDb = -Infinity;
    this.telemetry.appliedGainDb = 0;
    this.telemetry.normGainDb = 0;
    this.telemetry.userTrimDb = this.trimCurrentDb;
    this.telemetry.mode = this.mode;
    this.meterMsg.truePeakDb = -Infinity;
    this.meterMsg.appliedGainDb = 0;
    this.meterMsg.normGainDb = 0;
    this.meterMsg.userTrimDb = this.trimCurrentDb;
    this.meterMsg.mode = this.mode;
  }

  recomputeIntegrated() {
    if (this.blockCount === 0) {
      this.integratedEnergy = 0;
      this.integratedLufs = -Infinity;
      this.hasGated = false;
      this.meanAbsRaw = 0;
      return;
    }
    const meanAbs = this.sumBlocksAll / this.blockCount;
    this.meanAbsRaw = meanAbs;
    const relThresh = meanAbs * REL_GATE_FACTOR;
    let sumG = 0;
    let cntG = 0;
    let i;
    for (i = 0; i < this.blockCount; i++) {
      const e = this.blocks[i];
      if (e >= relThresh) {
        sumG += e;
        cntG++;
      }
    }
    if (cntG === 0) {
      this.integratedEnergy = 0;
      this.integratedLufs = -Infinity;
      this.hasGated = false;
      return;
    }
    this.integratedEnergy = sumG / cntG;
    this.integratedLufs = energyToLoudness(this.integratedEnergy);
    this.hasGated = Number.isFinite(this.integratedLufs);
  }

  recomputeLevelled() {
    if (this.blockCountLev === 0) {
      this.integratedEnergyLev = 0;
      this.integratedLufsLev = -Infinity;
      this.hasGatedLev = false;
      return;
    }
    const now = this.totalFrames;
    const maxAge = this.slowWindowSamples;
    let stRef = this.shortTermLufs;
    if (Number.isFinite(this.momentaryLufs) && this.momentaryLufs > stRef) stRef = this.momentaryLufs;
    const lockOn = Number.isFinite(stRef);
    const lockLo = stRef - SLOW_LOCK_LO_DB;
    const lockHi = stRef + SLOW_LOCK_HI_DB;
    let sum = 0;
    let absN = 0;
    let i;
    for (i = 0; i < this.blockCountLev; i++) {
      if (now - this.blockSampleLev[i] > maxAge) continue;
      const e0 = this.blocksLev[i];
      if (lockOn) {
        const l0 = energyToLoudness(e0) - this.blockAgcDbLev[i];
        if (l0 < lockLo || l0 > lockHi) continue;
      }
      sum += e0;
      absN++;
    }
    if (absN === 0) {
      this.integratedEnergyLev = 0;
      this.integratedLufsLev = -Infinity;
      this.hasGatedLev = false;
      return;
    }
    const meanAbs = sum / absN;
    const relThresh = meanAbs * REL_GATE_FACTOR;
    let sumG = 0;
    let cntG = 0;
    for (i = 0; i < this.blockCountLev; i++) {
      if (now - this.blockSampleLev[i] > maxAge) continue;
      const e = this.blocksLev[i];
      if (lockOn) {
        const l1 = energyToLoudness(e) - this.blockAgcDbLev[i];
        if (l1 < lockLo || l1 > lockHi) continue;
      }
      if (e >= relThresh) {
        sumG += e;
        cntG++;
      }
    }
    if (cntG === 0) {
      this.integratedEnergyLev = 0;
      this.integratedLufsLev = -Infinity;
      this.hasGatedLev = false;
      return;
    }
    this.integratedEnergyLev = sumG / cntG;
    this.integratedLufsLev = energyToLoudness(this.integratedEnergyLev);
    this.hasGatedLev = Number.isFinite(this.integratedLufsLev);
  }

  interpPeak(preCh, nCh) {
    let peak = 0;
    let ch, f, t;
    for (ch = 0; ch < nCh; ch++) {
      const x = preCh[ch];
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
      this.interpZ[ch][this.interpZi] = x;
    }
    for (ch = 0; ch < nCh; ch++) {
      const z = this.interpZ[ch];
      for (f = 0; f < 4; f++) {
        let acc = 0;
        const coeffs = this.interpC[f];
        const indices = this.interpI[f];
        for (t = 0; t < coeffs.length; t++) {
          let pos = this.interpZi - indices[t];
          if (pos < 0) pos += this.interpDelay;
          acc += coeffs[t] * z[pos];
        }
        const a = acc < 0 ? -acc : acc;
        if (a > peak) peak = a;
      }
    }
    return peak;
  }

  // Same 4x oversampled detector as interpPeak, on the raw INPUT and its own
  // history: the applied-gain headroom decision needs the input peak, and the
  // output detector is already carrying the post-gain signal.
  rawPeak(preCh, nCh) {
    let peak = 0;
    let ch, f, t;
    for (ch = 0; ch < nCh; ch++) {
      const x = preCh[ch];
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
      this.inInterpZ[ch][this.inInterpZi] = x;
    }
    for (ch = 0; ch < nCh; ch++) {
      const z = this.inInterpZ[ch];
      for (f = 0; f < 4; f++) {
        let acc = 0;
        const coeffs = this.interpC[f];
        const indices = this.interpI[f];
        for (t = 0; t < coeffs.length; t++) {
          let pos = this.inInterpZi - indices[t];
          if (pos < 0) pos += this.interpDelay;
          acc += coeffs[t] * z[pos];
        }
        const a = acc < 0 ? -acc : acc;
        if (a > peak) peak = a;
      }
    }
    return peak;
  }

  outputPeak(outCh, nCh) {
    let peak = 0;
    let ch, f, t;
    for (ch = 0; ch < nCh; ch++) {
      const x = outCh[ch];
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
      this.outInterpZ[ch][this.outInterpZi] = x;
    }
    for (ch = 0; ch < nCh; ch++) {
      const z = this.outInterpZ[ch];
      for (f = 0; f < 4; f++) {
        let acc = 0;
        const coeffs = this.interpC[f];
        const indices = this.interpI[f];
        for (t = 0; t < coeffs.length; t++) {
          let pos = this.outInterpZi - indices[t];
          if (pos < 0) pos += this.interpDelay;
          acc += coeffs[t] * z[pos];
        }
        const a = acc < 0 ? -acc : acc;
        if (a > peak) peak = a;
      }
    }
    return peak;
  }

  scheduleLimiter(writeIndex, targetGain) {
    if (!(targetGain < 1)) return;
    let idx = writeIndex;
    let off;
    for (off = 0; off < LIMITER_FLAT_SAMPLES; off++) {
      if (targetGain < this.limiterTargets[idx]) this.limiterTargets[idx] = targetGain;
      idx--;
      if (idx < 0) idx = this.bufferLength - 1;
    }
    const attack = this.limiterAttackFrames;
    const delta = targetGain - 1;
    for (off = 0; off < attack; off++) {
      const ramped = 1 + delta * (1 - off / attack);
      if (ramped < this.limiterTargets[idx]) this.limiterTargets[idx] = ramped;
      idx--;
      if (idx < 0) idx = this.bufferLength - 1;
    }
  }

  stepLimiter(scheduledGain) {
    if (scheduledGain < this.currentLimiterGain) {
      this.currentLimiterGain = scheduledGain;
    } else {
      this.currentLimiterGain = 1 + (this.currentLimiterGain - 1) * this.limiterReleaseCoeff;
    }
    return this.currentLimiterGain;
  }

  process(inputs, outputs) {
    const output = outputs ? outputs[0] : null;
    if (!output || output.length === 0) return true;
    const frameCount = output[0].length;
    const input = inputs ? inputs[0] : null;
    let inCh = input ? input.length : 0;
    if (inCh > 6) inCh = 6;
    let outCh = output.length;
    if (outCh > 6) outCh = 6;

    const sr = this.sr;
    const agcAttackCoeff = Math.exp(-1 / (sr * AGC_ATTACK_TC_SECONDS));
    const agcReleaseCoeff = Math.exp(-1 / (sr * AGC_RELEASE_TC_SECONDS));
    const agcSlewPerSampleDb = AGC_SLEW_DB_PER_QUANTUM / 128;
    const declaredMarginLin = dbToGain(-TP_DETECTOR_MARGIN_DB);
    const effCeilingFactor = Math.max(declaredMarginLin, dbToGain(-TP_DETECTOR_GUARD_DB));
    const ceilingStartDb = this.ceilingDbActive;
    const ceilingEndDb = this.ceilingDb;
    const ceilingStepDb = frameCount > 0 ? (ceilingEndDb - ceilingStartDb) / frameCount : 0;
    let ceilingDbAcc = ceilingStartDb;
    const inputPeakDb = this.inputPeakTrack > 0 ? 20 * Math.log10(this.inputPeakTrack) : -Infinity;
    this.headroomLimitDb = Number.isFinite(inputPeakDb)
      ? this.ceilingDb - TP_DETECTOR_GUARD_DB - inputPeakDb
      : Infinity;

    if (!input || inCh === 0) {
      let c0;
      for (c0 = 0; c0 < outCh; c0++) output[c0].fill(0);
      this.truePeakTrack = 0 + (this.truePeakTrack - 0) * Math.exp(-frameCount / (sr * 1.5));
      if (!Number.isFinite(this.truePeakTrack)) this.truePeakTrack = 0;
      this.telemetry.integratedLufs = this.reportedIntegratedLufs();
      this.telemetry.shortTermLufs = this.shortTermLufs;
      this.telemetry.momentaryLufs = this.momentaryLufs;
      this.telemetry.truePeakDb = this.truePeakTrack > 0 ? 20 * Math.log10(this.truePeakTrack) : -Infinity;
      this.telemetry.appliedGainDb = this.appliedGainDb;
      this.telemetry.normGainDb = this.currentLoudnessDb;
      this.telemetry.userTrimDb = this.trimCurrentDb;
      this.telemetry.targetLufs = this.targetLufsDb;
      this.telemetry.ceilingDb = this.ceilingDb;
      this.telemetry.mode = this.mode;
      this.telemetry.warm = this.warm;
      this.ceilingDbActive = this.ceilingDb;
      this.meterCounter++;
      if (this.meterCounter >= METER_EVERY_QUANTA) {
        this.meterCounter = 0;
        this.meterMsg.integratedLufs = this.telemetry.integratedLufs;
        this.meterMsg.shortTermLufs = this.telemetry.shortTermLufs;
        this.meterMsg.momentaryLufs = this.telemetry.momentaryLufs;
        this.meterMsg.truePeakDb = this.telemetry.truePeakDb;
        this.meterMsg.appliedGainDb = this.telemetry.appliedGainDb;
        this.meterMsg.normGainDb = this.telemetry.normGainDb;
        this.meterMsg.userTrimDb = this.telemetry.userTrimDb;
        this.meterMsg.targetLufs = this.telemetry.targetLufs;
        this.meterMsg.ceilingDb = this.telemetry.ceilingDb;
        this.meterMsg.mode = this.telemetry.mode;
        this.meterMsg.warm = this.telemetry.warm;
        if (this.metering) {
          try { this.port.postMessage(this.meterMsg); } catch {}
        }
      }
      return true;
    }

    const wantWarmLev = this.totalFrames >= Math.round(sr * WARM_SECONDS) && !this.programCold && this.hasGatedLev;
    let coldDesired = this.currentLoudnessDb;
    if (this.programCold && this.fastCount >= this.fastWindow) {
      const fastLevelDb = energyToLoudness(this.fastSum / this.fastWindow);
      let probeDesired = MAX_BOOST_DB;
      if (Number.isFinite(fastLevelDb)) {
        probeDesired = this.targetLufsDb - fastLevelDb - this.currentAgcDb;
        if (probeDesired > MAX_BOOST_DB) probeDesired = MAX_BOOST_DB;
        else if (probeDesired < -MAX_CUT_DB) probeDesired = -MAX_CUT_DB;
        if (!Number.isFinite(probeDesired)) probeDesired = MAX_BOOST_DB;
      }
      // The cold probe is cut-only by design: desired = min(carried, probe). A louder
      // next program is caught within the fast onset window (SPEC_FEED F3), and a
      // quieter one is lifted by the slow loop once the gate engages, so the quiet
      // side still reaches target without a positive jump at the transition.
      if (probeDesired < coldDesired) coldDesired = probeDesired;
      if (coldDesired < 0) this.onsetCutDb = coldDesired;
      else this.onsetCutDb = 0;
    }
    let desiredLoudnessDb = 0;
    if (wantWarmLev) {
      var need = this.targetLufsDb - this.integratedLufsLev;
      const normMax = MAX_BOOST_DB - this.currentAgcDb;
      const normMin = -MAX_CUT_DB - this.currentAgcDb;
      if (need > normMax) need = normMax;
      if (need < normMin) need = normMin;
      desiredLoudnessDb = need;
    } else if (this.programCold) {
      desiredLoudnessDb = coldDesired;
    } else {
      desiredLoudnessDb = this.currentLoudnessDb;
    }
    // A positive need is only honoured when the measured short-term loudness
    // agrees. The levelled measurement is AGC-corrected history: on a loud
    // passage inside a quiet program it under-reads, and a boost released on
    // that reading is exactly the "sometimes louder" defect. The positive side
    // is also capped by the true-peak headroom left by the raw input, so the
    // sum of norm + AGC + user trim can never stack past the ceiling.
    let boostWithheld = false;
    if (desiredLoudnessDb > 0) {
      const stRef = Number.isFinite(this.shortTermLufs) ? this.shortTermLufs : -Infinity;
      if (!(stRef < this.targetLufsDb)) {
        desiredLoudnessDb = 0;
        boostWithheld = this.currentLoudnessDb + this.currentAgcDb > 0.1;
      }
      const trimForCap = this.trimTargetDb > 0 ? this.trimTargetDb : 0;
      const positiveCap = this.headroomLimitDb - trimForCap;
      const capDb = positiveCap > 0 ? positiveCap : 0;
      if (desiredLoudnessDb > capDb) desiredLoudnessDb = capDb;
    }
    const prevLoudnessDb = this.currentLoudnessDb;
    // Slew-limited rise runs at RISE_SLEW_DB_PER_SECOND until the target is
    // reached; coldRise clears only then, not at the first gated block.
    if (desiredLoudnessDb > this.currentLoudnessDb && this.coldRise) {
      const maxRiseDb = RISE_SLEW_DB_PER_SECOND * frameCount / sr;
      const gapDb = desiredLoudnessDb - this.currentLoudnessDb;
      this.currentLoudnessDb = gapDb > maxRiseDb ? this.currentLoudnessDb + maxRiseDb : desiredLoudnessDb;
      if (this.currentLoudnessDb === desiredLoudnessDb) this.coldRise = false;
    } else {
      const tc = desiredLoudnessDb > this.currentLoudnessDb
        ? UP_TC_SECONDS
        : ((this.programCold || boostWithheld) ? FAST_ONSET_TC_SECONDS : DOWN_TC_SECONDS);
      const smooth = Math.exp(-frameCount / (sr * tc));
      this.currentLoudnessDb = desiredLoudnessDb + (this.currentLoudnessDb - desiredLoudnessDb) * smooth;
    }
    const startLog = prevLoudnessDb * (Math.LN10 / 20);
    const endLog = this.currentLoudnessDb * (Math.LN10 / 20);
    const gainStep = frameCount > 0 ? (endLog - startLog) / frameCount : 0;

    const trimStartDb = this.trimCurrentDb;
    const trimEndDb = this.trimTargetDb;
    const trimStepDb = frameCount > 0 ? (trimEndDb - trimStartDb) / frameCount : 0;
    let trimDbAcc = trimStartDb;

    let quantumTruePeak = 0;
    let quantumInputPeak = 0;
    // Frame-local headroom: the previous frame's tracked peak is the estimate,
    // but the current frame's own detected peak may be larger (a loud item's
    // first frame). Tightening the cap inside the frame closes that window.
    let frameCapDb = this.headroomLimitDb;

    let readIndex = this.writeIndex + this.bufferLength - this.delayFrames;
    if (readIndex >= this.bufferLength) readIndex -= this.bufferLength;

    let loudLog = startLog;

    let i, ch;
    for (i = 0; i < frameCount; i++) {
      for (ch = 0; ch < inCh; ch++) {
        const chanData = input[ch];
        let sLoad = chanData ? chanData[i] : 0;
        if (!Number.isFinite(sLoad)) sLoad = 0;
        this.rawScratch[ch] = sLoad;
      }
      const inFramePeak = this.rawPeak(this.rawScratch, inCh);
      if (inFramePeak > quantumInputPeak) {
        quantumInputPeak = inFramePeak;
        const frameHeadroom = this.ceilingDb - TP_DETECTOR_GUARD_DB - 20 * Math.log10(inFramePeak);
        if (frameHeadroom < frameCapDb) frameCapDb = frameHeadroom;
      }

      let agcTargetDb = 0;
      if (this.hasGated && this.pCount >= this.blockSize && Number.isFinite(this.integratedLufs)) {
        const shortDenAgc = this.pCount < this.shortWin ? this.pCount : this.shortWin;
        const stAgc = energyToLoudness(this.sumShort / shortDenAgc);
        const relAgc = energyToLoudness(this.meanAbsRaw * REL_GATE_FACTOR);
        const silentAgc = !(stAgc > relAgc) || !(stAgc > AGC_SILENCE_FLOOR_LUFS);
        if (!silentAgc) {
          const diffAgc = stAgc - this.integratedLufs;
          const adiffAgc = diffAgc < 0 ? -diffAgc : diffAgc;
          if (adiffAgc > AGC_BAND_DB) {
            const sgnAgc = diffAgc < 0 ? -1 : 1;
            agcTargetDb = -(diffAgc - sgnAgc * AGC_BAND_DB);
            if (agcTargetDb > AGC_BOOST_CAP_DB) agcTargetDb = AGC_BOOST_CAP_DB;
            if (agcTargetDb > 0 && stAgc >= this.targetLufsDb) agcTargetDb = 0;
            if (agcTargetDb > 0 && this.fastCount >= this.fastWindow) {
              const fastLevDb = energyToLoudness(this.fastSum / this.fastWindow);
              const fastRawGate = Number.isFinite(fastLevDb) ? fastLevDb - this.currentAgcDb : -Infinity;
              if (fastRawGate > this.integratedLufs - AGC_BAND_DB) agcTargetDb = 0;
            }
          }
        } else {
          agcTargetDb = this.currentAgcDb;
        }
      }
      const agcCapMax = MAX_BOOST_DB - this.currentLoudnessDb;
      const agcCapMin = -MAX_CUT_DB - this.currentLoudnessDb;
      if (agcTargetDb > agcCapMax) agcTargetDb = agcCapMax;
      if (agcTargetDb < agcCapMin) agcTargetDb = agcCapMin;
      const agcNextDb = agcTargetDb + (this.currentAgcDb - agcTargetDb) * (agcTargetDb > this.currentAgcDb ? agcAttackCoeff : agcReleaseCoeff);
      let agcMoveDb = agcNextDb - this.currentAgcDb;
      if (agcMoveDb > agcSlewPerSampleDb) agcMoveDb = agcSlewPerSampleDb;
      else if (agcMoveDb < -agcSlewPerSampleDb) agcMoveDb = -agcSlewPerSampleDb;
      this.currentAgcDb += agcMoveDb;
      if (this.currentAgcDb > agcCapMax) this.currentAgcDb = agcCapMax;
      if (this.currentAgcDb < agcCapMin) this.currentAgcDb = agcCapMin;
      const agcLinSamp = dbToGain(this.currentAgcDb);

      let newP = 0;
      let newPLev = 0;
      for (ch = 0; ch < inCh; ch++) {
        const s = this.rawScratch[ch] || 0;
        const w = channelWeight(ch, inCh);
        if (w === 0) continue;
        const v = this.filtV[ch];
        const v1 = v[1], v2 = v[2], v3 = v[3], v4 = v[4];
        let v0 = s - this.kA1 * v1 - this.kA2 * v2 - this.kA3 * v3 - this.kA4 * v4;
        if (!Number.isFinite(v0)) v0 = 0;
        else if (v0 > -1e-30 && v0 < 1e-30) v0 = 0;
        let y = this.kB0 * v0 + this.kB1 * v1 + this.kB2 * v2 + this.kB3 * v3 + this.kB4 * v4;
        if (!Number.isFinite(y)) y = 0;
        else if (y > -1e-30 && y < 1e-30) y = 0;
        v[4] = v3;
        v[3] = v2;
        v[2] = v1;
        v[1] = v0;
        v[0] = v0;
        newP += w * y * y;
        const sL = s * agcLinSamp;
        const vL = this.filtVLev[ch];
        const u1 = vL[1], u2 = vL[2], u3 = vL[3], u4 = vL[4];
        let u0 = sL - this.kA1 * u1 - this.kA2 * u2 - this.kA3 * u3 - this.kA4 * u4;
        if (!Number.isFinite(u0)) u0 = 0;
        else if (u0 > -1e-30 && u0 < 1e-30) u0 = 0;
        let yL = this.kB0 * u0 + this.kB1 * u1 + this.kB2 * u2 + this.kB3 * u3 + this.kB4 * u4;
        if (!Number.isFinite(yL)) yL = 0;
        else if (yL > -1e-30 && yL < 1e-30) yL = 0;
        vL[4] = u3;
        vL[3] = u2;
        vL[2] = u1;
        vL[1] = u0;
        vL[0] = u0;
        newPLev += w * yL * yL;
      }
      if (!Number.isFinite(newP)) newP = 0;
      if (!Number.isFinite(newPLev)) newPLev = 0;
      const fastOut = this.fastCount >= this.fastWindow ? this.fastRing[this.fastIndex] : 0;
      this.fastSum += newPLev - fastOut;
      this.fastRing[this.fastIndex] = newPLev;
      this.fastIndex++;
      if (this.fastIndex >= this.fastWindow) this.fastIndex = 0;
      if (this.fastCount < this.fastWindow) this.fastCount++;

      let shortOut = 0;
      let blockOut = 0;
      if (this.pCount >= this.shortWin) shortOut = this.pRing[this.pIndex];
      if (this.pCount >= this.blockSize) {
        let bIdx = this.pIndex - this.blockSize;
        if (bIdx < 0) bIdx += this.shortWin;
        blockOut = this.pRing[bIdx];
      }
      this.sumShort += newP - (this.pCount >= this.shortWin ? shortOut : 0);
      this.sumBlock += newP - (this.pCount >= this.blockSize ? blockOut : 0);
      this.pRing[this.pIndex] = newP;
      let shortOutLev = 0;
      let blockOutLev = 0;
      if (this.pCount >= this.shortWin) shortOutLev = this.pRingLev[this.pIndex];
      if (this.pCount >= this.blockSize) {
        let bIdxLev = this.pIndex - this.blockSize;
        if (bIdxLev < 0) bIdxLev += this.shortWin;
        blockOutLev = this.pRingLev[bIdxLev];
      }
      this.sumShortLev += newPLev - (this.pCount >= this.shortWin ? shortOutLev : 0);
      this.sumBlockLev += newPLev - (this.pCount >= this.blockSize ? blockOutLev : 0);
      this.pRingLev[this.pIndex] = newPLev;
      this.pIndex++;
      if (this.pIndex >= this.shortWin) this.pIndex = 0;
      this.pCount++;
      this.hopCounter++;
      if (this.hopCounter >= this.samples100) {
        this.hopCounter -= this.samples100;
        if (this.pCount >= this.blockSize) {
          const blockEnergy = this.sumBlock / this.blockSize;
          if (blockEnergy >= ABS_GATE_ENERGY) {
            this.sumBlocksAll += blockEnergy - (this.blockCount < MAX_BLOCKS ? 0 : this.blocks[this.blockWrite]);
            if (this.blockCount < MAX_BLOCKS) this.blockCount++;
            this.blocks[this.blockWrite] = blockEnergy;
            this.blockWrite++;
            if (this.blockWrite >= MAX_BLOCKS) this.blockWrite = 0;
            this.recomputeIntegrated();
          }
          const blockEnergyLev = this.sumBlockLev / this.blockSize;
          if (blockEnergyLev >= ABS_GATE_ENERGY) {
            // This block belongs to the current program: its own measurement now
            // exists, so the cold probe retires and the warm branch takes over.
            this.programCold = false;
            if (this.blockCountLev < SLOW_WINDOW_BLOCKS) {
              this.blocksLev[this.blockWriteLev] = blockEnergyLev;
              this.blockSampleLev[this.blockWriteLev] = this.totalFrames;
              this.blockAgcDbLev[this.blockWriteLev] = this.currentAgcDb;
              this.blockWriteLev++;
              if (this.blockWriteLev >= SLOW_WINDOW_BLOCKS) this.blockWriteLev = 0;
              this.blockCountLev++;
            } else {
              this.blocksLev[this.blockWriteLev] = blockEnergyLev;
              this.blockSampleLev[this.blockWriteLev] = this.totalFrames;
              this.blockAgcDbLev[this.blockWriteLev] = this.currentAgcDb;
              this.blockWriteLev++;
              if (this.blockWriteLev >= SLOW_WINDOW_BLOCKS) this.blockWriteLev = 0;
            }
            this.recomputeLevelled();
          }
        }
      }
      this.totalFrames++;

      const loudDb = loudLog * (20 / Math.LN10);
      loudLog += gainStep;
      trimDbAcc += trimStepDb;
      let totalDb = loudDb + this.currentAgcDb + trimDbAcc;
      if (totalDb > 0) {
        const allowed = frameCapDb > 0 ? frameCapDb : 0;
        if (totalDb > allowed) totalDb = allowed;
      }
      this.appliedTotalDb = totalDb;
      const totalLin = dbToGain(totalDb);
      const nOut = outCh;
      for (ch = 0; ch < nOut; ch++) {
        const srcCh = ch < inCh ? ch : 0;
        const rawS = this.rawScratch[srcCh] || 0;
        this.preScratch[ch] = rawS * totalLin;
      }
      ceilingDbAcc += ceilingStepDb;
      const ceilingLin = dbToGain(ceilingDbAcc);
      const effCeilingNow = ceilingLin * effCeilingFactor;
      let framePeak = this.interpPeak(this.preScratch, nOut);
      if (!Number.isFinite(framePeak)) framePeak = 0;
      if (framePeak > effCeilingNow) {
        var need = effCeilingNow / framePeak;
        this.scheduleLimiter(this.writeIndex, need);
      }

      const limGain = this.stepLimiter(this.limiterTargets[readIndex]);
      for (ch = 0; ch < nOut; ch++) {
        this.channelBuffers[ch][this.writeIndex] = this.preScratch[ch];
      }
      for (ch = 0; ch < nOut; ch++) {
        const delayed = this.channelBuffers[ch][readIndex];
        let o = delayed * limGain;
        if (!Number.isFinite(o)) o = 0;
        if (o > ceilingLin) o = ceilingLin;
        else if (o < -ceilingLin) o = -ceilingLin;
        output[ch][i] = o;
        this.outScratch[ch] = o;
      }
      let outFramePeak = this.outputPeak(this.outScratch, nOut);
      if (!Number.isFinite(outFramePeak)) outFramePeak = 0;
      if (outFramePeak > quantumTruePeak) quantumTruePeak = outFramePeak;
      this.limiterTargets[readIndex] = 1;
      this.writeIndex++;
      if (this.writeIndex >= this.bufferLength) this.writeIndex = 0;
      readIndex++;
      if (readIndex >= this.bufferLength) readIndex = 0;
      this.interpZi++;
      if (this.interpZi >= this.interpDelay) this.interpZi = 0;
      this.inInterpZi++;
      if (this.inInterpZi >= this.interpDelay) this.inInterpZi = 0;
      this.outInterpZi++;
      if (this.outInterpZi >= this.interpDelay) this.outInterpZi = 0;
    }

    this.warm = this.totalFrames >= Math.round(sr * WARM_SECONDS) && this.hasGated;
    if (this.pCount >= this.blockSize) {
      this.momentaryLufs = energyToLoudness(this.sumBlock / this.blockSize);
    }
    const shortDen = this.pCount < this.shortWin ? this.pCount : this.shortWin;
    if (shortDen > 0 && this.pCount >= this.blockSize) {
      this.shortTermLufs = energyToLoudness(this.sumShort / shortDen);
    }
    if (quantumTruePeak > this.truePeakTrack) {
      this.truePeakTrack = quantumTruePeak;
    } else {
      this.truePeakTrack = quantumTruePeak + (this.truePeakTrack - quantumTruePeak) * Math.exp(-frameCount / (sr * 1.5));
    }
    if (!Number.isFinite(this.truePeakTrack)) this.truePeakTrack = 0;
    if (quantumInputPeak > this.inputPeakTrack) {
      this.inputPeakTrack = quantumInputPeak;
    } else {
      this.inputPeakTrack = quantumInputPeak
        + (this.inputPeakTrack - quantumInputPeak) * Math.exp(-frameCount / (sr * 1.5));
    }
    if (!Number.isFinite(this.inputPeakTrack)) this.inputPeakTrack = 0;
    this.ceilingDbActive = ceilingEndDb;
    this.appliedGainDb = this.currentLoudnessDb + this.currentAgcDb;
    this.trimCurrentDb = trimEndDb;
    this.telemetry.normGainDb = this.currentLoudnessDb;

    this.telemetry.integratedLufs = this.reportedIntegratedLufs();
    this.telemetry.shortTermLufs = this.shortTermLufs;
    this.telemetry.momentaryLufs = this.momentaryLufs;
    this.telemetry.truePeakDb = this.truePeakTrack > 0 ? 20 * Math.log10(this.truePeakTrack) : -Infinity;
    this.telemetry.appliedGainDb = this.appliedGainDb;
    this.telemetry.userTrimDb = this.trimCurrentDb;
    this.telemetry.targetLufs = this.targetLufsDb;
    this.telemetry.ceilingDb = this.ceilingDb;
    this.telemetry.mode = this.mode;
    this.telemetry.warm = this.warm;

    this.meterCounter++;
    if (this.meterCounter >= METER_EVERY_QUANTA) {
      this.meterCounter = 0;
      this.meterMsg.integratedLufs = this.telemetry.integratedLufs;
      this.meterMsg.shortTermLufs = this.telemetry.shortTermLufs;
      this.meterMsg.momentaryLufs = this.telemetry.momentaryLufs;
      this.meterMsg.truePeakDb = this.telemetry.truePeakDb;
      this.meterMsg.appliedGainDb = this.telemetry.appliedGainDb;
      this.meterMsg.normGainDb = this.telemetry.normGainDb;
      this.meterMsg.userTrimDb = this.telemetry.userTrimDb;
      this.meterMsg.targetLufs = this.telemetry.targetLufs;
      this.meterMsg.ceilingDb = this.telemetry.ceilingDb;
      this.meterMsg.mode = this.telemetry.mode;
      this.meterMsg.warm = this.telemetry.warm;
      if (this.metering) {
        try { this.port.postMessage(this.meterMsg); } catch {}
      }
    }
    return true;
  }
}

registerProcessor('loudness-normalizer', LoudnessNormalizerProcessor);
