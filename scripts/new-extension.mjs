#!/usr/bin/env node
// Scaffold a new MV3 extension package with the shell every package repeats:
// manifest, popup, options, background hello handler, mount-guarded content
// script, vendored ui-kit CSS, placeholder icons, and a manifest test.
// Usage: bun scripts/new-extension.mjs <kebab-name> [--title "<Title>"] [--root <dir>]
// Refuses a non-kebab name (exit 2) and an existing packages/<name> dir (exit 1).

import { deflateSync } from "node:zlib";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const KEBAB_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const ACCENT = "#5B6CFF";
const VERSION = "0.1.0";
const SIZES = [16, 32, 48, 128];

const USAGE = [
  "new-extension - scaffold packages/<kebab-name>/ with the shared extension shell",
  "",
  'Usage: bun scripts/new-extension.mjs <kebab-name> [--title "<Title>"] [--root <dir>]',
  "",
  "  <kebab-name>      lowercase kebab-case package name, e.g. my-extension",
  '  --title "<Title>" display name for manifest and pages (default: title-cased name)',
  "  --root <dir>      repository root (default: this script's repository)",
].join("\n");

export function defaultTitle(name) {
  return name
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function camelName(name) {
  const parts = name.split("-");
  return parts[0] + parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fail(message, code) {
  console.error(`new-extension: ${message}`);
  process.exit(code);
}

export function parseArgs(argv) {
  let name = null;
  let title = null;
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE + "\n");
      process.exit(0);
    } else if (arg === "--title") {
      if (!argv[i + 1]) fail("--title needs a value", 2);
      title = argv[++i];
    } else if (arg.startsWith("--title=")) {
      title = arg.slice("--title=".length);
    } else if (arg === "--root") {
      if (!argv[i + 1]) fail("--root needs a directory", 2);
      root = resolve(argv[++i]);
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else if (arg.startsWith("-")) {
      fail(`unknown argument ${arg}`, 2);
    } else if (name === null) {
      name = arg;
    } else {
      fail(`unexpected argument ${arg}`, 2);
    }
  }
  if (!name) fail("missing <kebab-name>\n" + USAGE, 2);
  if (!KEBAB_RE.test(name))
    fail(`"${name}" is not a kebab-case name (lowercase words joined by single hyphens, starting with a letter)`, 2);
  if (title !== null && !title.trim()) fail("--title needs a non-empty value", 2);
  return { name, title: title === null ? defaultTitle(name) : title.trim(), root };
}

// Placeholder PNG encoder, mirroring scripts/icons.mjs: a dark rounded tile
// with one accent dot glyph. Replace by registering a glyph in
// scripts/icons.mjs for suite-style production icons.
const TILE = { x: 1.5, y: 1.5, w: 17, h: 17, r: 4.5 };
const TILE_RGB = [0x0b, 0x0f, 0x14];
const DOT_RGB = [0x5b, 0x6c, 0xff];
const DOT = { x: 10, y: 10, r: 3 };

function insideTile(x, y) {
  const x0 = TILE.x, y0 = TILE.y;
  const x1 = TILE.x + TILE.w, y1 = TILE.y + TILE.h;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + TILE.r), x1 - TILE.r);
  const cy = Math.min(Math.max(y, y0 + TILE.r), y1 - TILE.r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= TILE.r ** 2;
}

function raster(size) {
  const pixels = Buffer.alloc(size * size * 4, 0);
  const scale = size / 20;
  const SS = 4;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let tileHits = 0;
      let dotHits = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const x = (px + (sx + 0.5) / SS) / scale;
          const y = (py + (sy + 0.5) / SS) / scale;
          if (!insideTile(x, y)) continue;
          tileHits += 1;
          if ((x - DOT.x) ** 2 + (y - DOT.y) ** 2 <= DOT.r * DOT.r) dotHits += 1;
        }
      }
      if (tileHits === 0) continue;
      const frac = dotHits / tileHits;
      const offset = (py * size + px) * 4;
      for (let c = 0; c < 3; c += 1) {
        pixels[offset + c] = Math.round(TILE_RGB[c] + (DOT_RGB[c] - TILE_RGB[c]) * frac);
      }
      pixels[offset + 3] = Math.round((tileHits / (SS * SS)) * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])), 8 + data.length);
  return out;
}

