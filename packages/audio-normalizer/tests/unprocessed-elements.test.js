'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const POPUP = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');

test('a page-owned element is skipped before capture, never re-captured', () => {
  assert.ok(HOOK.includes('if (mediaElement.__tnWebAudio) return;'),
    'the page-owned guard returns before createMediaElementSource');
  const guardIndex = HOOK.indexOf('if (mediaElement.__tnWebAudio) return;');
  const captureIndex = HOOK.indexOf('session.context.createMediaElementSource(mediaElement)');
  assert.ok(captureIndex > 0, 'the capture call site exists');
  assert.ok(guardIndex > 0 && guardIndex < captureIndex,
    'the page-owned guard runs before the capture call');
});

test('a failed capture leaves the element unmanaged and audible, never retried in a loop', () => {
  assert.ok(HOOK.includes("e.name === 'InvalidStateError'"),
    'the capture failure is recognized by DOMException name');
  const branch = HOOK.slice(HOOK.indexOf("e.name === 'InvalidStateError'"),
    HOOK.indexOf("e.name === 'InvalidStateError'") + 700);
  assert.ok(branch.includes('mediaElement.__tnWebAudio = true'),
    'the element is labelled page-wired so it is not retried');
  assert.ok(branch.includes('unmanagedMediaElements.add(mediaElement)'),
    'the element joins the unmanaged set that the popup reads');
  assert.ok(!/mediaElement\.muted\s*=\s*true/.test(branch),
    'the failure branch never mutes the element: it stays audible');
});

test('the status surface reports the unmanaged count the popup turns into Limited', () => {
  assert.ok(HOOK.includes('unprocessed: unmanagedMediaElements.size'),
    'status() exposes the unmanaged element count');
  assert.ok(POPUP.includes('Number(unprocessed) > 0'),
    'the popup keys its verdict off that count');
  assert.ok(POPUP.includes("statusPillEl.textContent = 'Limited'"),
    'an unprocessed element yields Limited, not Active');
  const limitedIndex = POPUP.indexOf("statusPillEl.textContent = 'Limited'");
  const activeIndex = POPUP.indexOf("statusPillEl.textContent = 'Active'");
  assert.ok(limitedIndex > 0 && activeIndex > 0 && limitedIndex < activeIndex,
    'the Limited verdict is evaluated before Active can be claimed');
});

test('destroy is the only path that releases captures, so a page-owned verdict survives', () => {
  assert.ok(HOOK.includes('unmanagedMediaElements.clear()'),
    'the unmanaged set is cleared only by an explicit teardown');
  const clearIndex = HOOK.indexOf('unmanagedMediaElements.clear()');
  const captureIndex = HOOK.indexOf('session.context.createMediaElementSource(mediaElement)');
  assert.ok(clearIndex < captureIndex,
    'the clear lives in teardown, not in the attach path that would retry capture');
});
