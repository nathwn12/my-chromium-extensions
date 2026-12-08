'use strict';
// Silent DSP harness: stubs AudioWorkletProcessor/sampleRate/registerProcessor
// in Node vm and drives process() with synthetic Float32Array blocks. No audio
// device, no browser, no playback.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
// Normalised to LF: the anchors below are multi-line, and a CRLF checkout
// (CI on Windows) would otherwise make every anchor miss silently.
const SRC = fs.readFileSync(path.join(ROOT, 'audio', 'normalizer-worklet.js'), 'utf8').replace(/\r\n/g, '\n');
const SR = 48000;
const BLOCK = 128;
const CEILING_LINEAR = Math.pow(10, -1 / 20);

function loadProcessor(source = SRC) {
  let Captured = null;
  const sandbox = {
    sampleRate: SR,
    console,
    registerProcessor: (_name, cls) => { Captured = cls; },
    AudioWorkletProcessor: class {
      constructor() { this.port = { onmessage: null, postMessage: (m) => { this.sent.push(m); } }; this.sent = []; }
    },
  };
  vm.runInContext(source, vm.createContext(sandbox), { filename: 'normalizer-worklet.js' });
  assert.ok(Captured, 'registerProcessor was called');
  return Captured;
}

function render(source, seconds, signalAt, opts = {}) {
  const Proc = loadProcessor(source);
  const proc = new Proc();
  proc.port.onmessage({ data: { type: 'set-gain-db', gainDb: 0 } });
  if (opts.metering !== undefined) proc.port.onmessage({ data: { type: 'set-metering', enabled: opts.metering } });
  const n = Math.round(SR * seconds);
  const half = Math.floor(n / 2);
  let peak = 0;
  let rms = 0;
  let count = 0;
  let tailSum = 0;
  let tailCount = 0;
  for (let pos = 0; pos < n; pos += BLOCK) {
    const inL = new Float32Array(BLOCK);
    const inR = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    const outR = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      const idx = pos + i;
      const v = idx < n ? signalAt(idx) : 0;
      inL[i] = v; inR[i] = v;
    }
    proc.process([[inL], [inR]], [[outL], [outR]]);
    for (let i = 0; i < BLOCK; i++) {
      const idx = pos + i;
      if (idx >= n) break;
      const o = outL[i];
      const a = Math.abs(o);
      if (a > peak) peak = a;
      rms += o * o; count++;
      if (idx >= half) { tailSum += o * o; tailCount++; }
    }
  }
  return {
    proc, peak,
    rms: Math.sqrt(rms / Math.max(1, count)),
    tailRms: Math.sqrt(tailSum / Math.max(1, tailCount)),
  };
}

const sine = (amp, freq = 300) => (i) => amp * Math.sin(2 * Math.PI * freq * i / SR);

test('silent DSP: ceiling holds at -1 dBFS with the 1 dB true-peak detector margin', () => {
  const r = render(SRC, 4, sine(1.0));
  assert.ok(r.peak > CEILING_LINEAR * Math.pow(10, -1.5 / 20),
    'limiter engages: peak ' + r.peak.toFixed(4));
  assert.ok(r.peak < CEILING_LINEAR * Math.pow(10, -0.5 / 20),
    'peak stays at the configured ceiling: ' + r.peak.toFixed(4));
  assert.ok(Number.isFinite(r.peak) && Number.isFinite(r.rms), 'finite output');
});

test('silent DSP: loudness loop compresses a 9.5 dB input step below 3 dB at the output', () => {
  const quiet = render(SRC, 8, sine(0.1)).tailRms;
  const loud = render(SRC, 8, sine(0.3)).tailRms;
  const delta = Math.abs(20 * Math.log10(loud / quiet));
  assert.ok(delta < 3, 'output step ' + delta.toFixed(2) + ' dB is compressed (input step 9.54 dB)');
  assert.ok(quiet > 0.01 && loud > 0.01, 'both levels are audible, not muted');
});

