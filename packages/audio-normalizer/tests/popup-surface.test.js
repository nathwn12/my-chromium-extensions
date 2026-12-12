const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

// This package is "type": "commonjs", so import.meta.url is a syntax error here;
// pathToFileURL(__filename) is the equivalent URL base for the relative read.
const html = readFileSync(new URL('../popup.html', pathToFileURL(__filename)), 'utf8');

const PRESERVED_IDS = [
  'hostname',
  'status-pill',
  'status-text',
  'toggle',
  'gain-slider',
  'gain-value',
  'target-slider',
  'target-value',
  'ceiling-slider',
  'ceiling-value',
  'reset-btn',
  'exclude-btn',
];

test('popup: every QA-read id appears exactly once', () => {
  for (const id of PRESERVED_IDS) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `#${id} appears exactly once`);
  }
});

test('popup: no preset or Speech/Boost copy survives', () => {
  assert.doesNotMatch(html, /data-preset/);
  assert.doesNotMatch(html, /Speech|Boost/);
});

test('popup: dark accent matches settings and icon, and the sheet is linked', () => {
  const css = readFileSync(new URL('../popup.css', pathToFileURL(__filename)), 'utf8');
  const options = readFileSync(new URL('../options.html', pathToFileURL(__filename)), 'utf8');
  const icon = readFileSync(new URL('../assets/icon.svg', pathToFileURL(__filename)), 'utf8');
  assert.match(css, /--accent:\s*light-dark\([^,]+,\s*#F0A63C\)/, 'the dark accent is amber');
  assert.match(options, /--accent:\s*#F0A63C/, 'settings uses the same amber');
  assert.match(icon, /stroke="#F0A63C"/, 'the generated icon uses the same amber');
  assert.match(html, /href="popup\.css"/, 'the popup loads its own accent sheet');
});

test('popup: mark carries the three-bar level meter glyph', () => {
  const mark = (html.match(/<span class="mark"[\s\S]*?<\/span>/) || [])[0];
  assert.ok(mark, 'the header has a mark tile');
  assert.match(mark, /viewBox="0 0 20 20"/);
  assert.match(mark, /M5 7 L5 13 M10 3 L10 17 M15 5\.5 L15 14\.5/);
  assert.doesNotMatch(html, /icons\/icon24\.png/, 'the header no longer loads a PNG');
});

test('popup: icons exist at every manifest size', () => {
  const root = new URL('../', pathToFileURL(__filename));
  for (const size of [16, 24, 32, 48, 128]) {
    const png = readFileSync(new URL('icons/icon' + size + '.png', root));
    assert.equal(png.readUInt32BE(16), size, 'icon' + size + ' width');
    assert.equal(png.readUInt32BE(20), size, 'icon' + size + ' height');
  }
});

test('popup: Reset and the exclude control are the only two buttons', () => {
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) || [];
  assert.equal(buttons.length, 2, 'exactly two buttons in the popup');
  assert.match(buttons[0], /id="reset-btn"/, 'Reset sits first');
  assert.match(buttons[0], />\s*Reset\s*</, 'with a visible Reset label');
  assert.match(buttons[1], /id="exclude-btn"/);
  assert.match(buttons[1], />\s*Exclude site\s*</, 'with a visible Exclude label');
  assert.doesNotMatch(html, /data-preset/, 'no preset buttons');
});

test('popup: exactly three sliders — trim, loudness target, limiter ceiling', () => {
  const ranges = html.match(/<input type="range"/g) || [];
  assert.equal(ranges.length, 3, 'exactly three sliders and nothing else new');
  assert.match(html, /<label for="target-slider">Loudness target<\/label>/);
  assert.match(html, /id="target-slider" min="-23" max="-11" step="1"/);
  assert.match(html, /<label for="gain-slider">Output trim<\/label>/);
  assert.match(html, /<label for="ceiling-slider">Limiter ceiling<\/label>/);
  assert.match(html, /id="ceiling-slider" min="-6" max="-0\.5" step="0\.5"/);
  assert.doesNotMatch(html, /<select\b/);
});
