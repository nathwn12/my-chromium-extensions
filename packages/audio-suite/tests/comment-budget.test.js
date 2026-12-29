'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

test('background docblock prose stays under a 16% budget', () => {
  const blocks = [...src.matchAll(/\/\*[\s\S]*?\*\//g)];
  const chars = blocks.reduce((sum, m) => sum + m[0].length, 0);
  const ratio = chars / src.length;
  assert.ok(ratio < 0.16, 'docblock ratio ' + ratio.toFixed(3) + ' (before trim: 0.212)');
  assert.ok(src.includes('FAIL CLOSED'), 'invariant text survives the trim');
  assert.ok(src.includes('must never'), 'the registration invariant survives the trim');
});
