'use strict';
// Site families: one registry in shared.js is the only place that names the
// landing hosts of a product. Registration, the content-script config read and
// the popup all derive from it. youtube's music host is excluded by DEFAULT and
// stays reachable only by an explicit per-host enable.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const shared = require(path.join(ROOT, 'shared.js'));
const { getSiteFamily, siteHostMatchPatterns, siteFamilyStorageKeys, getSiteConfig } = shared;
const { isSiteFamilyDefaultExcluded, siteFamilyDefaultExcludedHosts } = shared;

test('tiktok landing hosts share the tiktok.com family', () => {
  for (const host of ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com']) {
    const family = getSiteFamily(host);
    assert.ok(family, host + ' belongs to a family');
    assert.equal(family.key, 'tiktok.com', host + ' resolves to the root key');
  }
  assert.equal(siteHostMatchPatterns(['tiktok.com']).join('|'),
    ['*://tiktok.com/*', '*://www.tiktok.com/*', '*://m.tiktok.com/*',
      '*://vm.tiktok.com/*', '*://vt.tiktok.com/*'].join('|'),
    'registration patterns cover every landing host, exact hosts only');
});

test('x/twitter, old.reddit, m.facebook and player.twitch share their root', () => {
  assert.equal(getSiteFamily('twitter.com').key, 'x.com');
  assert.equal(getSiteFamily('x.com').key, 'x.com');
  assert.equal(getSiteFamily('old.reddit.com').key, 'reddit.com');
  assert.equal(getSiteFamily('m.facebook.com').key, 'facebook.com');
  assert.equal(getSiteFamily('player.twitch.tv').key, 'twitch.tv');
  assert.ok(siteHostMatchPatterns(['x.com']).includes('*://twitter.com/*'), 'enabling x.com arms twitter.com');
  assert.ok(siteHostMatchPatterns(['reddit.com']).includes('*://old.reddit.com/*'), 'enabling reddit arms old.reddit');
  assert.ok(siteHostMatchPatterns(['facebook.com']).includes('*://m.facebook.com/*'), 'enabling facebook arms m.facebook');
  assert.ok(siteHostMatchPatterns(['twitch.tv']).includes('*://player.twitch.tv/*'), 'enabling twitch arms the player');
});

test('tier 2 hosts are named families with no extra aliases', () => {
  for (const host of ['instagram.com', 'vimeo.com', 'dailymotion.com']) {
    const family = getSiteFamily(host);
    assert.ok(family, host + ' is a named family');
    assert.deepEqual(family.members, [host], host + ' has no landing alias');
  }
});

test('a host no family names has no family and keeps exact-host patterns', () => {
  assert.equal(getSiteFamily('example.com'), null);
  assert.deepEqual(siteHostMatchPatterns(['example.com']),
    ['*://example.com/*', '*://www.example.com/*'], 'generic hosts are unchanged');
});

test('music.youtube.com is excluded by DEFAULT and can be enabled by name', () => {
  assert.equal(isSiteFamilyDefaultExcluded('music.youtube.com'), true);
  assert.equal(isSiteFamilyDefaultExcluded('www.music.youtube.com'), true);
  assert.equal(isSiteFamilyDefaultExcluded('youtube.com'), false);
  assert.deepEqual(siteFamilyDefaultExcludedHosts(['youtube.com'], {}), ['music.youtube.com'],
    'enabling youtube.com excludes its music host by default');
  assert.deepEqual(siteFamilyDefaultExcludedHosts(['youtube.com'], { globalDefault: true }),
    ['music.youtube.com'], 'the global default excludes it too');
  assert.deepEqual(siteFamilyDefaultExcludedHosts(['youtube.com', 'music.youtube.com'], {}), [],
    'an explicit per-host enable wins over the default exclusion');
  assert.deepEqual(siteFamilyDefaultExcludedHosts(['example.com'], {}), [],
    'an unrelated family excludes nothing');
});

test('a landing host reads its family record', () => {
  assert.deepEqual(siteFamilyStorageKeys('vm.tiktok.com'),
    ['site:vm.tiktok.com', 'site:tiktok.com', 'site:m.tiktok.com', 'site:vt.tiktok.com'],
    'own key first, then the family members');
  assert.deepEqual(siteFamilyStorageKeys('example.com'), ['site:example.com'],
    'a family-less host reads only its own key');
});

test('music.youtube.com storage and registration stay isolated from youtube.com', () => {
  assert.deepEqual(siteFamilyStorageKeys('music.youtube.com'), ['site:music.youtube.com'],
    'music reads only its own record key');
  assert.deepEqual(siteHostMatchPatterns(['music.youtube.com']),
    ['*://music.youtube.com/*', '*://www.music.youtube.com/*'],
    'enabling music by name arms only music hosts');
  assert.equal(getSiteFamily('music.youtube.com').key, 'music.youtube.com',
    'music resolves as its own family of one');
  assert.deepEqual(siteHostMatchPatterns(['youtube.com']),
    ['*://youtube.com/*', '*://www.youtube.com/*', '*://m.youtube.com/*'],
    'enabling youtube never expands to music');
});

test('explicit legacy target on a default-excluded host is preserved, family record is not adopted', () => {
  const cfg = getSiteConfig({ 'music.youtube.com': { enabled: true, gainDb: 2, targetLufs: -20 } }, {}, 'music.youtube.com');
  assert.equal(cfg.targetLufs, -20, 'own explicit legacy target preserved');
  const adopted = getSiteConfig({ 'youtube.com': { enabled: true, gainDb: 7, targetLufs: -21 } }, {}, 'music.youtube.com');
  assert.equal(adopted.targetLufs, -16, 'youtube legacy target is not adopted by music');
  assert.equal(adopted.gainDb, 0, 'youtube legacy gain is not adopted by music');
});
