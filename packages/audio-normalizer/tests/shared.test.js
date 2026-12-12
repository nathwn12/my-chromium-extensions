const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_GAIN_DB,
  clampGainDb,
  getContentAction,
  getPopupIndicator,
  getSiteConfig,
  getSiteKey,
  getLegacySiteKey,
  legacySiteStorageKey,
  siteStorageKey,
  migrateSiteSettings,
  migrateLegacyToRecord,
  normalizeSiteRecord,
  clampTargetLufs,
  clampCeilingDb,
  defaultTargetLufsForSite,
  SITE_FAMILIES,
  ancestorSiteKeys,
  getSiteEffectiveEnabled,
  wwwAliasStorageKey,
} = require('../shared.js');

test('getSiteKey collapses localhost ports', () => {
  assert.equal(getSiteKey('localhost:3000'), 'localhost');
  assert.equal(getSiteKey('127.0.0.1:8080'), '127.0.0.1');
});

test('getSiteKey strips a leading www and keeps other subdomains distinct', () => {
  assert.equal(getSiteKey('www.youtube.com'), 'youtube.com');
  assert.equal(getSiteKey('music.youtube.com'), 'music.youtube.com');
  assert.equal(getSiteKey('alice.github.io'), 'alice.github.io');
  assert.equal(getSiteKey('bob.github.io'), 'bob.github.io');
  assert.notEqual(getSiteKey('alice.github.io'), getSiteKey('bob.github.io'));
});

test('www alias is the legacy storage key for the bare site', () => {
  assert.equal(wwwAliasStorageKey('youtube.com'), 'site:www.youtube.com');
  assert.equal(wwwAliasStorageKey('www.youtube.com'), 'site:www.youtube.com');
  assert.equal(wwwAliasStorageKey(''), '');
});

test('ancestorSiteKeys never reaches a bare label or a lone multi-label suffix', () => {
  const ancestors = ancestorSiteKeys('a.b.example.co.uk');
  assert.deepEqual(ancestors, ['b.example.co.uk', 'example.co.uk']);
  assert.ok(!ancestors.includes('uk'));
  assert.ok(!ancestors.includes('co.uk'));
  assert.deepEqual(ancestorSiteKeys('www.youtube.com'), []);
  assert.deepEqual(ancestorSiteKeys('example.com'), []);
});

test('getLegacySiteKey is the read-only collapsed fallback', () => {
  assert.equal(getLegacySiteKey('www.youtube.com'), 'youtube.com');
  assert.equal(getLegacySiteKey('music.youtube.com'), 'youtube.com');
  assert.equal(getLegacySiteKey('alice.github.io'), 'github.io');
  assert.equal(legacySiteStorageKey('alice.github.io'), 'site:github.io');
  assert.equal(siteStorageKey('alice.github.io'), 'site:alice.github.io');
});

test('legacy active enables migrate into a product record', () => {
  const rec = migrateLegacyToRecord({}, {
    'www.youtube.com': true,
    'music.youtube.com': true,
    'ignored.example.com': false,
  }, {}, 'youtube.com');
  assert.deepEqual(rec, normalizeSiteRecord({ enabled: true, gainDb: 0, seq: 0, mirror: true, seen: true }, 'youtube.com'));
});

test('migrateSiteSettings preserves gain and clamps values', () => {
  assert.deepEqual(migrateSiteSettings({
    'www.youtube.com': { enabled: true, gainDb: 9.2 },
  }, {
    'music.youtube.com': true,
  }), {
    'youtube.com': { enabled: true, gainDb: 9, targetLufs: -16, ceilingDb: -1 },
  });
});

test('migrateSiteSettings defaults gain for legacy booleans', () => {
  assert.deepEqual(migrateSiteSettings({
    'www.youtube.com': true,
  }, {}), {
    'youtube.com': { enabled: true, gainDb: 0, targetLufs: -16, ceilingDb: -1 },
  });
});

test('product record clamps gain on write', () => {
  assert.deepEqual(normalizeSiteRecord({ enabled: true, gainDb: 2.25, seq: 1, mirror: true }), {
    enabled: true, gainDb: 2.5, targetLufs: -16, ceilingDb: -1, seq: 1, mirror: true, excluded: false, seen: true,
  });
});

test('getSiteConfig reads legacy and normalized state', () => {
  assert.deepEqual(getSiteConfig({
    'www.youtube.com': { enabled: false, gainDb: 1 },
  }, {
    'music.youtube.com': true,
  }, 'youtube.com'), {
    siteKey: 'youtube.com',
    enabled: true,
    gainDb: 1,
    targetLufs: -16,
    ceilingDb: -1,
  });
});

