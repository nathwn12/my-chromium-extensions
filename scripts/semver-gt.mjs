#!/usr/bin/env node
// Exit 0 only when the first x.y.z version is numerically greater than the second.
function triple(text, label) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text ?? "");
  if (!match) {
    console.error("semver-gt: " + label + " is not x.y.z (got " + JSON.stringify(text) + ")");
    process.exit(2);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
const [a, b] = [triple(process.argv[2], "candidate"), triple(process.argv[3], "current")];
for (let i = 0; i < 3; i += 1) {
  if (a[i] > b[i]) process.exit(0);
  if (a[i] < b[i]) process.exit(1);
}
process.exit(1);
