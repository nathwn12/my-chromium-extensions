'use strict';

/* global require, process, __dirname */


const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

const SR = 48000;
const SECONDS = 4.5;
const WIN_FROM = 1.5;
const WIN_TO = 4.5;
const TOLERANCE_DB = 0.5;
const INTENSITIES = [0, 0.25, 0.5, 0.75, 1];
const SPEEDS = [0.6, 0.7, 0.85, 1, 1.15, 1.3];
const OFF_GRID = [0.1, 0.35, 0.6, 0.85, 0.95];

const failures = [];
function check(name, condition, detail) {
  if (condition) {
    console.log('ok   ' + name);
    return;
  }
  const message = name + (detail ? ' (' + detail + ')' : '');
  failures.push(message);
  console.log('FAIL ' + message);
}

const WORKLET_PATH = path.join(__dirname, '..', 'dattorro-worklet.js');
const CONTENT_PATH = path.join(__dirname, '..', 'content-script.js');
const workletSrc = fs.readFileSync(WORKLET_PATH, 'utf8');
const contentSrc = fs.readFileSync(CONTENT_PATH, 'utf8');

function db(x) {
  return 20 * Math.log10(Math.max(1e-12, x));
}


function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start === -1) return '';
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return '';
}

function loadLevels() {
  const table = (contentSrc.match(/const WET_TRANSFER_BY_INTENSITY = \[[^\]]*\];/) || [])[0] || '';
  const headroom = (contentSrc.match(/const MIX_HEADROOM = ([0-9.]+);/) || [])[0] || '';
  const pieces = [
    table,
    headroom,
    extractFunction(contentSrc, 'computeDattorroParams'),
    extractFunction(contentSrc, 'computePostParams'),
    extractFunction(contentSrc, 'wetTransferForIntensity'),
    extractFunction(contentSrc, 'computeMixLevels'),
  ];
  if (pieces.some((piece) => !piece)) return null;
  const factory = new Function(
    'state',
    pieces.join('\n') + '\nreturn { computeMixLevels, wetTransferForIntensity, WET_TRANSFER_BY_INTENSITY, MIX_HEADROOM };'
  );
  const loaded = factory({ lastNonzeroIntensity: 0.5 });
  return {
    triple: (intensity) => loaded.computeMixLevels(intensity),
    transfer: loaded.wetTransferForIntensity,
    table: loaded.WET_TRANSFER_BY_INTENSITY,
    headroom: loaded.MIX_HEADROOM,
  };
}


function renderWorkerMain() {
  const { parentPort, workerData } = require('worker_threads');
  const workletSrc = workerData.workletSrc;
  function loadWorkletClass(sr) {
    const factory = new Function(
      'sampleRate',
      'AudioWorkletProcessor',
      'registerProcessor',
      workletSrc + '\nreturn DattorroReverbProcessor;'
    );
    const StubBase = class {
      constructor() {
        this.port = { onmessage: null, postMessage() {} };
      }
    };
    let cls = null;
    factory(sr, StubBase, (name, c) => {
      void name;
      cls = c;
    });
    return cls;
  }
  function renderWet(params, input) {
    const Cls = loadWorkletClass(workerData.sr);
    const p = new Cls();
    p.handleMessage({ type: 'setParams', params });
    const out = new Float32Array(input.length);
    let done = 0;
    const block = 1024;
    while (done < input.length) {
      const n = Math.min(block, input.length - done);
      const oL = new Float32Array(n);
      const oR = new Float32Array(n);
      p.process([[input.subarray(done, done + n), input.subarray(done, done + n)]], [[oL, oR]]);
      out.set(oL, done);
      done += n;
    }
    return out;
  }
  parentPort.on('message', (job) => {
    try {
      const wet = renderWet(job.params, job.input);
      parentPort.postMessage({ id: job.id, wet: wet }, [wet.buffer]);
    } catch (err) {
      parentPort.postMessage({ id: job.id, error: String((err && err.stack) || err) });
    }
  });
}

const renderPool = { workers: [], idle: [], queue: [], inFlight: new Map(), nextId: 1, failure: null };

function failRenderPool(err) {
  if (!renderPool.failure) renderPool.failure = err;
  const queued = renderPool.queue.splice(0);
  for (const job of queued) job.reject(renderPool.failure);
  for (const entry of renderPool.inFlight.values()) entry.job.reject(renderPool.failure);
  renderPool.inFlight.clear();
}