test('product record carries the toggled enabled field', () => {
  const before = normalizeSiteRecord({ enabled: true, gainDb: 0, seq: 1, mirror: true });
  const after = normalizeSiteRecord({ ...before, enabled: false, seq: before.seq + 1, mirror: false });
  assert.equal(after.enabled, false);
  assert.equal(after.mirror, false);
  assert.equal(after.seq, before.seq + 1);
});

test('clampGainDb snaps and bounds gain values', () => {
  assert.equal(clampGainDb(-7), -7);
  assert.equal(clampGainDb(0.26), 0.5);
  assert.equal(clampGainDb(12.2), 12);
  assert.equal(clampGainDb('nope'), DEFAULT_GAIN_DB);
});

test('getSiteConfig defaults gain for missing sites', () => {
  assert.equal(getSiteConfig({}, {}, 'example.com').gainDb, DEFAULT_GAIN_DB);
});

test('unset sites are fully disabled with default gain', () => {
  assert.deepEqual(getSiteConfig({}, {}, 'example.com'), {
    siteKey: 'example.com',
    enabled: false,
    gainDb: 0,
    targetLufs: -16,
    ceilingDb: -1,
  });
});

test('per-site record round-trips through its site: key', () => {
  const stored = { 'site:youtube.com': normalizeSiteRecord({ enabled: true, gainDb: 3, seq: 1, mirror: true }) };
  const read = normalizeSiteRecord(stored['site:youtube.com']);
  assert.deepEqual(read, { enabled: true, gainDb: 3, targetLufs: -16, ceilingDb: -1, seq: 1, mirror: true, excluded: false, seen: true });
  assert.deepEqual(getSiteConfig({}, {}, 'music.youtube.com').gainDb, 0);
});

test('product disable preserves the stored gain', () => {
  const enabled = normalizeSiteRecord({ enabled: true, gainDb: 4, seq: 1, mirror: true });
  const disabled = normalizeSiteRecord({ ...enabled, enabled: false, seq: 2, mirror: false });
  assert.deepEqual(disabled, { enabled: false, gainDb: 4, targetLufs: -16, ceilingDb: -1, seq: 2, mirror: false, excluded: false, seen: true });
  assert.equal(disabled.gainDb, enabled.gainDb);
});

test('legacy activeSites seeds the migrated product record', () => {
  const migrated = migrateLegacyToRecord({}, { 'music.youtube.com': true }, {}, 'youtube.com');
  assert.deepEqual(migrated, normalizeSiteRecord({ enabled: true, gainDb: 0, seq: 0, mirror: true, seen: true }, 'youtube.com'));
});

test('partial product writes never enable spuriously', () => {
  assert.equal(normalizeSiteRecord({ gainDb: 6 }).enabled, false);
  assert.equal(normalizeSiteRecord({ enabled: true }).gainDb, 0);
  assert.equal(normalizeSiteRecord({ gainDb: -6 }).gainDb, -6);
});

test('repeated product disables converge', () => {
  const once = normalizeSiteRecord({ enabled: false, gainDb: 4, seq: 2, mirror: false });
  const twice = normalizeSiteRecord({ ...once, seq: 3 });
  assert.deepEqual({ ...twice, seq: once.seq }, once);
});

test('migrateSiteSettings merges two raw keys that normalise to one site', () => {
  const merged = migrateSiteSettings({
    'youtube.com': { enabled: true, gainDb: 5 },
    'www.youtube.com': { enabled: true },
  }, {});
  assert.deepEqual(merged, {
    'youtube.com': { enabled: true, gainDb: 5, targetLufs: -16, ceilingDb: -1 },
  });
  const overwritten = migrateSiteSettings({
    'youtube.com': { enabled: true, gainDb: 5 },
    'www.youtube.com': { gainDb: 7 },
  }, {});
  assert.equal(overwritten['youtube.com'].gainDb, 7, 'later explicit gain wins');
  assert.equal(overwritten['youtube.com'].enabled, true, 'absent enabled preserves earlier true');
});

test('normalizeSiteRecord ignores an unknown legacy field on a stored record', () => {
  assert.deepEqual(normalizeSiteRecord({
    enabled: true,
    gainDb: 3,
    seq: 0,
    mirror: true,
    legacyField: true,
  }), {
    enabled: true,
    gainDb: 3,
    targetLufs: -16,
    ceilingDb: -1,
    seq: 0,
    mirror: true,
    excluded: false,
    seen: true,
  });
});

