'use strict';
// Loudness normalization behavior tests: worklet-level numeric proof through the REAL
// worklet DSP (audio/normalizer-worklet.js). Silent: no browser, no audio device, no
// playback. AudioWorkletProcessor/sampleRate/registerProcessor are stubbed in a Node vm
// and process() is driven with synthetic Float32Array blocks (repo AGENTS.md pattern).
//
// Behavior contract (context/audio-normalizer-loudness-2026-12-09/spec.md, addendum):
//   loud signal  -> cut binds to the -16 LUFS target
//   quiet signal -> boost reaches the target after warm AND after reset + re-warm
//   a feed program reset preserves the gated integrated measurement
//   the applied gain never carries across elements; measurement carries, gain re-derives
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'audio', 'normalizer-worklet.js'), 'utf8').replace(/\r\n/g, '\n');
const SR = 48000;
const BLOCK = 128;
const TARGET_LUFS = -16;

function loadProcessor(source = SRC, rate = SR) {
  let Captured = null;
  const sandbox = {
    sampleRate: rate,
    console,
    registerProcessor: (_name, cls) => { Captured = cls; },
    AudioWorkletProcessor: class {
      constructor() { this.port = { onmessage: null, postMessage() {} }; }
    },
  };
  vm.runInContext(source, vm.createContext(sandbox), { filename: 'normalizer-worklet.js' });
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

// Drive a steady sine through the worklet. Returns the processor.
function drive(proc, amp, seconds, freq = 1000) {
  const quanta = Math.round((SR * seconds) / BLOCK);
  for (let q = 0; q < quanta; q++) {
    const inL = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) inL[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
    proc.process([[inL]], [[outL]]);
  }
  return proc;
}

// Amplitude for a desired input LUFS. K-weighted loudness of a steady tone scales exactly
// with 20*log10(amplitude), so one probe at a reference amplitude calibrates the constant
// and every further amplitude is solved analytically. Each level is verified once against
// the worklet's own integrated meter before it is used, so a wrong constant fails loudly.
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

test('loud program: cut binds to the -16 LUFS target', () => {
  const amp = amplitudeForLufs(-6);
  const proc = drive(newProcessor(), amp, 25);
  const needed = TARGET_LUFS - proc.integratedLufsLev;
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied < 0, 'a loud program is gained DOWN, not up (applied ' + applied.toFixed(2) + ' dB)');
  assert.ok(Math.abs(proc.currentLoudnessDb - needed) <= 0.2,
    'cut binds to target: applied ' + proc.currentLoudnessDb.toFixed(2) + ' dB, needed ' + needed.toFixed(2) + ' dB');
});

test('quiet program: boost reaches the target after warm', () => {
  const amp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), amp, 30);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied > 0, 'a quiet program is gained UP (applied ' + applied.toFixed(2) + ' dB)');
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'quiet output reaches target: ' + outputLufs.toFixed(2) + ' LUFS (target ' + TARGET_LUFS + ')');
});

test('loud then quiet in one program: levelled output excludes the held AGC offset', () => {
  const loudAmp = amplitudeForLufs(-6);
  const quietAmp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), loudAmp, 10);
  drive(proc, quietAmp, 18);
  assert.ok(Math.abs(proc.currentAgcDb) > 1,
    'the AGC offset is demonstrably nonzero at the sample point (currentAgcDb '
    + proc.currentAgcDb.toFixed(2) + ' dB)');
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'levelled output reaches target without the AGC offset: ' + outputLufs.toFixed(2)
    + ' LUFS (target ' + TARGET_LUFS + ', currentAgcDb ' + proc.currentAgcDb.toFixed(2) + ' dB)');
  const doubleCountedLufs = outputLufs + proc.currentAgcDb;
  assert.ok(Math.abs(doubleCountedLufs - TARGET_LUFS) > 0.5,
    'adding the AGC offset again would miss the target: ' + doubleCountedLufs.toFixed(2)
    + ' LUFS (target ' + TARGET_LUFS + ')');
});