function encodePNG(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = size * 4;
  const raw = Buffer.alloc(size * (1 + stride), 0);
  for (let y = 0; y < size; y += 1) {
    pixels.copy(raw, y * (1 + stride) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function iconSvg() {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">',
    '  <rect x="1.5" y="1.5" width="17" height="17" rx="4.5" fill="#0B0F14"/>',
    '  <circle cx="10" cy="10" r="3" fill="#5B6CFF"/>',
    "</svg>",
    "",
  ].join("\n");
}

function iconsMap() {
  const out = {};
  for (const size of SIZES) out[String(size)] = `icons/icon${size}.png`;
  return out;
}

function manifestFor(title) {
  return {
    manifest_version: 3,
    name: title,
    short_name: title,
    version: VERSION,
    description: `TODO: describe what ${title} does.`,
    icons: iconsMap(),
    permissions: ["storage", "activeTab"],
    host_permissions: ["https://*/*", "http://*/*"],
    background: { service_worker: "background.js" },
    action: {
      default_icon: iconsMap(),
      default_title: title,
      default_popup: "popup.html",
    },
    options_ui: { page: "options.html", open_in_tab: true },
    content_scripts: [
      {
        matches: ["https://*/*", "http://*/*"],
        js: ["content-script.js"],
        run_at: "document_idle",
      },
    ],
  };
}

function packageJsonFor(name) {
  return {
    name,
    private: true,
    version: VERSION,
    license: "MIT",
    type: "module",
    scripts: { test: "node --test test" },
  };
}

const COG_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7zm7.4-3.5c0-.5-.05-1-.13-1.47l2.1-1.64-2-3.46-2.48 1a7.4 7.4 0 0 0-2.55-1.47L14.1 3h-4.2l-.34 2.46a7.4 7.4 0 0 0-2.55 1.47l-2.48-1-2 3.46 2.1 1.64a7.6 7.6 0 0 0 0 2.94l-2.1 1.64 2 3.46 2.48-1a7.4 7.4 0 0 0 2.55 1.47L9.9 21h4.2l.34-2.46a7.4 7.4 0 0 0 2.55-1.47l2.48 1 2-3.46 2.1-1.64c.08-.47.13-.97.13-1.47z"/></svg>';

function popupHtmlFor(title) {
  const t = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark" />
  <title>${t}</title>
  <link rel="stylesheet" href="ui-kit/tokens.css" />
  <link rel="stylesheet" href="ui-kit/components.css" />
  <link rel="stylesheet" href="popup.css" />
</head>
<body>
  <main class="popup">
    <header>
      <button type="button" id="open-options" class="settings-cog" aria-label="Settings" title="Settings">
        ${COG_SVG}
      </button>
      <span class="mark" aria-hidden="true">
        <svg viewBox="0 0 20 20" focusable="false"><circle cx="10" cy="10" r="3.5" fill="currentColor" stroke="none"/></svg>
      </span>
      <h1 class="name">${t}</h1>
      <span id="status-pill" class="pill" data-state="idle">Ready</span>
    </header>
    <p id="hostname" class="detail">...</p>
    <p id="status-text" class="detail" role="status">Press Say hello to ping the background worker.</p>
    <footer>
      <button type="button" id="hello-btn" class="btn">Say hello</button>
    </footer>
  </main>
  <script src="popup.js"></script>
</body>
</html>
`;
}

function popupJs() {
  return `'use strict';

const statusTextEl = document.getElementById('status-text');
const hostnameEl = document.getElementById('hostname');
const helloBtnEl = document.getElementById('hello-btn');
const pillEl = document.getElementById('status-pill');
const cogEl = document.getElementById('open-options');

function renderStatus(text, state) {
  statusTextEl.textContent = text;
  if (pillEl) pillEl.dataset.state = state || 'idle';
}

async function showActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tabs && tabs[0] && tabs[0].url ? tabs[0].url : '';
    hostnameEl.textContent = url ? new URL(url).hostname : 'No active tab';
  } catch {
    hostnameEl.textContent = 'Unavailable on this page';
  }
}

if (cogEl) {
  cogEl.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
}

helloBtnEl.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'hello' });
    if (res && res.ok) renderStatus(String(res.greeting || 'Hello!'), 'active');
    else renderStatus('Background did not answer.', 'error');
  } catch {
    renderStatus('Background unavailable. Reload the extension.', 'error');
  }
});

void showActiveTab();
`;
}

function popupCss() {
  return `/* Pick the accent from the map in packages/ui-kit/signature.md. */
:root {
  --accent: ${ACCENT};
}
`;
}

function optionsHtmlFor(title) {
  const t = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark" />
  <title>${t} settings</title>
  <link rel="stylesheet" href="ui-kit/tokens.css" />
  <link rel="stylesheet" href="ui-kit/components.css" />
  <link rel="stylesheet" href="options.css" />
</head>
<body>
  <main class="options">
    <header>
      <a class="back" href="popup.html" aria-label="Back" title="Back">
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </a>
      <h1 class="settings-title">Settings</h1>
    </header>
    <section class="card">
      <h2>About</h2>
      <p class="detail">TODO: say what ${t} does. Local only.</p>
    </section>
    <section class="card">
      <h2>Diagnostics</h2>
      <p class="detail">Diagnostics live here, never in the popup. TODO: wire the debug log.</p>
      <label class="toggle" for="debug-toggle">
        <input type="checkbox" id="debug-toggle" role="switch">
        <span>Debug mode</span>
      </label>
    </section>
  </main>
  <script src="options.js"></script>
</body>
</html>
`;
}

function optionsCss() {
  return `/* Pick the accent from the map in packages/ui-kit/signature.md. */
:root {
  --accent: ${ACCENT};
}

.card h2 {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
}
`;
}

