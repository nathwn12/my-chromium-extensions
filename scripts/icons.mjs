#!/usr/bin/env node
import { deflateSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SIZES = [16, 24, 32, 48, 128];
const VIEW = 20;
const STROKE = 1.75;
const TILE = { x: 1.5, y: 1.5, w: 17, h: 17, r: 4.5 };
const TILE_RGB = [0x0b, 0x0f, 0x14];
const SS = 8;

const GLYPHS = {
  "slowed-reverb": {
    accent: [0xff, 0x7a, 0x9c],
    hex: "#FF7A9C",
    path: "M3 10 C4 3 6 17 8 10 C9.5 4.5 11.5 14.5 13.5 10 C14.6 7.8 15.6 8.8 16.5 10 L17 10",
    small: "M3 10 C4 3 6 17 8 10 C9.5 4.5 11.5 14.5 13.5 10 L17 10",
  },
  "presence-suite": {
    accent: [0x5b, 0x6c, 0xff],
    hex: "#5B6CFF",
    path: "M8.25 6.103 A4.5 4.5 0 0 1 8.25 13.897 M10.25 2.639 A8.5 8.5 0 0 1 10.25 17.361",
    dots: [[6, 10, 1.5]],
  },
  "audio-normalizer": {
    accent: [0xf0, 0xa6, 0x3c],
    hex: "#F0A63C",
    path: "M5 7 L5 13 M10 3 L10 17 M15 5.5 L15 14.5",
  },
};

function arcPoints(x1, y1, rx, ry, large, sweep, x2, y2) {
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const xp = dx;
  const yp = dy;
  const lambda = (xp * xp) / (rx * rx) + (yp *yp) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const denom = rx * rx * yp * yp + ry * ry * xp * xp;
  const sign = large === sweep ? -1 : 1;
  const coef = Math.sqrt(Math.max(0, (rx * rx * ry * ry - denom) / denom)) * sign;
  const cxp = (coef * rx * yp) / ry;
  const cyp = (-coef * ry * xp) / rx;
  const cx = cxp + (x1 + x2) / 2;
  const cy = cyp + (y1 + y2) / 2;
  const a1 = Math.atan2((yp - cyp) / ry, (xp - cxp) / rx);
  const a2 = Math.atan2((-yp - cyp) / ry, (-xp - cxp) / rx);
  let delta = a2 - a1;
  if (sweep === 1 && delta < 0) delta += 2 * Math.PI;
  if (sweep === 0 && delta > 0) delta -= 2 * Math.PI;
  const out = [];
  for (let s = 1; s <= 20; s += 1) {
    const a = a1 + delta * (s / 20);
    out.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return out;
}

function parsePath(d) {
  const tokens = d.match(/[MLCA]|-?\d*\.?\d+/g);
  const polylines = [];
  let i = 0;
  let cur = null;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === "M") {
      cur = [[num(), num()]];
      polylines.push(cur);
    } else if (cmd === "L") {
      cur.push([num(), num()]);
    } else if (cmd === "C") {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x3 = num(), y3 = num();
      const start = cur[cur.length - 1];
      for (let s = 1; s <= 16; s += 1) {
        const t = s / 16;
        const u = 1 - t;
        cur.push([
          u * u * u * start[0] + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
          u * u * u * start[1] + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
        ]);
      }
    } else if (cmd === "A") {
      const rx = num(), ry = num(), rot = num(), large = num(), sweep = num(), x = num(), y = num();
      const start = cur[cur.length - 1];
      for (const p of arcPoints(start[0], start[1], rx, ry, large, sweep, x, y)) cur.push(p);
    } else {
      throw new Error("unsupported path command " + cmd);
    }
  }
  return polylines;
}

function segmentsFor(pkg, size) {
  const g = GLYPHS[pkg];
  const path = size <= 16 && g.small ? g.small : g.path;
  const segments = [];
  for (const line of parsePath(path)) {
    for (let i = 1; i < line.length; i += 1) segments.push([line[i - 1], line[i]]);
  }
  return { segments, dots: g.dots || [] };
}

function insideTile(x, y) {
  const x0 = TILE.x, y0 = TILE.y;
  const x1 = TILE.x + TILE.w, y1 = TILE.y + TILE.h;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + TILE.r), x1 - TILE.r);
  const cy = Math.min(Math.max(y, y0 + TILE.r), y1 - TILE.r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= TILE.r ** 2;
}