test('short quiet clip: a -30 LUFS program reaches within 1 LU of -16 by 2.0 s', () => {
  const amp = amplitudeForLufs(-30);
  const proc = newProcessor();
  const totalQuanta = Math.round((SR * 5) / BLOCK);
  const at2sQuanta = Math.round((SR * 2.0) / BLOCK);
  let lufsAt2s = NaN;
  for (let q = 0; q < totalQuanta; q++) {
    const inL = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) inL[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / SR);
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

test('boost ceiling boundary: a -46 LUFS program reaches target with exactly +30 dB', () => {
  const amp = amplitudeForLufs(-46);
  const proc = drive(newProcessor(), amp, 30);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(applied >= 29.5,
    'the +30 dB boundary boost is actually used (applied ' + applied.toFixed(2) + ' dB)');
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'a -46 LUFS program reaches target at the +30 dB boundary: ' + outputLufs.toFixed(2) + ' LUFS');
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

test('feed reset keeps the carried anchor OUT of the gain paths', () => {
  const amp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), amp, 20);
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  assert.equal(proc.integratedLufs, -Infinity,
    'the active AGC reference is per-program, so a carried anchor cannot bias it');
  assert.equal(proc.hasGated, false, 'the active integrated gate re-arms per program');
  assert.equal(proc.blockCount, 0, 'the active gating history re-arms per program');
  assert.equal(proc.integratedLufsLev, -Infinity,
    'the levelled slow-loop history is per-program, never inherited');
  assert.equal(proc.hasGatedLev, false, 'the levelled gate re-arms per program');
  assert.equal(proc.programCold, true, 'the fast onset probe re-arms on a new program');
});

test('feed reset: the applied gain does not move at the reset instant', () => {
  const amp = amplitudeForLufs(-6);
  const proc = drive(newProcessor(), amp, 20);
  const appliedBefore = proc.currentLoudnessDb + proc.currentAgcDb;
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  const appliedAfter = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(Math.abs(appliedAfter - appliedBefore) <= 0.05,
    'no gain step at the reset instant: ' + appliedBefore.toFixed(3) + ' -> ' + appliedAfter.toFixed(3) + ' dB');
});

test('quiet after loud (scroll): the next quiet element re-derives gain and reaches target', () => {
  const loudAmp = amplitudeForLufs(-9);
  const quietAmp = amplitudeForLufs(-30);
  const proc = drive(newProcessor(), loudAmp, 15);
  const loudGain = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(loudGain < 0, 'the first (loud) element is cut');
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  drive(proc, quietAmp, 30);
  const applied = proc.currentLoudnessDb + proc.currentAgcDb;
  assert.ok(applied > 0, 'the quiet element is boosted, not left at the previous cut');
  const outputLufs = proc.integratedLufsLev + proc.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'quiet-after-loud reaches target: ' + outputLufs.toFixed(2) + ' LUFS (target ' + TARGET_LUFS + ')');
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

test('cold probe: a louder program is cut fast, and the quiet side still reaches target', () => {
  // The cold probe is deliberately cut-only (desired = min(carried, probe)). Making it
  // bidirectional was measured to break SPEC_FEED F3 (+5.952 dB at 250 ms against a
  // 1.5 dB bound) and the QUIET anti-jump gate, so the quiet side is lifted by the slow
  // loop instead. This test binds the whole cold contract, not just one direction.
  const quietAmp = amplitudeForLufs(-30);
  const loudAmp = amplitudeForLufs(-6);

  // A quiet cold program must not jump above unity during the 400 ms cold window.
  const cold = newProcessor();
  const coldQuanta = Math.round((SR * 0.4) / BLOCK);
  let maxColdGain = -Infinity;
  for (let q = 0; q < coldQuanta; q++) {
    const inL = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) inL[i] = quietAmp * Math.sin((2 * Math.PI * 1000 * i) / SR);
    cold.process([[inL]], [[outL]]);
    const applied = cold.currentLoudnessDb + cold.currentAgcDb;
    if (applied > maxColdGain) maxColdGain = applied;
  }
  assert.ok(maxColdGain <= 0.1,
    'no positive jump inside the cold window (max applied ' + maxColdGain.toFixed(3) + ' dB)');

  // A louder program after a quiet one is caught by the fast onset probe.
  const proc = drive(newProcessor(), quietAmp, 20);
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  const quanta = Math.round((SR * 0.25) / BLOCK);
  for (let q = 0; q < quanta; q++) {
    const inL = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) inL[i] = loudAmp * Math.sin((2 * Math.PI * 1000 * i) / SR);
    proc.process([[inL]], [[outL]]);
  }
  assert.ok(proc.currentLoudnessDb + proc.currentAgcDb < 0,
    'a louder next program is already cutting at 250 ms, not still boosted');

  // And the quiet side converges to target through the slow loop.
  const settled = drive(newProcessor(), quietAmp, 30);
  const outputLufs = settled.integratedLufsLev + settled.currentLoudnessDb;
  assert.ok(Math.abs(outputLufs - TARGET_LUFS) <= 0.5,
    'the quiet side reaches target without a cold-window boost: ' + outputLufs.toFixed(2) + ' LUFS');
});

