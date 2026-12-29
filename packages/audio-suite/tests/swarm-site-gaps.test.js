'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shared = require(path.join(__dirname, '..', 'shared.js'));
const {
  getSiteKey,
  getLegacySiteKey,
  ancestorSiteKeys,
  getSiteFamily,
  siteFamilyStorageKeys,
  isSiteFamilyDefaultExcluded,
  siteHostMatchPattern,
  siteHostMatchPatterns,
} = shared;

const MULTI_LABEL = [
  'co.nz', 'org.nz', 'net.nz',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'co.in', 'co.kr', 'or.kr',
  'com.tw', 'org.tw', 'com.hk', 'com.sg',
  'co.za', 'org.za', 'com.ar', 'co.il',
  'edu.au', 'gov.au', 'or.jp', 'ne.jp',
];

test('legacy key for a multi-label ccTLD is the registrable domain, never the public suffix', () => {
  for (const suffix of MULTI_LABEL) {
    assert.equal(getLegacySiteKey('www.example.' + suffix), 'example.' + suffix, suffix + ' www sibling');
    assert.equal(getLegacySiteKey('cdn.example.' + suffix), 'example.' + suffix, suffix + ' cdn sibling');
  }
  assert.notEqual(getLegacySiteKey('www.alpha.co.nz'), getLegacySiteKey('www.beta.co.nz'),
    'unrelated .co.nz sites never merge into one legacy record');
});

test('ancestor keys stop at the registrable domain for multi-label ccTLDs', () => {
  assert.deepEqual(ancestorSiteKeys('a.example.co.nz'), ['example.co.nz']);
  assert.deepEqual(ancestorSiteKeys('a.example.com.cn'), ['example.com.cn']);
  assert.deepEqual(ancestorSiteKeys('a.example.co.in'), ['example.co.in']);
  assert.deepEqual(ancestorSiteKeys('a.b.example.co.uk'), ['b.example.co.uk', 'example.co.uk']);
});

test('a subdomain of the default-excluded music host stays isolated from youtube.com', () => {
  assert.equal(isSiteFamilyDefaultExcluded('a.music.youtube.com'), true);
  assert.equal(getSiteFamily('a.music.youtube.com').key, 'a.music.youtube.com');
  assert.deepEqual(siteFamilyStorageKeys('a.music.youtube.com'), ['site:a.music.youtube.com'],
    'no youtube.com record is adopted by a music subdomain');
  assert.deepEqual(siteHostMatchPatterns(['a.music.youtube.com']),
    ['*://a.music.youtube.com/*', '*://www.a.music.youtube.com/*'],
    'enabling a music subdomain arms only its own hosts');
});

test('bracketed IPv6 keys produce single-bracketed match patterns', () => {
  assert.deepEqual(siteHostMatchPatterns(['[::1]']), ['*://[::1]/*']);
  assert.deepEqual(siteHostMatchPatterns(['[::1]:8080']), ['*://[::1]/*']);
  assert.deepEqual(siteHostMatchPatterns(['::1']), ['*://[::1]/*']);
  assert.equal(siteHostMatchPattern('[::1]'), siteHostMatchPatterns(['[::1]'])[0],
    'singular and plural pattern builders agree');
});

test('site key derivation is idempotent, including bracketed IPv6 with a trailing dot', () => {
  assert.equal(getSiteKey('[::1].'), '::1');
  assert.equal(getSiteKey('[::1]:8080.'), '::1');
  const hosts = [
    'www.youtube.com', 'youtube.com', 'WWW.YouTube.COM', 'www.youtube.com.',
    'www.youtube.com:443', 'music.youtube.com', 'localhost:3000', 'LOCALHOST',
    '127.0.0.1:8080', '127.0.0.1.', '[::1]', '[::1]:8080', '::1', '[2001:db8::1]:443',
    'www.example.co.uk', 'a.b.example.co.uk', 'münchen.de', 'www.münchen.de',
    'xn--mnchen-3ya.de', 'alice.github.io', 'bob.github.io', '[::1].', '[::1]:8080.',
  ];
  for (const host of hosts) {
    assert.equal(getSiteKey(getSiteKey(host)), getSiteKey(host), 'idempotent: ' + host);
  }
});

test('established site-key behaviour is unchanged', () => {
  assert.equal(getSiteKey('www.youtube.com:443'), 'youtube.com');
  assert.equal(getSiteKey('youtube.com.:443'), 'youtube.com');
  assert.equal(getSiteKey('music.youtube.com'), 'music.youtube.com');
  assert.notEqual(getSiteKey('alice.github.io'), getSiteKey('bob.github.io'),
    'sibling subdomains keep distinct site keys');
  assert.equal(getSiteKey('localhost.'), 'localhost');
  assert.equal(getSiteKey('www.münchen.de'), getSiteKey('xn--mnchen-3ya.de'),
    'IDN and punycode spellings share one key');
  assert.equal(getLegacySiteKey('alice.github.io'), 'github.io',
    'legacy github.io collapse is the contracted fallback');
  assert.equal(getLegacySiteKey('www.bbc.co.uk'), 'bbc.co.uk');
  assert.deepEqual(siteHostMatchPatterns(['example.co.uk']),
    ['*://example.co.uk/*', '*://www.example.co.uk/*']);
  assert.equal(getSiteFamily('www.twitter.com').key, 'x.com');
  assert.equal(getSiteFamily('www.music.youtube.com').key, 'music.youtube.com');
});