function pumpRenderPool() {
  while (renderPool.idle.length > 0 && renderPool.queue.length > 0) {
    const worker = renderPool.idle.pop();
    const job = renderPool.queue.shift();
    renderPool.inFlight.set(job.id, { job: job, worker: worker });
    worker.postMessage({ id: job.id, params: job.params, input: job.input });
  }
}

function ensureRenderPool() {
  if (renderPool.workers.length > 0) return;
  const count = Math.min(16, Math.max(1, os.cpus().length || 1));
  const code = '(' + renderWorkerMain.toString() + ')();';
  for (let i = 0; i < count; i++) {
    const worker = new Worker(code, { eval: true, workerData: { workletSrc: workletSrc, sr: SR } });
    worker.on('message', (msg) => {
      const entry = renderPool.inFlight.get(msg.id);
      if (!entry) return;
      renderPool.inFlight.delete(msg.id);
      renderPool.idle.push(worker);
      if (msg.error) entry.job.reject(new Error(msg.error));
      else entry.job.resolve(msg.wet);
      pumpRenderPool();
    });
    worker.on('error', (err) => failRenderPool(err));
    worker.on('exit', (code) => {
      if (code !== 0) failRenderPool(new Error('render worker exited with code ' + code));
    });
    renderPool.workers.push(worker);
    renderPool.idle.push(worker);
  }
}

function submitRender(params, input) {
  if (renderPool.failure) return Promise.reject(renderPool.failure);
  ensureRenderPool();
  return new Promise((resolve, reject) => {
    renderPool.queue.push({ id: renderPool.nextId++, params: params, input: input, resolve: resolve, reject: reject });
    pumpRenderPool();
  });
}

function renderMany(jobs) {
  return Promise.all(jobs.map((job) => submitRender(job.params, job.input)));
}

async function shutdownRenderPool() {
  const workers = renderPool.workers.splice(0);
  renderPool.idle.length = 0;
  await Promise.all(workers.map((worker) => worker.terminate()));
}


function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalise(src, peak) {
  let max = 0;
  for (let n = 0; n < src.length; n++) if (Math.abs(src[n]) > max) max = Math.abs(src[n]);
  const scale = max > 0 ? peak / max : 0;
  for (let n = 0; n < src.length; n++) src[n] *= scale;
  return src;
}

function musicLike(seconds, peak) {
  const total = Math.floor(SR * seconds);
  const rand = mulberry32(0xa11ce);
  const src = new Float32Array(total);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let n = 0; n < total; n++) {
    const w = rand() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    src[n] = b0 + b1 + b2 + w * 0.1848;
  }
  return normalise(src, peak);
}

function darkMaterial(seconds, peak) {
  const total = Math.floor(SR * seconds);
  const rand = mulberry32(0x5eed);
  const src = new Float32Array(total);
  let y1 = 0;
  let y2 = 0;
  for (let n = 0; n < total; n++) {
    const w = rand() * 2 - 1;
    y1 += 0.05 * (w - y1);
    y2 += 0.05 * (y1 - y2);
    src[n] = y2 * 4 + 0.35 * Math.sin((2 * Math.PI * 110 * n) / SR);
  }
  return normalise(src, peak);
}

function resample(src, rate, total) {
  const out = new Float32Array(total);
  const last = src.length - 1;
  for (let n = 0; n < total; n++) {
    const pos = n * rate;
    if (pos >= last) {
      out[n] = 0;
      continue;
    }
    const i0 = Math.floor(pos);
    out[n] = src[i0] + (src[i0 + 1] - src[i0]) * (pos - i0);
  }
  return out;
}

function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, buf.length));
}

function peakOf(buf) {
  let m = 0;
  for (let i = 0; i < buf.length; i++) if (Math.abs(buf[i]) > m) m = Math.abs(buf[i]);
  return m;
}

function spreadOf(values) {
  return Math.max.apply(null, values) - Math.min.apply(null, values);
}


const windowFrom = Math.floor(SR * WIN_FROM);
const windowTo = Math.floor(SR * WIN_TO);