test('K-weighting sanity: a low-band tone reads less loud than a mid-band tone at equal amplitude', () => {
  const mid = drive(newProcessor(), 0.5, 15).integratedLufs;
  const low = drive(newProcessor(), 0.5, 15, 50).integratedLufs;
  assert.ok(low < mid - 3,
    '50 Hz reads well below 1 kHz at equal amplitude: ' + low.toFixed(2)
    + ' vs ' + mid.toFixed(2) + ' LUFS');
});

// --- never-louder contract (2026-12-12) ------------------------------------
// Positive gain is bounded by the true-peak headroom the raw input leaves, and
// a boost earned by a quiet item never carries onto the next item.

// A burst train: 50 ms at `peak` every 250 ms. High crest, so the program sits
// at/above target while its peaks leave almost no headroom.
function driveBurst(proc, peak, seconds) {
  const quanta = Math.round((SR * seconds) / BLOCK);
  const period = Math.round(SR / 4);
  const burst = Math.round(SR * 0.05);
  let maxTotal = -Infinity;
  let maxAppliedNormAgc = -Infinity;
  for (let q = 0; q < quanta; q++) {
    const inL = new Float32Array(BLOCK);
    const outL = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      const n = (q * BLOCK + i) % period;
      inL[i] = n < burst ? peak * Math.sin((2 * Math.PI * 400 * n) / SR) : 0;
    }
    proc.process([[inL]], [[outL]]);
    const total = proc.appliedTotalDb;
    if (total > maxTotal) maxTotal = total;
    const normAgc = proc.currentLoudnessDb + proc.currentAgcDb;
    if (normAgc > maxAppliedNormAgc) maxAppliedNormAgc = normAgc;
  }
  return { proc, maxTotal, maxAppliedNormAgc };
}

