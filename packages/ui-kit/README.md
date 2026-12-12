# ui-kit

The single canonical design system for `my-chromium-extensions`. It is files
only: two stylesheets, no build step and no runtime styling JS. Every extension
vendors byte-identical copies of `tokens.css` and `components.css` into
`packages/<name>/ui-kit/`. Those copies are committed static files.
`preview.html` is the demo page and never ships.

The suite signature is Console strip. Read `signature.md` for the palette,
accent map, layout and the do and do-not list.

| File | Role |
| --- | --- |
| `tokens.css` | Console strip palette, scales and product-identity tokens. Load first. |
| `components.css` | Popup and settings primitives. Load second. |
| `preview.html` | Demo page at 360px and 560px. Eyeball only. |
| `signature.md` | Signature rules, accent map and do and do-not list. |
| `settings-cog.test.mjs` | Kit tests. Run with `node --test`. |
| `../scripts/ui-kit-sync.mjs` | Dev tool: copies the two CSS files byte-for-byte into each `ui-kit/` directory. |
| `../scripts/ui-kit-check.mjs` | Gate: hash drift, link order, token and class redefinition. |

## Consume

Link both kit sheets before the package sheet:

```html
<meta name="color-scheme" content="dark">
<link rel="stylesheet" href="ui-kit/tokens.css">
<link rel="stylesheet" href="ui-kit/components.css">
<link rel="stylesheet" href="popup.css">
```

Set `--accent` on `:root` in your own sheet. Do not redefine other kit
tokens or kit classes.

## Header contract

The cog comes first, then the mark and name, then the status pill last.

```html
<header>
  <button type="button" class="settings-cog" aria-label="Settings" title="Settings">
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z"/>
      <path d="M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"/>
    </svg>
  </button>
  <span class="mark" aria-hidden="true"></span>
  <h1 class="name">Name</h1>
  <span class="pill" data-tone="active">Active</span>
</header>
```

## Settings page

The cog opens a dedicated settings page. Use a back arrow top-left, a 15px/600
title and sections as cards. Put Diagnostics last. Never show diagnostics in
the popup or the main UI.

## Add a new extension

1. Run `bun scripts/new-extension.mjs <kebab-name> --title "<Title>"` to scaffold the
   package: manifest, popup, options, background, content script, vendored kit
   CSS, placeholder icons, and a manifest test. Or create `packages/<name>/ui-kit/`
   by hand and link both sheets as above.
2. Set your `--accent` from the map in `signature.md`.
3. Run `node scripts/ui-kit-sync.mjs` and `node scripts/ui-kit-check.mjs`.
4. Run `node --test packages/ui-kit/settings-cog.test.mjs`.
