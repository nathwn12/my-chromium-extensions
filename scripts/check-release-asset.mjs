#!/usr/bin/env node
// Verify that every file path named in the generated release body is in the zip.
// Usage: node scripts/check-release-asset.mjs --zip dist/<product>.zip --product <product>
//        node scripts/check-release-asset.mjs --asset <downloaded.zip> --product <product>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { NODE_EXE_SHA256, RUNTIME_EXE_FILE, RUNTIME_FILES } from "./payload.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseBody, requiresNativeHost } from "./release-body.mjs";

const SELF = fileURLToPath(import.meta.url);

const SETUP_ENTRYPOINTS = ["scripts/setup.cmd", "scripts/setup.ps1", "scripts/install-extension.mjs"];

function fail(message) {
  console.error(`check-release-asset: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let zip = null;
  let product = null;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag !== "--zip" && flag !== "--asset" && flag !== "--product") {
      fail(`unknown argument ${JSON.stringify(flag)}`);
    }
    const value = argv[++i];
    if (!value || value.startsWith("--")) fail(`${flag} needs a value`);
    if (flag === "--product") {
      if (product !== null) fail("--product given twice");
      product = value;
    } else {
      if (zip !== null) fail("give either --zip or --asset once");
      zip = value;
    }
  }
  if (!zip) fail("usage: node scripts/check-release-asset.mjs --zip <path> --product <product> [--asset <path>]");
  if (!product) fail("--product is required");
  return { zip, product };
}

// Prefer the same tool CI uses. Fall back to a small central-directory reader on
// hosts without unzip (Node has no built-in zip entry API).
function entriesFromUnzip(zip) {
  const result = spawnSync("unzip", ["-Z1", zip], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).filter((name) => name !== "");
}

function assertCanonicalEntryName(name) {
  const slash = name.replace(/\\/g, "/");
  if (slash.startsWith("./") || slash.includes("/./") || slash.endsWith("/.")) {
    throw new Error(`suspicious zip entry name ${JSON.stringify(name)}`);
  }
}

function centralDirectory(zip) {
  const buf = readFileSync(zip);
  const EOCD = 0x06054b50;
  const CENTRAL = 0x02014b50;
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`${zip} is not a zip archive`);
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(offset) !== CENTRAL) throw new Error(`${zip} has a broken central directory`);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    assertCanonicalEntryName(name);
    entries.push({
      name,
      method: buf.readUInt16LE(offset + 10),
      crc: buf.readUInt32LE(offset + 16),
      compressedSize: buf.readUInt32LE(offset + 20),
      localOffset: buf.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { buf, entries };
}

function entriesFromCentralDirectory(zip) {
  return centralDirectory(zip).entries.map((entry) => entry.name);
}

function crc32(buf) {
  let crc = -1;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

export function zipEntryBuffer(zip, name) {
  assertCanonicalEntryName(name);
  const { buf, entries } = centralDirectory(zip);
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`${zip} has no ${name}`);
  if (buf.readUInt32LE(entry.localOffset) !== 0x04034b50) throw new Error(`${zip} has a broken local header for ${name}`);
  const nameLength = buf.readUInt16LE(entry.localOffset + 26);
  const extraLength = buf.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const compressed = buf.subarray(start, start + entry.compressedSize);
  const data = entry.method === 0 ? compressed : entry.method === 8 ? inflateRawSync(compressed) : null;
  if (!data) throw new Error(`${zip} uses unsupported compression ${entry.method} for ${name}`);
  if (crc32(data) !== entry.crc) throw new Error(`${zip} has a CRC mismatch for ${name}`);
  return data;
}

export function verifyRuntimeExeHash(zip, expectedHash = NODE_EXE_SHA256) {
  const data = zipEntryBuffer(zip, RUNTIME_EXE_FILE);
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== expectedHash) throw new Error(`runtime/node.exe sha256 ${actual} is not ${expectedHash}`);
  return actual;
}

function zipEntries(zip) {
  const fromUnzip = entriesFromUnzip(zip);
  const names = fromUnzip ?? entriesFromCentralDirectory(zip);
  for (const name of fromUnzip ?? []) assertCanonicalEntryName(name);
  return new Set(names.map((name) => name.replace(/\\/g, "/")));
}

// Backtick spans in the body: manifest.json, chrome://extensions,
// `node scripts/install-host.mjs`, packages/<product>. Only file-like tokens
// are zip candidates; URLs and source-tree paths are not shipped files.
const FILE_TOKEN = /(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.[A-Za-z0-9]+/g;

// A dotted token is prose unless it is directory-rooted or names a shipped file type:
// a public suffix such as co.uk or a version such as 1.4.1 is never a zip entry.
const PATH_EXTENSIONS = [
  ".js", ".mjs", ".cjs", ".json", ".html", ".css", ".md", ".svg", ".png",
  ".ico", ".wasm", ".txt", ".ps1", ".cmd", ".sh",
];

function isPathToken(token) {
  if (token.includes("/")) return true;
  return PATH_EXTENSIONS.some((extension) => token.endsWith(extension));
}

export function bodyPaths(body) {
  const paths = new Set();
  for (const span of body.match(/`[^`]+`/g) ?? []) {
    const text = span.slice(1, -1);
    for (const token of text.match(FILE_TOKEN) ?? []) {
      if (token.includes("://") || token.startsWith("packages/")) continue;
      if (!isPathToken(token)) continue;
      paths.add(token);
    }
  }
  return paths;
}

function main() {
  const { zip, product } = parseArgs(process.argv.slice(2));

  let body;
  try {
    body = releaseBody(product);
  } catch (error) {
    fail(error.message);
  }

  const paths = bodyPaths(body);
  const required = ["manifest.json"];
  if (requiresNativeHost(product)) required.push("scripts/install-host.mjs");
  const shapeMissing = required.filter((path) => !paths.has(path));
  if (shapeMissing.length > 0) {
    for (const path of shapeMissing) console.log(`MISSING ${path}`);
    process.exit(1);
  }

  let entries;
  try {
    entries = zipEntries(zip);
  } catch (error) {
    fail(error.message);
  }

  const zipPaths = requiresNativeHost(product)
    ? [...paths, ...RUNTIME_FILES, ...SETUP_ENTRYPOINTS]
    : [...paths];
  let missing = 0;
  for (const path of [...new Set(zipPaths)].sort()) {
    const ok = entries.has(path);
    console.log(`${ok ? "OK" : "MISSING"} ${path}`);
    if (!ok) missing += 1;
  }
  if (requiresNativeHost(product) && entries.has(RUNTIME_EXE_FILE)) {
    try {
      console.log(`OK ${RUNTIME_EXE_FILE} sha256 ${verifyRuntimeExeHash(zip)}`);
    } catch (error) {
      console.log(`BAD ${RUNTIME_EXE_FILE} sha256: ${error.message}`);
      missing += 1;
    }
  }
  process.exit(missing === 0 ? 0 : 1);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SELF;
if (invokedDirectly) main();