test('a user trim never stacks positive gain past the true-peak headroom', () => {
  const proc = newProcessor({ gainDb: 12 });
  const { maxTotal, maxAppliedNormAgc } = driveBurst(proc, 0.95, 20);
  assert.ok(proc.inputPeakTrack > 0.5, 'the raw input peak is tracked ('
    + proc.inputPeakTrack.toFixed(3) + ')');
  const allowed = Math.max(0, -1 - 0.7 - 20 * Math.log10(proc.inputPeakTrack));
  assert.ok(maxTotal <= allowed + 0.05,
    'total positive gain stays inside the headroom: max ' + maxTotal.toFixed(2)
    + ' dB, headroom ' + allowed.toFixed(2) + ' dB');
  assert.ok(maxAppliedNormAgc <= 0.05,
    'at-or-above-target content gets no positive norm/AGC gain: max '
    + maxAppliedNormAgc.toFixed(2) + ' dB');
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

test('per-site ceiling: -6 dB caps a hot program below the -1 ceiling, with no sample above it', () => {
  const peakFor = (ceilingDb) => {
    const proc = newProcessor({ gainDb: 12, ceilingDb });
    let peak = 0;
    let above = 0;
    const rail = Math.pow(10, ceilingDb / 20);
    const quanta = Math.round((SR * 3) / BLOCK);
    for (let q = 0; q < quanta; q++) {
      const inL = new Float32Array(BLOCK);
      const outL = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) inL[i] = 0.95 * Math.sin((2 * Math.PI * 1000 * i) / SR);
      proc.process([[inL]], [[outL]]);
      for (const v of outL) {
        const a = Math.abs(v);
        if (a > peak) peak = a;
        if (a > rail * 1.000001) above++;
      }
    }
    return { peakDb: 20 * Math.log10(peak), above };
  };
  const at1 = peakFor(-1);
  const at6 = peakFor(-6);
  assert.ok(at6.above === 0, 'zero samples above the -6 ceiling (got ' + at6.above + ')');
  assert.ok(at6.peakDb <= -5.9, 'sample peak at/below -6 dB: ' + at6.peakDb.toFixed(2));
  assert.ok(at1.peakDb <= -0.9, 'sample peak at/below -1 dB: ' + at1.peakDb.toFixed(2));
  assert.ok(at6.peakDb < at1.peakDb - 3, 'ceiling knob moves the cap: -6 peak ' + at6.peakDb.toFixed(2) + ' vs -1 peak ' + at1.peakDb.toFixed(2));
});

test('worklet clamps set-target-lufs and set-ceiling-db messages in-processor', () => {
  const proc = newProcessor();
  proc.port.onmessage({ data: { type: 'set-target-lufs', targetLufs: 999 } });
  proc.port.onmessage({ data: { type: 'set-ceiling-db', ceilingDb: 999 } });
  assert.equal(proc.targetLufsDb, -11);
  assert.equal(proc.targetLufs, -11);
  assert.equal(proc.ceilingDb, -0.5);
  proc.port.onmessage({ data: { type: 'set-target-lufs', targetLufs: -999 } });
  proc.port.onmessage({ data: { type: 'set-ceiling-db', ceilingDb: -999 } });
  assert.equal(proc.targetLufsDb, -23);
  assert.equal(proc.ceilingDb, -6);
  proc.port.onmessage({ data: { type: 'set-target-lufs', targetLufs: NaN } });
  proc.port.onmessage({ data: { type: 'set-ceiling-db', ceilingDb: Infinity } });
  assert.equal(proc.targetLufsDb, -23, 'non-finite target message ignored');
  assert.equal(proc.ceilingDb, -6, 'non-finite ceiling message ignored');
});

test('reset-program preserves per-site target and ceiling; meter carries both', () => {
  const proc = newProcessor({ targetLufs: -20, ceilingDb: -3 });
  const sent = [];
  proc.port.postMessage = (m) => sent.push({ ...m });
  proc.port.onmessage({ data: { type: 'set-metering', enabled: true } });
  drive(proc, 0.3, 2);
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  assert.equal(proc.targetLufsDb, -20, 'target survives reset');
  assert.equal(proc.ceilingDb, -3, 'ceiling survives reset');
  drive(proc, 0.3, 1);
  const meters = sent.filter((m) => m.type === 'meter');
  assert.ok(meters.length > 0, 'meter snapshots posted');
  const last = meters[meters.length - 1];
  assert.equal(last.targetLufs, -20, 'meter carries targetLufs');
  assert.equal(last.ceilingDb, -3, 'meter carries ceilingDb');
});
