'use strict';

/* global require, __dirname, setImmediate */


const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const actions = require(path.join(__dirname, '..', 'player-actions.js'));

const HOST_ATTR = 'data-slra-player-actions';
const SECTION = { videoId: 'song-a', startSeconds: 30, endSeconds: 60 };


function createElement(tagName) {
  const listeners = new Map();
  const element = {
    tagName: String(tagName).toUpperCase(),
    children: [],
    parentElement: null,
    attributes: new Map(),
    style: {},
    dataset: {},
    shadowRoot: null,
    isConnected: true,
    textContent: '',
    value: '',
    checked: false,
    hidden: false,
    type: '',
    isContentEditable: false,
    scrollHeight: 0,
    clientHeight: 0,
    computedOverflow: 'visible',
    computedVisibility: 'visible',
    computedDisplay: 'block',
    currentTime: 0,
    duration: 300,
    paused: false,
    seeking: false,
    muted: true,
    volume: 50 * actions.YTM_ELEMENT_PER_PLAYER,
    currentSrc: '',
    playCalls: 0,
    classList: {
      names: new Set(),
      add() {},
      remove() {},
      contains() {
        return false;
      },
      toggle() {
        return false;
      },
    },
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
      return child;
    },
    append(...nodes) {
      for (const node of nodes) this.appendChild(node);
    },
    remove() {},
    setAttribute(name, value) {
      this.attributes.set(String(name), String(value));
    },
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    },
    removeAttribute(name) {
      this.attributes.delete(name);
    },
    hasAttribute(name) {
      return this.attributes.has(name);
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(type, props) {
      const event = {
        type: type,
        target: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...props,
      };
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
      return event;
    },
    attachShadow() {
      this.shadowRoot = createElement('#shadow-root');
      return this.shadowRoot;
    },
    play() {
      this.playCalls += 1;
      return Promise.resolve();
    },
    contains(node) {
      return node === this;
    },
  };
  return element;
}

function createDom() {
  const documentElement = createElement('html');
  const body = createElement('body');
  documentElement.appendChild(body);
  const bar = createElement('ytmusic-player-bar');
  documentElement.appendChild(bar);
  const mainPanel = createElement('div');
  mainPanel.setAttribute('id', 'main-panel');
  documentElement.appendChild(mainPanel);

  const docListeners = new Map();
  const winListeners = new Map();

  const document = {
    documentElement: documentElement,
    body: body,
    defaultView: null,
    visibilityState: 'visible',
    createElement: (tagName) => createElement(tagName),
    querySelector: () => null,
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, props) {
      const event = {
        type: type,
        target: documentElement,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...props,
      };
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
      return event;
    },
  };

  const win = {
    document: document,
    location: { href: 'https://music.youtube.com/watch?v=song-a' },
    innerHeight: 800,
    getComputedStyle: (node) => ({
      overflowY: (node && node.computedOverflow) || 'visible',
      visibility: (node && node.computedVisibility) || 'visible',
      display: (node && node.computedDisplay) || 'block',
    }),
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, props) {
      const event = {
        type: type,
        target: documentElement,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        deltaMode: 0,
        deltaY: 0,
        ...props,
      };
      for (const fn of [...(winListeners.get(type) || [])]) fn(event);
      return event;
    },
  };

  document.defaultView = win;

  function makeMedia(videoId, overrides) {
    const media = createElement('video');
    media.currentSrc = 'https://music.youtube.com/stream/' + videoId;
    media.duration = 300;
    media.play = function play() {
      media.playCalls += 1;
      return Promise.resolve();
    };
    Object.assign(media, overrides || {});
    return media;
  }

  function walk(root) {
    const out = [];
    const visit = (node) => {
      out.push(node);
      for (const child of node.children) visit(child);
      if (node.shadowRoot) visit(node.shadowRoot);
    };
    visit(root);
    return out;
  }

  function panel(label) {
    const current = documentElement.children.find((child) => child.hasAttribute(HOST_ATTR));
    if (!current || !current.shadowRoot) return null;
    return walk(current.shadowRoot).find((node) => node.getAttribute('aria-label') === label) || null;
  }

  return {
    win: win,
    document: document,
    documentElement: documentElement,
    makeMedia: makeMedia,
    panel: panel,
  };
}


