import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const kit = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(kit, name), "utf8");
const tokens = read("tokens.css");
const css = read("components.css");
const preview = read("preview.html");
const docs = read("README.md");
const signature = read("signature.md");
const cogs = (text) =>
  [...text.matchAll(/<button\b[^>]*class="settings-cog"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
const headers = (text) =>
  [...text.matchAll(/<header\b[^>]*>([\s\S]*?)<\/header>/g)].map((m) => m[1]);

test("cog has an accessible name and no visible text", () => {
  const snippets = [...cogs(preview), ...cogs(docs)];
  assert.ok(snippets.length >= 2);
  for (const snippet of snippets) {
    assert.match(snippet, /aria-label="Settings"/);
    assert.match(snippet, /title="Settings"/);
    assert.equal(snippet.replace(/<[^>]*>/g, "").trim(), "");
  }
});

test("cog is first in header, before mark, name and status", () => {
  const bodies = headers(preview);
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.equal(body.trimStart().match(/^<([a-z]+)/i)?.[1], "button");
  const cog = body.indexOf("settings-cog");
  const mark = body.indexOf('class="mark"');
  const name = body.indexOf('class="name"');
  const status = body.indexOf('class="pill"');
  assert.ok(cog >= 0 && cog < mark && mark < name && name < status);
});

test("cog and controls have a focus ring", () => {
  assert.match(css, /\.settings-cog:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/);
  assert.match(css, /:where\([^)]*\):focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/);
  assert.match(tokens, /--focus-ring:\s*2px solid var\(--accent\)/);
  assert.match(tokens, /--focus-offset:\s*2px/);
});

test("no all-caps labels", () => {
  assert.doesNotMatch(css, /text-transform\s*:\s*uppercase/i);
  assert.doesNotMatch(preview, /text-transform\s*:\s*uppercase/i);
  const labels = [...preview.matchAll(/<(?:h1|h2|span|p)\b[^>]*>([^<]+)<\/(?:h1|h2|span|p)>/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  assert.ok(labels.length > 0);
  for (const label of labels) assert.doesNotMatch(label, /\b[A-Z]{3,}\b/);
});

test("palette and accent map match the signature", () => {
  for (const hex of ["#0F1218", "#171C25", "#262E3C", "#E8EBF2", "#8A93A6", "#F26D6D"])
    assert.ok(tokens.includes(hex), hex + " missing from tokens.css");
  for (const [name, hex] of [
    ["slowed-reverb", "#FF7A9C"],
    ["presence-suite", "#5B6CFF"],
    ["audio-normalizer", "#F0A63C"],
  ]) {
    assert.ok(signature.includes(name), name + " missing from signature.md");
    assert.ok(signature.includes(hex), hex + " missing from signature.md");
  }
});

test("geometry matches Console strip", () => {
  assert.match(css, /body\s*\{[^}]*width:\s*360px/);
  assert.match(css, /header,\s*\.settings-header\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.settings-cog\s*\{[^}]*width:\s*var\(--control-h\)[^}]*height:\s*var\(--control-h\)/);
  assert.match(css, /\.mark\s*\{[^}]*width:\s*20px/);
  assert.match(css, /\.slider\s*\{[^}]*height:\s*4px/);
  assert.match(css, /width:\s*14px;\s*height:\s*14px/);
  assert.match(css, /\.toggle input\s*\{[^}]*width:\s*36px;[^}]*height:\s*20px/);
  assert.match(css, /\.settings\s*\{[^}]*max-width:\s*560px/);
  assert.match(css, /\.settings-title\s*\{[^}]*font-size:\s*15px/);
});

test("settings shell has back arrow and diagnostics last", () => {
  const settings = preview.match(/<main class="popup settings"[\s\S]*?<\/main>/)?.[0];
  assert.ok(settings);
  assert.match(settings, /class="back"/);
  assert.match(settings, /class="settings-title"/);
  const cards = [...settings.matchAll(/<section class="card[^"]*"/g)].map((m) => m[0]);
  assert.ok(cards.length >= 2);
  assert.match(cards.at(-1), /diagnostics/);
  assert.match(signature, /Diagnostics last/);
});

test("motion is 120ms with reduced-motion opt-out", () => {
  assert.match(tokens, /--dur:\s*120ms/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  const animations = [...css.matchAll(/animation:\s*([^;]+)/g)].map((m) => m[1]);
  assert.ok(animations.length > 0);
  assert.ok(animations.every((value) => value.includes("sig-pulse") || value === "none"));
});

test("forced-colors keeps borders and controls visible", () => {
  const block = css.match(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(block, "forced-colors block missing");
  for (const value of ["CanvasText", "Highlight", "Canvas"])
    assert.ok(block.includes(value), value + " missing");
  for (const selector of [".pill", ".card", ".source", ".field input", ".field textarea", ".btn", ".btn-primary", ".toggle input", 'input[type="range"]'])
    assert.ok(block.includes(selector), selector + " missing");
  assert.match(block, /\.slider::before\s*\{[^}]*background:\s*Highlight/);
});

test("tokens support light and dark", () => {
  assert.match(tokens, /color-scheme:\s*light dark/);
  for (const prefix of ["--bg: light-dark(", "--surface: light-dark(", "--line: light-dark(", "--text: light-dark(", "--muted: light-dark(", "--danger: light-dark(", "--accent: light-dark("])
    assert.ok(tokens.includes(prefix), prefix + " missing");
  assert.match(tokens, /#0F1218/);
});

test("legacy connected pill state keeps its dot", () => {
  assert.match(css, /\.pill\[data-state="connected"\]::before/);
  assert.match(css, /\.pill\[data-state="active"\]::before/);
  assert.match(css, /\.pill\[data-tone="connected"\]::before/);
  assert.match(css, /\.pill\[data-tone="active"\]::before\s*\{[^}]*border-radius:\s*50%/);
});

test("mark glyph uses the accent with a round 1.75 stroke", () => {
  const mark = css.match(/\.mark\s*\{[^}]*\}/)?.[0];
  assert.ok(mark);
  assert.match(mark, /color:\s*var\(--accent\)/);
  const glyph = css.match(/\.mark svg\s*\{[^}]*\}/)?.[0];
  assert.ok(glyph);
  assert.match(glyph, /stroke-width:\s*1\.75/);
  assert.match(glyph, /stroke-linecap:\s*round/);
  assert.match(glyph, /stroke-linejoin:\s*round/);
});