async function measure(triple, material, peakLevel, intensities, speeds) {
  const total = Math.floor(SR * SECONDS);
  const src = material(SECONDS * 1.4, peakLevel);
  const jobs = [];
  for (const speed of speeds) {
    const input = speed === 1 ? src.subarray(0, total) : resample(src, speed, total);
    for (const intensity of intensities) {
      jobs.push({ speed: speed, intensity: intensity, input: input, mix: triple(intensity) });
    }
  }
  const wets = await renderMany(jobs.map((job) => ({ params: job.mix.params, input: job.input })));
  const rows = [];
  let worstPeak = 0;
  for (let k = 0; k < jobs.length; k++) {
    const job = jobs[k];
    const wet = wets[k];
    const out = new Float32Array(job.input.length);
    for (let n = 0; n < job.input.length; n++) out[n] = job.mix.dry * job.input[n] + job.mix.comp * wet[n];
    const level = db(rms(out.subarray(windowFrom, windowTo)));
    const peak = peakOf(out);
    worstPeak = Math.max(worstPeak, peak);
    rows.push({ speed: job.speed, intensity: job.intensity, level: level, peak: peak, dry: job.mix.dry, comp: job.mix.comp });
  }
  return { rows: rows, worstPeak: worstPeak };
}

function printTable(rows, intensities) {
  console.log('     speed  ' + intensities.map((i) => 'i=' + i.toFixed(2) + '   ').join(''));
  for (const speed of SPEEDS) {
    const cells = rows
      .filter((r) => r.speed === speed)
      .map((r) => r.level.toFixed(2) + '  ');
    if (cells.length) console.log('     ' + speed.toFixed(2) + '   ' + cells.join(''));
  }
}

async function reportTransfer(triple, material) {
  const total = Math.floor(SR * SECONDS);
  const input = material(SECONDS * 1.4, 0.5).subarray(0, total);
  const inLevel = rms(input.subarray(windowFrom, windowTo));
  const mixes = INTENSITIES.filter((i) => i > 0).map((intensity) => ({ intensity: intensity, mix: triple(intensity) }));
  const wets = await renderMany(mixes.map((entry) => ({ params: entry.mix.params, input: input })));
  const cells = mixes.map((entry, idx) => {
    const wet = wets[idx];
    const mix = entry.mix;
    const k = rms(wet.subarray(windowFrom, windowTo)) / (mix.params.wetGain * inLevel);
    return 'i=' + entry.intensity.toFixed(2) + ' k=' + k.toFixed(4) + ' comp=' + mix.comp.toFixed(3);
  });
  console.log('     wet transfer at speed 1.00: ' + cells.join(' | '));
}