test('silent DSP: digital silence produces digital zero, never NaN', () => {
  const r = render(SRC, 1, () => 0);
  assert.equal(r.peak, 0, 'zero input gives zero output');
  assert.equal(r.rms, 0, 'no residual energy');
});

test('silent DSP: meter messages require an explicit set-metering subscription', () => {
  const run = (metering) => {
    const Proc = loadProcessor();
    const proc = new Proc();
    if (metering !== undefined) proc.port.onmessage({ data: { type: 'set-metering', enabled: metering } });
    const n = Math.round(SR * 0.5);
    for (let pos = 0; pos < n; pos += BLOCK) {
      const inB = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) inB[i] = 0.25 * Math.sin(2 * Math.PI * 300 * (pos + i) / SR);
      proc.process([[inB], [inB.slice()]], [[new Float32Array(BLOCK)], [new Float32Array(BLOCK)]]);
    }
    return proc.sent.length;
  };
  assert.equal(run(undefined), 0, 'no postMessage without a subscriber');
  assert.ok(run(true) > 0, 'a subscriber receives meter snapshots');
  assert.equal(run(false), 0, 'unsubscribe stops meter snapshots');
});

const CLEARED = [
  'pIndex', 'pCount', 'sumShort', 'sumBlock', 'hopCounter',
  'blockWrite', 'blockCount', 'meanAbsRaw',
  'sumShortLev', 'sumBlockLev', 'blockWriteLev', 'blockCountLev',
  'fastIndex', 'fastCount', 'fastSum',
];
const ZEROED = ['pRing', 'pRingLev', 'blocks', 'blocksLev', 'blockSampleLev', 'fastRing', 'filtV', 'filtVLev'];
const EXPECTED = {
  pIndex: 0, pCount: 0, sumShort: 0, sumBlock: 0, hopCounter: 0,
  blockWrite: 0, blockCount: 0, meanAbsRaw: 0,
  sumShortLev: 0, sumBlockLev: 0, blockWriteLev: 0, blockCountLev: 0,
  fastIndex: 0, fastCount: 0, fastSum: 0,
  warm: false, momentaryLufs: -Infinity, shortTermLufs: -Infinity,
};

function allZero(v) {
  if (typeof v === 'number') return v === 0;
  return Array.from(v).every(allZero);
}

function measurementSnapshot(proc) {
  const snap = {};
  for (const k of CLEARED) snap[k] = proc[k];
  for (const k of ZEROED) snap[k] = allZero(proc[k]);
  snap.warm = proc.warm;
  snap.momentaryLufs = proc.momentaryLufs;
  snap.shortTermLufs = proc.shortTermLufs;
  snap.telemetryIntegrated = proc.telemetry.integratedLufs;
  snap.telemetryShort = proc.telemetry.shortTermLufs;
  snap.telemetryMomentary = proc.telemetry.momentaryLufs;
  snap.telemetryWarm = proc.telemetry.warm;
  snap.meterIntegrated = proc.meterMsg.integratedLufs;
  snap.meterShort = proc.meterMsg.shortTermLufs;
  snap.meterMomentary = proc.meterMsg.momentaryLufs;
  snap.meterWarm = proc.meterMsg.warm;
  return snap;
}

