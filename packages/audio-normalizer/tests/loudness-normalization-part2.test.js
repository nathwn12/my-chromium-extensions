'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'audio', 'normalizer-worklet.js'), 'utf8').replace(/\r\n/g, '\n');
const SR = 48000;
const BLOCK = 128;
const TARGET_LUFS = -16;

function loadProcessor(source = SRC, rate = SR) {
  let Captured = null;
  // Same-realm load: the identical source runs with the same sandbox globals.
  // A vm context deoptimizes the per-sample DSP loop ~6x (cross-realm typed
  // arrays); outputs are bit-identical (verified against the vm loader).
  new Function('sampleRate', 'registerProcessor', 'AudioWorkletProcessor', 'console', source)(
    rate,
    (_name, cls) => { Captured = cls; },
    class {
      constructor() { this.port = { onmessage: null, postMessage() {} }; }
    },
    console,
  );
  assert.ok(Captured, 'registerProcessor was called');
  return Captured;
}

const Proc = loadProcessor();

function newProcessor(opts = {}) {
  const proc = new Proc();
  proc.port.onmessage({ data: { type: 'set-gain-db', gainDb: opts.gainDb ?? 0 } });
  if (opts.targetLufs !== undefined) {
    proc.port.onmessage({ data: { type: 'set-target-lufs', targetLufs: opts.targetLufs } });
  }
  if (opts.ceilingDb !== undefined) {
    proc.port.onmessage({ data: { type: 'set-ceiling-db', ceilingDb: opts.ceilingDb } });
  }
  return proc;
}

const templateCache = new Map();
function blockTemplate(amp, freq) {
  // drive() historically fills each block with block-local phase, so every
  // block carries identical samples. Cache that one block per (amp, freq);
  // the worklet only reads its input, so reuse is bit-identical.
  const key = amp + '|' + freq;
  let tpl = templateCache.get(key);
  if (!tpl) {
    tpl = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) tpl[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
    templateCache.set(key, tpl);
  }
  return tpl;
}

function drive(proc, amp, seconds, freq = 1000) {
  const quanta = Math.round((SR * seconds) / BLOCK);
  const inL = blockTemplate(amp, freq);
  const outL = new Float32Array(BLOCK);
  for (let q = 0; q < quanta; q++) {
    proc.process([[inL]], [[outL]]);
  }
  return proc;
}

let lufsAtUnit = null;
function calibrate() {
  const probe = drive(newProcessor(), 0.1, 12);
  lufsAtUnit = probe.integratedLufs - 20 * Math.log10(0.1);
}
const ampCache = new Map();
function amplitudeForLufs(targetLufs) {
  if (lufsAtUnit === null) calibrate();
  if (ampCache.has(targetLufs)) return ampCache.get(targetLufs);
  const amp = Math.pow(10, (targetLufs - lufsAtUnit) / 20);
  const check = drive(newProcessor(), amp, 12);
  assert.ok(Math.abs(check.integratedLufs - targetLufs) <= 0.2,
    'amplitude solver is exact: asked for ' + targetLufs + ' LUFS, meter reads '
    + check.integratedLufs.toFixed(2));
  ampCache.set(targetLufs, amp);
  return amp;
}

test('short quiet clip: a -30 LUFS program reaches within 1 LU of -16 by 2.0 s', () => {
  const amp = amplitudeForLufs(-30);
  const proc = newProcessor();
  const totalQuanta = Math.round((SR * 5) / BLOCK);
  const at2sQuanta = Math.round((SR * 2.0) / BLOCK);
  let lufsAt2s = NaN;
  const inL = blockTemplate(amp, 1000);
  const outL = new Float32Array(BLOCK);
  for (let q = 0; q < totalQuanta; q++) {
    proc.process([[inL]], [[outL]]);
    if (q === at2sQuanta - 1) {
      lufsAt2s = proc.integratedLufsLev + proc.currentLoudnessDb;
    }
  }
  const lufsEnd = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(lufsAt2s - TARGET_LUFS) <= 1.0,
    'short quiet clip reaches target by 2.0 s: ' + lufsAt2s.toFixed(2) + ' LUFS at 2.0 s, '
    + lufsEnd.toFixed(2) + ' LUFS at end of 5 s clip (target ' + TARGET_LUFS
    + ', tol +-1 LU)');
});

