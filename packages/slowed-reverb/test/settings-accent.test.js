'use strict';

/* global require, __dirname */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PACKAGES = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function darkAccent(css) {
  const match = /--accent\s*:\s*(?:light-dark\(\s*[^,]+,\s*([^)]+?)\s*\)|([^;]+?))\s*;/.exec(css);
  assert.ok(match, 'an --accent declaration exists');
  return (match[1] || match[2]).trim().toUpperCase();
}

const CASES = [
  {
    name: 'slowed',
    product: 'slowed-reverb',
    settings: 'options.css',
    source: ':root {\n  --accent: light-dark(#D94A75, #FF7A9C);\n}',
    accent: '#FF7A9C',
  },
  {
    name: 'presence',
    product: 'presence-suite',
    settings: 'options.css',
    source: ':root {\n  --accent: #5B6CFF;\n}',
    accent: '#5B6CFF',
  },
  {
    name: 'audio',
    product: 'audio-normalizer',
    settings: 'options.html',
    source: ':root { --accent: #F0A63C; }',
    accent: '#F0A63C',
  },
];

for (const entry of CASES) {
  test(entry.name + ': settings dark accent equals product accent', () => {
    const dir = path.join(PACKAGES, entry.product);
    const settings = read(path.join(dir, entry.settings));
    const popup = read(path.join(dir, 'popup.css'));
    assert.ok(settings.includes(entry.source), 'accent source: ' + entry.source);
    assert.equal(darkAccent(settings), entry.accent, 'settings accent');
    assert.equal(darkAccent(popup), entry.accent, 'popup accent');
  });
}

test('slowed: settings loads the product sheet after both kit sheets', () => {
  const html = read(path.join(__dirname, '..', 'options.html'));
  const links = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(links, ['ui-kit/tokens.css', 'ui-kit/components.css', 'options.css']);
  assert.doesNotMatch(html, /<style\b/i, 'no inline stylesheet');
});