function segDist2(px, py, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const wx = px - a[0], wy = py - a[1];
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : (wx * vx + wy * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (a[0] + t * vx);
  const dy = py - (a[1] + t * vy);
  return dx * dx + dy * dy;
}

function insideGlyph(x, y, geo) {
  const half2 = (STROKE / 2) ** 2;
  for (const [a, b] of geo.segments) if (segDist2(x, y, a, b) <= half2) return true;
  for (const [cx, cy, r] of geo.dots) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) return true;
  return false;
}

function raster(size, pkg) {
  const pixels = Buffer.alloc(size * size * 4, 0);
  const geo = segmentsFor(pkg, size);
  const accent = GLYPHS[pkg].accent;
  const scale = size / VIEW;
  const total = SS * SS;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let tileHits = 0;
      let glyphHits = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const x = (px + (sx + 0.5) / SS) / scale;
          const y = (py + (sy + 0.5) / SS) / scale;
          if (!insideTile(x, y)) continue;
          tileHits += 1;
          if (insideGlyph(x, y, geo)) glyphHits += 1;
        }
      }
      if (tileHits === 0) continue;
      const alpha = tileHits / total;
      const frac = glyphHits / tileHits;
      const offset = (py * size + px) * 4;
      for (let c = 0; c < 3; c += 1) {
        pixels[offset + c] = Math.round(TILE_RGB[c] + (accent[c] - TILE_RGB[c]) * frac);
      }
      pixels[offset + 3] = Math.round(alpha * 255);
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

function alphaBBox(pixels, size) {
  let minX = size, maxX = -1, minY = size, maxY = -1;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (pixels[(y * size + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, maxX, minY, maxY };
}

function svgFor(pkg) {
  const g = GLYPHS[pkg];
  const lines = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">',
    '  <rect x="1.5" y="1.5" width="17" height="17" rx="4.5" fill="#0B0F14"/>',
    '  <path d="' + g.path + '" fill="none" stroke="' + g.hex + '" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>',
  ];
  for (const [cx, cy, r] of g.dots || []) {
    lines.push('  <circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="' + g.hex + '"/>');
  }
  lines.push("</svg>");
  return lines.join("\n") + "\n";
}

const checkOnly = process.argv.includes("--check");
let dirty = 0;
for (const [pkg, g] of Object.entries(GLYPHS)) {
  const iconDir = join(ROOT, "packages", pkg, "icons");
  const assetDir = join(ROOT, "packages", pkg, "assets");
  const svg = svgFor(pkg);
  const svgPath = join(assetDir, "icon.svg");
  if (!checkOnly) {
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(svgPath, svg);
  }
  if (!readFileSync(svgPath).equals(Buffer.from(svg))) {
    console.log("FAIL " + pkg + " assets/icon.svg differs from generator");
    dirty += 1;
  }
  for (const size of SIZES) {
    const png = encodePNG(size, raster(size, pkg));
    const target = join(iconDir, "icon" + size + ".png");
    if (!checkOnly) writeFileSync(target, png);
    const onDisk = readFileSync(target);
    const w = onDisk.readUInt32BE(16);
    const h = onDisk.readUInt32BE(20);
    const { minX, maxX, minY, maxY } = alphaBBox(raster(size, pkg), size);
    const clipped = minX < 0 || maxX >= size || minY < 0 || maxY >= size;
    const match = onDisk.equals(png);
    if (w !== size || h !== size || clipped || !match) {
      console.log("FAIL " + pkg + " icon" + size + ".png (ihdr " + w + "x" + h + ", bbox x[" + minX + "," + maxX + "] y[" + minY + "," + maxY + "])");
      dirty += 1;
    } else {
      console.log("ok   " + pkg + " icon" + size + ".png " + size + "x" + size + " bbox x[" + minX + "," + maxX + "] y[" + minY + "," + maxY + "]");
    }
  }
}
if (dirty > 0) {
  console.log("check: " + dirty + " mismatch(es)");
  process.exit(1);
}
console.log(checkOnly ? "check: 3 families, 15 PNGs and 3 SVGs match the generator" : "wrote + verified 3 families x 5 sizes");