test('silent DSP: all three reset paths share one measurement-clear contract', () => {
  const Proc = loadProcessor();
  const snapshots = [];
  const anchors = [];
  for (const path of ['program', 'mode', 'meter']) {
    const proc = new Proc();
    const n = Math.round(SR * 0.4);
    for (let pos = 0; pos < n; pos += BLOCK) {
      const inB = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) inB[i] = 0.5 * Math.sin(2 * Math.PI * 300 * (pos + i) / SR);
      proc.process([[inB], [inB.slice()]], [[new Float32Array(BLOCK)], [new Float32Array(BLOCK)]]);
    }
    assert.ok(proc.blockCount > 0, 'measurement state is populated before reset');
    if (path === 'program') proc.resetProgram();
    else if (path === 'mode') proc.resetMeasurementForModeSwitch();
    else proc.resetMeter();
    snapshots.push(measurementSnapshot(proc));
    anchors.push({ carried: proc.carriedIntegratedLufs, blocks: proc.carriedBlockCount });
  }
  assert.equal(typeof Proc.prototype.clearMeasurementState, 'function',
    'one shared measurement-clear method exists');
  assert.equal(typeof Proc.prototype.clearProgramState, 'function',
    'the per-program clear is its own layer under the full clear');
  for (const [key, value] of Object.entries(EXPECTED)) {
    for (const snap of snapshots) assert.deepEqual(snap[key], value, key + ' cleared on every path');
  }
  for (const snap of snapshots) {
    assert.deepEqual(snap.telemetryShort, -Infinity);
    assert.deepEqual(snap.telemetryMomentary, -Infinity);
    assert.equal(snap.telemetryWarm, false);
    assert.deepEqual(snap.meterShort, -Infinity);
    assert.deepEqual(snap.meterMomentary, -Infinity);
    assert.equal(snap.meterWarm, false);
    for (const k of ZEROED) assert.equal(snap[k], true, k + ' zeroed');
  }
  // A program boundary retains the feed-session anchor and keeps reporting it; the
  // mode-switch and meter resets are hard clears that drop it (spec addendum A4).
  assert.ok(Number.isFinite(anchors[0].carried) && anchors[0].blocks > 0,
    'a program reset retains the integrated anchor');
  assert.equal(snapshots[0].telemetryIntegrated, anchors[0].carried,
    'a program reset keeps reporting the retained anchor');
  assert.equal(snapshots[0].meterIntegrated, anchors[0].carried,
    'the meter message carries the retained anchor too');
  for (const idx of [1, 2]) {
    assert.equal(anchors[idx].carried, -Infinity, 'a hard reset drops the anchor');
    assert.equal(anchors[idx].blocks, 0, 'a hard reset drops the anchor block count');
    assert.deepEqual(snapshots[idx].telemetryIntegrated, -Infinity);
    assert.deepEqual(snapshots[idx].meterIntegrated, -Infinity);
  }
  assert.deepEqual(snapshots[1], snapshots[2], 'mode and meter paths leave identical measurement state');
});

test('silent DSP: O(1) running mean with per-hop gated rescans', () => {
  assert.ok(!SRC.includes('for (i = 0; i < this.blockCount; i++) sum += this.blocks[i];'),
    'the integrated mean comes from the running sum, not a full rescan');
  const instrumented = SRC
    .replace('    this.meanAbsRaw = meanAbs;\n    const relThresh = meanAbs * REL_GATE_FACTOR;',
      '    this.meanAbsRaw = meanAbs;\n    this.__ri = (this.__ri || 0) + 1;\n    const relThresh = meanAbs * REL_GATE_FACTOR;')
    .replace('    const meanAbs = sum / absN;\n    const relThresh = meanAbs * REL_GATE_FACTOR;',
      '    const meanAbs = sum / absN;\n    this.__rl = (this.__rl || 0) + 1;\n    const relThresh = meanAbs * REL_GATE_FACTOR;');
  assert.notEqual(instrumented, SRC, 'instrumentation anchors found');
  const Proc = loadProcessor(instrumented);
  const proc = new Proc();
  const n = Math.round(SR * 3);
  for (let pos = 0; pos < n; pos += BLOCK) {
    const inB = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) inB[i] = 0.3 * Math.sin(2 * Math.PI * 300 * (pos + i) / SR);
    proc.process([[inB], [inB.slice()]], [[new Float32Array(BLOCK)], [new Float32Array(BLOCK)]]);
  }
  assert.ok(proc.__ri >= 20, 'integrated gate is recomputed per hop (got ' + proc.__ri + ' in 3 s)');
  assert.ok(proc.__rl >= 20, 'levelled gate is recomputed per hop (got ' + proc.__rl + ' in 3 s)');
  assert.equal(typeof proc.sumBlocksAll, 'number', 'running sum of all blocks exists');
  const expected = Array.from(proc.blocks).slice(0, proc.blockCount).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(proc.sumBlocksAll - expected) < 1e-9, 'running sum matches the block window');
});
