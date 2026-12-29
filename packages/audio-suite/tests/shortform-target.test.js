'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'audio', 'normalizer-worklet.js'), 'utf8').replace(/\r\n/g, '\n');
const SR = 48000;
const BLOCK = 128;

function loadProcessor(source = SRC, rate = SR) {
  let Captured = null;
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
  return proc;
}

const templateCache = new Map();
function blockTemplate(amp, freq) {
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
  for (let q = 0; q < quanta; q++) proc.process([[inL]], [[outL]]);
  return proc;
}

function driveSilence(proc, seconds) {
  const quanta = Math.round((SR * seconds) / BLOCK);
  const inL = new Float32Array(BLOCK);
  const outL = new Float32Array(BLOCK);
  for (let q = 0; q < quanta; q++) proc.process([[inL]], [[outL]]);
  return proc;
}

let lufsAtUnit = null;
const ampCache = new Map();
function amplitudeForLufs(targetLufs) {
  if (ampCache.has(targetLufs)) return ampCache.get(targetLufs);
  if (lufsAtUnit === null) {
    const probe = drive(newProcessor(), 0.1, 12);
    lufsAtUnit = probe.integratedLufs - 20 * Math.log10(0.1);
  }
  const amp = Math.pow(10, (targetLufs - lufsAtUnit) / 20);
  const check = drive(newProcessor(), amp, 6);
  assert.ok(Math.abs(check.integratedLufs - targetLufs) <= 0.3,
    'amplitude solver is exact: asked for ' + targetLufs + ' LUFS, meter reads '
    + check.integratedLufs.toFixed(2));
  ampCache.set(targetLufs, amp);
  return amp;
}

const appliedDb = (proc) => proc.currentLoudnessDb + proc.currentAgcDb;

test('shortform cut: a loud hook after a quiet intro is cut within 0.5 s, not blasted at the intro boost', () => {
  const proc = newProcessor({ targetLufs: -16 });
  drive(proc, amplitudeForLufs(-30), 1);
  assert.ok(appliedDb(proc) > 5, 'the quiet intro is boosted (applied ' + appliedDb(proc).toFixed(2) + ' dB)');
  drive(proc, amplitudeForLufs(-6), 0.5);
  assert.ok(appliedDb(proc) <= -3,
    'the loud hook is already cut 0.5 s in, not still boosted (applied ' + appliedDb(proc).toFixed(2) + ' dB)');
});

test('shortform boost: a quiet main part after a louder intro reaches boost within 1.5 s', () => {
  const proc = newProcessor({ targetLufs: -16 });
  drive(proc, amplitudeForLufs(-20), 0.5);
  drive(proc, amplitudeForLufs(-34), 1.5);
  assert.ok(appliedDb(proc) >= 8,
    'the quiet main part is audibly boosted 1.5 s in (applied ' + appliedDb(proc).toFixed(2) + ' dB)');
});

test('program change: the next quiet item re-converges fast, with no gain step at the reset instant', () => {
  const proc = newProcessor({ targetLufs: -16 });
  drive(proc, amplitudeForLufs(-6), 15);
  const before = appliedDb(proc);
  assert.ok(before < -5, 'the loud item is cut (applied ' + before.toFixed(2) + ' dB)');
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  assert.ok(Math.abs(appliedDb(proc) - before) <= 0.05,
    'no gain step at the reset instant: ' + before.toFixed(3) + ' -> ' + appliedDb(proc).toFixed(3) + ' dB');
  drive(proc, amplitudeForLufs(-30), 2);
  assert.ok(appliedDb(proc) >= 12,
    'the quiet next item is nearly re-boosted 2 s after the change (applied ' + appliedDb(proc).toFixed(2) + ' dB)');
});

test('long program: a loud transient does not yank the gain down within 0.4 s (live stays slow)', () => {
  const proc = newProcessor({ targetLufs: -16 });
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1, live: true } });
  drive(proc, amplitudeForLufs(-30), 12);
  const before = appliedDb(proc);
  assert.ok(before > 10, 'the quiet program has converged up (applied ' + before.toFixed(2) + ' dB)');
  drive(proc, amplitudeForLufs(-6), 0.4);
  const drop = before - appliedDb(proc);
  assert.ok(drop <= 7,
    'a 0.4 s loud transient moves a long program by at most 7 dB, not a plunge (dropped '
    + drop.toFixed(2) + ' dB to ' + appliedDb(proc).toFixed(2) + ' dB)');
});

function drivePeak(proc, amp, seconds) {
  const quanta = Math.round((SR * seconds) / BLOCK);
  const inL = blockTemplate(amp, 1000);
  const outL = new Float32Array(BLOCK);
  let peak = 0;
  for (let q = 0; q < quanta; q++) {
    proc.process([[inL]], [[outL]]);
    for (const v of outL) { const a = Math.abs(v); if (a > peak) peak = a; }
  }
  return peak;
}

test('scroll fling: rapid program switches hold the gain (limiter still protects), dwell then converges', () => {
  const proc = newProcessor({ targetLufs: -16 });
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  drive(proc, amplitudeForLufs(-30), 12);
  const held = appliedDb(proc);
  assert.ok(held > 10, 'the dwelling program converged up (applied ' + held.toFixed(2) + ' dB)');

  const ceilingLin = Math.pow(10, -1 / 20);
  let generation = 1;
  const flingAmps = [
    amplitudeForLufs(-6), amplitudeForLufs(-30), amplitudeForLufs(-9),
    amplitudeForLufs(-24), amplitudeForLufs(-6), amplitudeForLufs(-30),
  ];
  for (let i = 0; i < flingAmps.length; i++) {
    generation += 1;
    proc.port.onmessage({ data: { type: 'reset-program', generation } });
    const peak = drivePeak(proc, flingAmps[i], 0.2);
    assert.ok(peak <= ceilingLin * 1.01,
      'the limiter ceiling still protects during the fling (peak ' + peak.toFixed(3) + ')');
    if (i > 0) {
      assert.ok(Math.abs(appliedDb(proc) - held) <= 1.5,
        'gain holds during the fling instead of chasing each item (held ' + held.toFixed(2)
        + ' dB, now ' + appliedDb(proc).toFixed(2) + ' dB)');
    }
  }

  drive(proc, amplitudeForLufs(-30), 2);
  assert.ok(appliedDb(proc) >= 12,
    'after the fling, a dwelling quiet program fast-converges (applied ' + appliedDb(proc).toFixed(2) + ' dB)');
});

test('dwell on a loud short clip at -23 LUFS converges measurably within 2 s', () => {
  const proc = newProcessor({ targetLufs: -23 });
  proc.port.onmessage({ data: { type: 'reset-program', generation: 1 } });
  drive(proc, amplitudeForLufs(-30), 6);
  let generation = 1;
  for (const amp of [amplitudeForLufs(-6), amplitudeForLufs(-30), amplitudeForLufs(-12)]) {
    generation += 1;
    proc.port.onmessage({ data: { type: 'reset-program', generation } });
    drive(proc, amp, 0.2);
  }
  drive(proc, amplitudeForLufs(-6), 2);
  assert.ok(appliedDb(proc) <= -14,
    'the dwelling loud clip is cut toward the -23 target (applied ' + appliedDb(proc).toFixed(2) + ' dB, need about -17 dB)');
});