function createTimers() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();

  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn: fn, ms: ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn: fn, ms: ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    intervalDelays() {
      return [...intervals.values()].map((timer) => timer.ms);
    },
    tickIntervals() {
      for (const timer of [...intervals.values()]) timer.fn();
    },
    flushTimeouts() {
      const pending = [...timeouts.entries()];
      timeouts.clear();
      for (const [, timer] of pending) timer.fn();
    },
  };
}

function createStorage(sections) {
  const data = { playerActions: { sections: sections || [] } };
  return {
    async get(key) {
      return { [key]: data[key] };
    },
    async set(items) {
      Object.assign(data, items);
    },
    subscribe() {
      return () => {};
    },
  };
}

const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function createHarness(options) {
  const settings = options || {};
  const dom = createDom();
  const timers = createTimers();
  const storage = settings.storage || createStorage();
  let media = settings.startWithoutMedia ? null : settings.media || dom.makeMedia('song-a');
  let clock = 1000;

  const controller = actions.createPlayerActions({
    window: dom.win,
    document: dom.document,
    mediaProvider: () => media,
    pageHook: {
      setVolume: async (percent) => ({ volume: percent, applied: true, source: 'player' }),
      syncVolumeUi() {},
    },
    storage: storage,
    timers: timers,
    now: () => clock,
  });

  return {
    controller: controller,
    dom: dom,
    timers: timers,
    media: () => media,
    setMedia(next) {
      media = next;
    },
    advance(ms) {
      clock += ms;
    },
    setHref(href) {
      dom.win.location.href = href;
    },
    pushSong(id, href) {
      controller.setSongId(id, href);
    },
    backstop() {
      return timers.intervalDelays().includes(actions.TICK_MS);
    },
    tickIntervals(n = 1) {
      for (let i = 0; i < n; i += 1) timers.tickIntervals();
    },
    hideTab() {
      dom.document.visibilityState = 'hidden';
      dom.document.dispatch('visibilitychange');
    },
    panel(label) {
      return dom.panel(label);
    },
    fromValue() {
      const node = dom.panel('From');
      return node ? node.value : '';
    },
    status() {
      const node = dom.panel('Section status');
      return node ? node.textContent : '';
    },
    async start() {
      await controller.start();
      await settle();
    },
  };
}


test('e2e: range 25-60 seeks back on overrun', async () => {
  const h = createHarness({ storage: createStorage([{ videoId: 'song-a', startSeconds: 25, endSeconds: 60 }]) });
  await h.start();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  h.media().currentTime = 61;
  h.tickIntervals();
  assert.equal(h.media().currentTime, 25);
});

test('e2e: identity churn does not disarm', async () => {
  const h = createHarness({ storage: createStorage([{ videoId: 'song-a', startSeconds: 25, endSeconds: 60 }]) });
  await h.start();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  assert.equal(h.backstop(), true);
});

test('e2e: hidden tab still enforces', async () => {
  const h = createHarness({ storage: createStorage([{ videoId: 'song-a', startSeconds: 25, endSeconds: 60 }]) });
  await h.start();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  h.hideTab();
  h.media().currentTime = 61;
  h.tickIntervals();
  assert.equal(h.media().currentTime, 25);
});

test('e2e: commit after Repeat unticked re-arms', async () => {
  const h = createHarness();
  await h.start();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  const repeat = h.panel('Repeat');
  if (repeat) {
    repeat.checked = false;
    repeat.dispatchEvent('change');
  }
  const fromInput = h.panel('From');
  fromInput.value = '0:25';
  fromInput.dispatchEvent('change');
  await settle();
  assert.equal(h.backstop(), true);
});

test('e2e: range restored on returning to the song', async () => {
  const h = createHarness({ storage: createStorage([{ videoId: 'song-a', startSeconds: 25, endSeconds: 60 }]) });
  await h.start();
  h.pushSong('song-b', 'https://music.youtube.com/watch?v=song-b');
  await settle();
  h.pushSong('song-a', 'https://music.youtube.com/watch?v=song-a');
  await settle();
  h.tickIntervals();
  await settle();
  assert.equal(h.fromValue(), '0:25');
});