function optionsJs() {
  return `'use strict';

const toggleEl = document.getElementById('debug-toggle');
const DEBUG_MODE_KEY = 'debugMode';

async function render() {
  const stored = await chrome.storage.local.get(DEBUG_MODE_KEY);
  toggleEl.checked = Boolean(stored[DEBUG_MODE_KEY]);
}

toggleEl.addEventListener('change', async () => {
  await chrome.storage.local.set({ [DEBUG_MODE_KEY]: toggleEl.checked });
});

void render();
`;
}

function backgroundJs(name, title) {
  return `'use strict';

// TODO: replace the hello stub with this extension's message surface.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'hello') return false;
  sendResponse({
    ok: true,
    name: ${JSON.stringify(name)},
    greeting: 'Hello from ' + ${JSON.stringify(title)} + '!',
  });
  return false;
});
`;
}

function contentScriptJs(name) {
  const guard = `__${camelName(name)}Mounted`;
  return `(() => {
  'use strict';

  // Mount guard: a second injection (SPA remount, manual inject) is a no-op.
  if (globalThis.${guard}) return;
  globalThis.${guard} = true;

  // TODO: replace the ping stub with this extension's page surface.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'ping') return false;
    sendResponse({ ok: true, name: ${JSON.stringify(name)}, href: location.href });
    return false;
  });
})();
`;
}

function manifestTestFor(name, title) {
  return `import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test("manifest is MV3 and version-coherent", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, ${JSON.stringify(title)});
  assert.equal(pkg.name, ${JSON.stringify(name)});
  assert.equal(pkg.version, manifest.version);
});

test("declared files exist", () => {
  const files = [
    "background.js",
    "content-script.js",
    "popup.html",
    "popup.js",
    "options.html",
    "options.js",
    "icons/icon16.png",
    "icons/icon48.png",
    "icons/icon128.png",
    "ui-kit/tokens.css",
    "ui-kit/components.css",
  ];
  for (const file of files) assert.ok(existsSync(join(root, file)), file);
});
`;
}

function readmeFor(name, title) {
  return `# ${title}

TODO one-line description of what this extension does.

Generated by \`scripts/new-extension.mjs\`. Before publishing:

- Run \`bun install\` so \`bun.lock\` gains the workspace entry for this package.
- Narrow \`host_permissions\` and the content-script \`matches\` in \`manifest.json\` to the sites this extension actually runs on.
- Pick the \`--accent\` value from the map in \`packages/ui-kit/signature.md\` and set it in \`popup.css\` and \`options.css\`.
- Replace the placeholder icons in \`icons/\` (and \`assets/icon.svg\`). Register a glyph in \`scripts/icons.mjs\` to regenerate them in suite style.
- Wire this package into the root \`test\` filter in \`package.json\` when it becomes a retained package.
`;
}

function changelogFor() {
  return `# Changelog

## [${VERSION}]

- Initial scaffold generated by \`scripts/new-extension.mjs\`. Replace this entry with the first shipped change.
`;
}

export function generate({ name, title, root }) {
  const pkgDir = join(root, "packages", name);
  if (existsSync(pkgDir)) fail(`packages/${name} already exists; refusing to overwrite`, 1);
  const kitDir = join(root, "packages", "ui-kit");
  for (const file of ["tokens.css", "components.css"]) {
    if (!existsSync(join(kitDir, file)))
      fail(`missing canonical packages/ui-kit/${file}; run from a full checkout`, 1);
  }

  const written = [];
  const put = (rel, content) => {
    const target = join(pkgDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    written.push(`packages/${name}/${rel.replace(/\\/g, "/")}`);
  };

  put("manifest.json", JSON.stringify(manifestFor(title), null, 2) + "\n");
  put("package.json", JSON.stringify(packageJsonFor(name), null, 2) + "\n");
  put("popup.html", popupHtmlFor(title));
  put("popup.js", popupJs());
  put("popup.css", popupCss());
  put("options.html", optionsHtmlFor(title));
  put("options.js", optionsJs());
  put("options.css", optionsCss());
  put("background.js", backgroundJs(name, title));
  put("content-script.js", contentScriptJs(name));
  put("README.md", readmeFor(name, title));
  put("CHANGELOG.md", changelogFor());
  put("test/manifest.test.mjs", manifestTestFor(name, title));
  put("assets/icon.svg", iconSvg());
  for (const size of SIZES) {
    const target = join(pkgDir, "icons", `icon${size}.png`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, encodePNG(size, raster(size)));
    written.push(`packages/${name}/icons/icon${size}.png`);
  }
  // Vendored copies are byte-for-byte, like scripts/ui-kit-sync.mjs writes.
  const vendoredDir = join(pkgDir, "ui-kit");
  mkdirSync(vendoredDir, { recursive: true });
  for (const file of ["tokens.css", "components.css"]) {
    copyFileSync(join(kitDir, file), join(vendoredDir, file));
    written.push(`packages/${name}/ui-kit/${file}`);
  }
  return written;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { name, title, root } = parseArgs(process.argv.slice(2));
  const written = generate({ name, title, root });
  for (const file of written) console.log(`wrote ${file}`);
  console.log(`new-extension: created packages/${name} ("${title}", ${written.length} files)`);
  console.log("next: bun install; narrow host_permissions/matches; pick --accent from packages/ui-kit/signature.md; replace placeholder icons");
}