test('getContentAction and getPopupIndicator reflect hook state', () => {
  assert.equal(getContentAction({ enabled: false, injected: false, hookAlive: false }), 'idle');
  assert.equal(getContentAction({ enabled: true, injected: false, hookAlive: false }), 'inject');
  assert.equal(getPopupIndicator({ enabled: true, hookAlive: true, hookActive: true, lastError: '' }), 'green');
  assert.equal(getPopupIndicator({ enabled: true, hookAlive: false, hookActive: false, lastError: 'boom' }), 'red');
});

test('seen is derived, never lost: an enabled record is seen, a disabled seen record stays seen', () => {
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 2, seq: 1, mirror: true }).seen, true);
  assert.equal(normalizeSiteRecord({ enabled: false, gainDb: 2, seq: 1, mirror: false }).seen, false);
  assert.equal(normalizeSiteRecord({ enabled: false, seen: true }).seen, true);
  assert.equal(normalizeSiteRecord({ seen: 'yes' }).seen, true);
});

test('getContentAction reserves the passive hook for a seen host that is off', () => {
  assert.equal(getContentAction({ enabled: false, injected: false, hookAlive: false, seen: true }), 'reserve');
  assert.equal(getContentAction({ enabled: false, injected: false, hookAlive: false, seen: false }), 'idle');
  assert.equal(getContentAction({ enabled: false, injected: true, hookAlive: true, seen: true }), 'stop');
  assert.equal(getContentAction({ enabled: true, injected: true, hookAlive: true, seen: true }), 'start');
  assert.equal(getContentAction({ enabled: true, injected: false, hookAlive: false, seen: true }), 'inject');
});

test('legacy record backfills family target defaults and keeps trim', () => {
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3 }, 'tiktok.com').targetLufs, -16);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3 }, 'tiktok.com').ceilingDb, -1);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3 }, 'tiktok.com').gainDb, 3);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3 }, 'x.com').targetLufs, -16);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3 }, 'example.com').targetLufs, -16);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3, siteKey: 'instagram.com' }).targetLufs, -16);
  assert.equal(normalizeSiteRecord({ enabled: true, gainDb: 3, siteKey: 'youtube.com' }).targetLufs, -16);
});

test('explicit per-site knobs are preserved and clamped', () => {
  const rec = normalizeSiteRecord({ enabled: true, gainDb: 1, targetLufs: -20, ceilingDb: -3 }, 'youtube.com');
  assert.equal(rec.targetLufs, -20);
  assert.equal(rec.ceilingDb, -3);
  assert.equal(clampTargetLufs(-99), -23);
  assert.equal(clampTargetLufs(0), -11);
  assert.equal(clampTargetLufs(-14.6), -15);
  assert.equal(clampTargetLufs('nope', -14), -14);
  assert.equal(clampCeilingDb(5), -0.5);
  assert.equal(clampCeilingDb(-99), -6);
  assert.equal(clampCeilingDb(-1.3), -1.5);
  assert.equal(clampCeilingDb('nope'), -1);
});

test('family registry carries the default target per family', () => {
  const byKey = Object.fromEntries(SITE_FAMILIES.map((f) => [f.key, f.defaultTargetLufs]));
  assert.deepEqual(byKey, {
    'tiktok.com': -16, 'x.com': -16, 'reddit.com': -16, 'facebook.com': -16,
    'youtube.com': -16, 'instagram.com': -16, 'twitch.tv': -16, 'vimeo.com': -16, 'dailymotion.com': -16,
  });
  assert.equal(defaultTargetLufsForSite('m.tiktok.com'), -16);
  assert.equal(defaultTargetLufsForSite('twitter.com'), -16);
  assert.equal(defaultTargetLufsForSite('unknown.example'), -16);
  assert.equal(getSiteConfig({}, {}, 'tiktok.com').targetLufs, -16);
  assert.equal(migrateLegacyToRecord({}, { 'music.youtube.com': true }, {}, 'youtube.com').targetLufs, -16);
});

test('site-aware effective enabled: isolated host ignores global, ordinary host follows it', () => {
  assert.equal(getSiteEffectiveEnabled(null, true, 'music.youtube.com'), false, 'global alone never enables music');
  assert.equal(getSiteEffectiveEnabled({ enabled: true }, false, 'music.youtube.com'), true, 'own opt-in wins with global off');
  assert.equal(getSiteEffectiveEnabled({ enabled: true }, true, 'music.youtube.com', true), false, 'ancestor exclusion beats own opt-in');
  assert.equal(getSiteEffectiveEnabled(null, true, 'example.com'), true, 'ordinary host follows global on');
  assert.equal(getSiteEffectiveEnabled(null, false, 'example.com'), false, 'ordinary host follows global off');
  assert.equal(getSiteEffectiveEnabled({ enabled: false, seen: true }, true, 'example.com'), false, 'own explicit off still wins for ordinary hosts');
});
