# Console strip

One neutral control deck. One accent per extension. The cog is always top-left.
The kit is files only. `tokens.css` and `components.css` are vendored
byte-for-byte. `preview.html` is the demo page and never ships.

## Palette

| Token | Hex |
| --- | --- |
| `--bg` | `#0F1218` |
| `--surface` | `#171C25` |
| `--line` | `#262E3C` |
| `--text` | `#E8EBF2` |
| `--muted` | `#8A93A6` |
| `--danger` | `#F26D6D` |

## Accent map

| Extension | `--accent` |
| --- | --- |
| slowed-reverb | `#FF7A9C` (light `#D94A75`) |
| presence-suite | `#5B6CFF` |
| audio-normalizer | `#F0A63C` |

An extension sets only `--accent` on `:root` in its own stylesheet, loaded
after `tokens.css`. The kit default is the presence value.

The accent appears only on the mark tile, the status dot, the slider fill and
the focus ring. No gradients.

## Type

One family: `ui-sans-serif, system-ui, "Segoe UI", sans-serif`.
Title 13px/600. Body 12px/400. Caption 11px/500. Tabular numerals. No all-caps
labels.

## Layout

Popup 360px. Content padding 14px, 8px grid. Header 44px: cog first, 16px icon
in a 28px hit area; mark tile 20px, radius 6, 12% accent fill; name 13px/600;
status pill right. Card radius 12px, 1px border, 12px padding. Slider 4px track
and 14px thumb. Toggle 36x20. Focus ring 2px with 2px offset.

Header order is fixed: cog, mark, name, status. The cog is the first element in
every `<header>`.

Settings page: 560px max, back arrow top-left, title 15px/600, sections as
cards, Diagnostics last. The cog opens this page. Diagnostics live there, never
in the main UI.

## Status pill

Dot 6px plus 11px/500 label. Active: accent text and 12% accent fill. Off:
muted. Starting: accent label with a pulsing dot only. Error uses
`--danger`.

## Motion

120ms transitions. No entrance animations. Reduced motion removes the toggle
transition and the starting dot pulse.

## Do

- Put the cog first in the header, with an accessible name and no visible text.
- Use one accent per extension from the map.
- Keep controls neutral; use the accent only where the whitelist allows.
- Put diagnostics in the last card of the settings page.

## Do not

- Do not use gradients, shadows or a second accent.
- Do not use all-caps labels or a second font family.
- Do not move the cog or show diagnostics in the popup.
- Do not add entrance animations or redefine kit tokens in a package sheet.

## Reconciliation

Source: \`packages/presence-suite/ui-kit/{tokens,components}.css\`. All five
vendored copies are byte-identical. Each rule below was read with its full
context before the canonical kit changed.

### Popup width

Vendored context:

\`\`\`css
body {
  margin: 0;
  width: 320px;
  background: var(--bg);
  color: var(--ink);
  font: var(--text-md)/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
\`\`\`

Evidence: no local package stylesheet sets \`width: 320px\`. The only other
mentions are historical changelog prose: \`packages/slowed-reverb/CHANGELOG.md:276\`
and \`packages/audio-normalizer/CHANGELOG.md:165\` say "320px grid". Decision:
canonical stays 360px. A package that needs 320px must declare
\`body { width: 320px }\` in its own \`popup.css\` or \`options.css\`. The
override never goes in the vendored copy.

### Connected pill dot

Vendored context:

\`\`\`css
.pill[data-state="connected"]::before,
.pill[data-state="active"]::before,
.pill[data-tone="connected"]::before,
.pill[data-tone="active"]::before {
  border-radius: 50%;
}
\`\`\`

Evidence: \`packages/audio-normalizer/popup.js:654\` sets
\`dataset.state = 'connected'\`; \`packages/presence-suite/test/options.test.mjs:93\`
asserts \`onHost.dataset.state === "connected"\`;
\`packages/youtube-music-presence/options.css:35\` styles
\`.host[data-state="connected"]\`. The state is real. The selector group is now
in canonical \`components.css\`.

### Forced colors

Vendored context:

\`\`\`css
@media (forced-colors: active) {
  .pill,
  .card,
  .source,
  .field input,
  .field textarea,
  .btn,
  .btn-primary,
  .toggle input {
    border-color: CanvasText;
  }

  .toggle input::before {
    background: CanvasText;
  }

  .toggle input:checked {
    background: Highlight;
    border-color: Highlight;
  }

  .toggle input:checked::before {
    background: Canvas;
  }

  input[type="range"] {
    background: CanvasText;
  }

  input[type="range"]::-webkit-slider-thumb,
  input[type="range"]::-moz-range-thumb {
    background: Highlight;
    border-color: CanvasText;
  }
}
\`\`\`

Owner: the shared kit, not one extension. The block is now in canonical
\`components.css\`, with \`.settings-cog\`, \`.back\`, \`.mark\` and \`.slider\`
added.

### Light and dark tokens

Vendored context:

\`\`\`css
:root {
  color-scheme: light dark;

  --bg: light-dark(#f4f3ef, #16171b);
  --card: light-dark(#ffffff, #23252b);
  --line: light-dark(#ddd8d0, #33363d);
  --line-strong: light-dark(#8f8b84, #737a87);
\`\`\`

Evidence: all five \`popup.html\` files declare
\`<meta name="color-scheme" content="light dark">\`. Four extensions set
\`--accent\` as a \`light-dark()\` pair.
\`packages/audio-normalizer/CHANGELOG.md:76\` says the pair keeps contrast in
both schemes. \`packages/audio-normalizer/options.html:6\` forces dark locally.
Light mode is real. Canonical \`tokens.css\` now declares \`light dark\` and
gives \`--bg\`, \`--surface\`, \`--line\`, \`--text\`, \`--muted\`, \`--danger\`
and \`--accent\` \`light-dark()\` pairs. The dark values remain the Console
strip palette; the light values are the reconciliation addition.

## Sync order

1. Reconcile canonical files first. This file records that step.
2. Run \`node --test packages/ui-kit/settings-cog.test.mjs\` and
   \`node --check\` on kit scripts.
3. Owners declare a local 320px override only if their popup needs it.
4. Run \`node scripts/ui-kit-sync.mjs\` to overwrite vendored copies.
5. Run \`node scripts/ui-kit-check.mjs\` and the kit test again.

Do not sync before step 3. Sync copies bytes and overwrites vendored rules.