async function main() {
  const shipped = loadLevels();
  check('0a. the shipped mix code is readable', Boolean(shipped), 'computeMixLevels / transfer table not found');
  if (!shipped) {
    console.error('FAILURES: ' + failures.length);
    process.exitCode = 1;
    return;
  }

  const dryRamps = contentSrc.match(/rampGain\(controller\.dryGain\.gain,\s*[^;]+\);/g) || [];
  const compRamps = contentSrc.match(/rampGain\(controller\.reverbCompGain\.gain,\s*[^;]+\);/g) || [];
  const applyBlock = extractFunction(contentSrc, 'applyMixLevels');
  check(
    '0b. one writer ramps both mix gains through the owner',
    dryRamps.length === 1 &&
      compRamps.length === 1 &&
      dryRamps[0].indexOf('levels.dry') !== -1 &&
      compRamps[0].indexOf('levels.comp') !== -1 &&
      applyBlock.indexOf('levels.dry') !== -1 &&
      applyBlock.indexOf('levels.comp') !== -1,
    'dry=' + JSON.stringify(dryRamps) + ' comp=' + JSON.stringify(compRamps)
  );
  check(
    '0c. the equal-power dry formula exists once, inside the owner',
    (contentSrc.match(/Math\.sqrt\(Math\.max\(0, 1 - wet \* wet\)\)/g) || []).length === 1 &&
      extractFunction(contentSrc, 'computeMixLevels').indexOf('Math.sqrt(Math.max(0, 1 - wet * wet))') !== -1,
    'the dry complement is written out at more than one site'
  );
  check(
    '0d. every call site goes through the owner',
    extractFunction(contentSrc, 'updateWetChain').indexOf('computeMixLevels') !== -1 &&
      extractFunction(contentSrc, 'updateWetChain').indexOf('applyMixLevels') !== -1 &&
      extractFunction(contentSrc, 'alignBeforeAudible').indexOf('computeMixLevels') !== -1 &&
      extractFunction(contentSrc, 'alignBeforeAudible').indexOf('applyMixLevels') !== -1,
    'a call site computes its own levels'
  );
  check(
    '0e. the compensation stage sits between the tank and master',
    contentSrc.indexOf('dattorroNode.connect(reverbCompGain);') !== -1 &&
      contentSrc.indexOf('reverbCompGain.connect(masterGain);') !== -1 &&
      contentSrc.indexOf('dattorroNode.connect(masterGain);') === -1,
    'the wet path is not wired through reverbCompGain'
  );
  check(
    '0f. masterGain carries media.volume or a zero dip only',
    (contentSrc.match(/rampGain\(controller\.masterGain\.gain,\s*[^;]+\);/g) || []).every(
      (site) => site.indexOf('media.volume') !== -1 ||
        site.indexOf('controller.media.volume') !== -1 ||
        /rampGain\(controller\.masterGain\.gain,\s*0,/.test(site)
    ) && contentSrc.indexOf('masterGain.gain.value = 0;') !== -1,
    'a mix value reaches masterGain'
  );

  const mixBody = extractFunction(contentSrc, 'computeMixLevels');
  check(
    '0g. the mix headroom is one constant, applied to both halves of the mix',
    Number.isFinite(shipped.headroom) &&
      shipped.headroom > 0 &&
      shipped.headroom <= 1 &&
      (contentSrc.match(/const MIX_HEADROOM = /g) || []).length === 1 &&
      mixBody.indexOf('MIX_HEADROOM * Math.sqrt') !== -1 &&
      mixBody.indexOf('MIX_HEADROOM / wetTransferForIntensity') !== -1,
    'headroom=' + shipped.headroom
  );

  const triple = shipped.triple;
  const headroom = shipped.headroom;
  console.log(
    '     mix headroom ' + headroom.toFixed(3) + ' (' + db(headroom).toFixed(2) + ' dB) | transfer table k=[' +
      shipped.table.map((k) => k.toFixed(4)).join(' ') + ']'
  );
  console.log(
    '     wet=[' + INTENSITIES.map((i) => triple(i).params.wetGain.toFixed(3)).join(' ') +
      '] dry=[' + INTENSITIES.map((i) => triple(i).dry.toFixed(3)).join(' ') +
      '] comp=[' + INTENSITIES.map((i) => triple(i).comp.toFixed(3)).join(' ') + ']'
  );

  const primary = await measure(triple, musicLike, 0.5, INTENSITIES, SPEEDS);
  await reportTransfer(triple, musicLike);
  console.log('\nprimary material, output RMS in dBFS (input peak 0.5):');
  printTable(primary.rows, INTENSITIES);
  const total = spreadOf(primary.rows.map((r) => r.level));
  console.log('     whole-matrix spread: ' + total.toFixed(2) + ' dB, peak ' + primary.worstPeak.toFixed(3));
  check(
    '1. no slider setting changes the output level by more than ' + TOLERANCE_DB + ' dB',
    total <= TOLERANCE_DB,
    'spread ' + total.toFixed(2) + ' dB'
  );

  for (const speed of SPEEDS) {
    const sp = spreadOf(primary.rows.filter((r) => r.speed === speed).map((r) => r.level));
    check(
      '2. reverb intensity is level-neutral at speed ' + speed.toFixed(2),
      sp <= TOLERANCE_DB,
      'spread ' + sp.toFixed(2) + ' dB'
    );
  }
  for (const intensity of INTENSITIES) {
    const sp = spreadOf(primary.rows.filter((r) => r.intensity === intensity).map((r) => r.level));
    check(
      '3. speed is level-neutral at intensity ' + intensity.toFixed(2),
      sp <= TOLERANCE_DB,
      'spread ' + sp.toFixed(2) + ' dB'
    );
  }

  const atZero = primary.rows.filter((r) => r.intensity === 0 && r.speed === 1)[0];
  const atOne = primary.rows.filter((r) => r.intensity === 1 && r.speed === 1)[0];
  const inputLevel = (() => {
    const total2 = Math.floor(SR * SECONDS);
    const src = musicLike(SECONDS * 1.4, 0.5).subarray(0, total2);
    return db(rms(src.subarray(windowFrom, windowTo)));
  })();
  console.log(
    '     input RMS ' + inputLevel.toFixed(2) + ' dBFS  i=0 ' + atZero.level.toFixed(2) +
      '  i=1 ' + atOne.level.toFixed(2)
  );
  const trimmedInput = inputLevel + db(headroom);
  check(
    '4. intensity 0 is the input level after the constant mix trim, and nothing else',
    Math.abs(atZero.level - trimmedInput) <= 0.05,
    'delta ' + (atZero.level - trimmedInput).toFixed(3) + ' dB'
  );
  check(
    '5. intensity 1 holds the same level as intensity 0',
    Math.abs(atOne.level - atZero.level) <= TOLERANCE_DB,
    'delta ' + (atOne.level - atZero.level).toFixed(2) + ' dB'
  );
  check('6. the wet path is compensated, never attenuated', triple(1).comp >= 1, 'comp ' + triple(1).comp.toFixed(3));
  check('7. nothing clips at input peak 0.5', primary.worstPeak <= 1, 'peak ' + primary.worstPeak.toFixed(3));
  const hot = await measure(triple, musicLike, 0.9, INTENSITIES, SPEEDS);
  const hotCell = hot.rows.filter((r) => r.intensity === 1 && r.speed === 1)[0];
  const hotWorst = hot.rows.reduce((worst, row) => (row.peak > worst.peak ? row : worst), hot.rows[0]);
  console.log(
    '     peak at input 0.9: full wet ' + hotCell.peak.toFixed(3) + ' (speed 1.00), worst cell ' +
      hotWorst.peak.toFixed(3) + ' (speed ' + hotWorst.speed.toFixed(2) + ', i=' + hotWorst.intensity.toFixed(2) + ')'
  );
  check(
    '7b. a hot master at full wet stays below unity',
    hotCell.peak <= 0.99,
    'peak ' + hotCell.peak.toFixed(3)
  );
  check(
    '7c. no cell of the hot matrix reaches unity',
    hotWorst.peak <= 0.99,
    'peak ' + hotWorst.peak.toFixed(3) + ' at speed ' + hotWorst.speed + ', intensity ' + hotWorst.intensity
  );

  const offGrid = await measure(triple, musicLike, 0.5, [0, ...OFF_GRID], [1]);
  console.log(
    '     off-grid intensities: ' +
      offGrid.rows.map((r) => 'i=' + r.intensity.toFixed(2) + ' ' + r.level.toFixed(2)).join('  ')
  );
  const offGridSpread = spreadOf(offGrid.rows.map((r) => r.level));
  check(
    '8. the level is flat between the measured quarter points too',
    offGridSpread <= TOLERANCE_DB,
    'spread ' + offGridSpread.toFixed(2) + ' dB'
  );

  const legacy = (intensity) => {
    const mix = triple(intensity);
    return { params: mix.params, dry: mix.dry, comp: 1 };
  };
  const control = await measure(legacy, musicLike, 0.5, INTENSITIES, [1]);
  const controlSpread = spreadOf(control.rows.map((r) => r.level));
  console.log(
    '     control (comp=1) intensity spread: ' + controlSpread.toFixed(2) + ' dB | ' +
      control.rows.map((r) => r.level.toFixed(2)).join(' ')
  );
  check(
    '9. the harness is sensitive: uncompensated mix breaches the tolerance',
    controlSpread > TOLERANCE_DB,
    'control spread only ' + controlSpread.toFixed(2) + ' dB'
  );

  const dark = await measure(triple, darkMaterial, 0.5, INTENSITIES, SPEEDS);
  console.log('\ndark material, output RMS in dBFS (input peak 0.5):');
  printTable(dark.rows, INTENSITIES);
  const darkReference = dark.rows.filter((r) => r.speed === 1);
  const darkSpread = spreadOf(darkReference.map((r) => r.level));
  console.log(
    '     intensity spread at speed 1.00: ' + darkSpread.toFixed(2) +
      ' dB | whole matrix ' + spreadOf(dark.rows.map((r) => r.level)).toFixed(2) + ' dB (tonal mode at 1.15)'
  );
  check(
    '10. dark material is level-neutral across intensity at the reference speed',
    darkSpread <= 2.5,
    'spread ' + darkSpread.toFixed(2) + ' dB'
  );

  check(
    '11. maximum intensity keeps a strong direct signal and a capped wet send',
    triple(1).dry >= 0.65 && triple(1).params.wetGain <= 0.6 + 1e-12,
    'dry=' + triple(1).dry.toFixed(3) + ' wet=' + triple(1).params.wetGain.toFixed(3)
  );

  if (failures.length > 0) {
    console.error('FAILURES: ' + failures.length);
    process.exitCode = 1;
  } else {
    console.log('all level-flatness checks passed');
  }
}

main().then(
  () => shutdownRenderPool(),
  async (err) => {
    console.error('FAIL harness error (' + String((err && err.stack) || err) + ')');
    process.exitCode = 1;
    await shutdownRenderPool();
  }
);