test('very quiet program: the boost ceiling still reaches the target', () => {
  const amp = amplitudeForLufs(-43);
  const proc = drive(newProcessor(), amp, 30);
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'very quiet output reaches target: ' + outputLufs.toFixed(2) + ' LUFS (target ' + TARGET_LUFS + ')');
});

test('feed reset retains the gated integrated measurement as the session anchor', () => {
  const amp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), amp, 20);
  assert.ok(proc.hasGated, 'the integrated meter is gated on before the reset');
  assert.ok(proc.blockCount > 0, 'gating blocks exist before the reset');
  const integratedBefore = proc.integratedLufs;
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  assert.ok(Number.isFinite(proc.carriedIntegratedLufs),
    'the reset retains a finite integrated anchor instead of discarding it');
  assert.ok(proc.carriedBlockCount > 0, 'the retained anchor keeps its gated block count');
  assert.ok(Math.abs(proc.carriedIntegratedLufs - integratedBefore) <= 0.5,
    'the retained anchor equals the pre-reset measurement: '
    + proc.carriedIntegratedLufs.toFixed(2) + ' vs ' + integratedBefore.toFixed(2) + ' LUFS');
  assert.equal(proc.reportedIntegratedLufs(), proc.carriedIntegratedLufs,
    'the meter still reports the retained measurement, never a cold -Infinity');
});

test('loud after quiet (scroll): the next loud element is cut, not boosted', () => {
  const quietAmp = amplitudeForLufs(-30);
  const loudAmp = amplitudeForLufs(-6);
  const proc = drive(newProcessor(), quietAmp, 20);
  assert.ok(proc.currentLoudnessDb + proc.currentAgcDb > 0, 'the first (quiet) element is boosted');
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  drive(proc, loudAmp, 30);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied < 0, 'a loud element after a quiet one is gained down');
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'loud-after-quiet reaches target: ' + outputLufs.toFixed(2) + ' LUFS (target ' + TARGET_LUFS + ')');
});

test('K-weighting sanity: a low-band tone reads less loud than a mid-band tone at equal amplitude', () => {
  const mid = drive(newProcessor(), 0.5, 15).integratedLufs;
  const low = drive(newProcessor(), 0.5, 15, 50).integratedLufs;
  assert.ok(low < mid - 3,
    '50 Hz reads well below 1 kHz at equal amplitude: ' + low.toFixed(2)
    + ' vs ' + mid.toFixed(2) + ' LUFS');
});

test('a boost earned by a quiet item does not carry onto the next item', () => {
  const quietAmp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), quietAmp, 25);
  const carried = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(carried > 3, 'the quiet item is genuinely boosted before the boundary ('
    + carried.toFixed(2) + ' dB)');
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  const afterReset = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(afterReset <= 0.05,
    'the positive carry is dropped at the boundary, not held: ' + carried.toFixed(2)
    + ' -> ' + afterReset.toFixed(2) + ' dB');
});

test('a loud passage following a quiet one stops being boosted, fast', () => {
  const quietAmp = amplitudeForLufs(-30);
  const loudAmp = amplitudeForLufs(-6);
  const proc = drive(newProcessor(), quietAmp, 20);
  assert.ok(proc.currentLoudnessDb + proc.currentAgcDb > 3, 'the quiet passage is boosted');
  drive(proc, loudAmp, 0.8);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied <= 1.0,
    'after 0.8 s of loud content the boost is withdrawn (applied ' + applied.toFixed(2) + ' dB)');
});

test('per-site target: at -23 LUFS the same loud program is cut harder than at -16', () => {
  const amp = amplitudeForLufs(-6);
  const at16 = drive(newProcessor({ targetLufs: -16 }), amp, 25);
  const at23 = drive(newProcessor({ targetLufs: -23 }), amp, 25);
  const applied16 = at16.currentLoudnessDb + at16.currentAgcDb;
  const applied23 = at23.currentLoudnessDb + at23.currentAgcDb;
  assert.ok(applied23 < applied16 - 4,
    'more negative applied gain at -23: ' + applied16.toFixed(2) + ' dB at -16 vs ' + applied23.toFixed(2) + ' dB at -23');
});

test('per-site target: boost is still withheld at or above the target', () => {
  const amp = amplitudeForLufs(-20);
  const proc = drive(newProcessor({ targetLufs: -23 }), amp, 15);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied <= 0.1, 'no positive gain above a -23 target: applied ' + applied.toFixed(2) + ' dB');
});
