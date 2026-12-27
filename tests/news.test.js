'use strict';

// Tests version-compare / what's-new trigger logic (shared.js), background.js runSetup + icon dot,
// and popup.js what's-new card rendering, mini collapse/expand, link, and dismissal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AAM = require('../shared.js');
const AAT = require('../trust.js');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const BACKGROUND = read('background.js');
const POPUP = read('popup.js');
const EN_MESSAGES = JSON.parse(read('_locales/en/messages.json'));

const flush = () => new Promise(resolve => setImmediate(resolve));

test('newsKey formats major and minor version segments', () => {
  assert.equal(AAM.newsKey('1.7.0'), 'newsItems_1_7');
  assert.equal(AAM.newsKey('2.10.3'), 'newsItems_2_10');
  assert.equal(AAM.newsKey('1.7'), 'newsItems_1_7');
  assert.equal(AAM.newsKey(''), '');
  assert.equal(AAM.newsKey('invalid'), '');
});

test('shouldShowNews handles fresh install, 1.4.x upgrade, patch bump, and minor/major bump', () => {
  // Fresh install: never show notice
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.0', lastVersion: '', existingUser: false, hasNotes: true }), false);

  // Upgrade from 1.4.x (no lastVersion yet, detected via installedAt / welcomeShown)
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.0', lastVersion: '', existingUser: true, hasNotes: true }), true);
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.0', lastVersion: '', existingUser: true, hasNotes: false }), false);

  // Same version or patch-only bump
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.0', lastVersion: '1.5.0', existingUser: true, hasNotes: true }), false);
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.1', lastVersion: '1.5.0', existingUser: true, hasNotes: true }), false);

  // Minor bump with and without notes key
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.5.0', lastVersion: '1.4.2', existingUser: true, hasNotes: true }), true);
  assert.equal(AAM.shouldShowNews({ currentVersion: '1.6.0', lastVersion: '1.5.0', existingUser: true, hasNotes: false }), false);

  // Major bump with and without notes key
  assert.equal(AAM.shouldShowNews({ currentVersion: '2.0.0', lastVersion: '1.5.0', existingUser: true, hasNotes: true }), true);
  assert.equal(AAM.shouldShowNews({ currentVersion: '2.0.0', lastVersion: '1.5.0', existingUser: true, hasNotes: false }), false);
});

function makeBackgroundEnv({ version = '1.7.0', sync = {}, local = {}, messages = EN_MESSAGES } = {}) {
  const store = {
    sync: { ...sync },
    local: { ...local },
    session: { pendingByTab: {} },
  };
  const iconCalls = [];
  const tabsCreated = [];
  const onChangedListeners = [];
  const onInstalledListeners = [];

  const makeArea = name => ({
    get(query) {
      if (query === null) return Promise.resolve({ ...store[name] });
      if (typeof query === 'string') return Promise.resolve(query in store[name] ? { [query]: store[name][query] } : {});
      const out = { ...query };
      for (const k of Object.keys(query)) if (k in store[name]) out[k] = store[name][k];
      return Promise.resolve(out);
    },
    set(values) {
      const changes = {};
      for (const [k, v] of Object.entries(values)) {
        changes[k] = { oldValue: store[name][k], newValue: v };
        store[name][k] = v;
      }
      for (const fn of onChangedListeners) fn(changes, name);
      return Promise.resolve();
    },
    remove(keys) {
      for (const k of [].concat(keys)) delete store[name][k];
      return Promise.resolve();
    },
  });

  class FakeOffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() {
      const { width, height } = this;
      return {
        drawImage() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {},
        getImageData: () => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
      };
    }
  }

  const ctx = {
    AAM,
    console,
    OffscreenCanvas: FakeOffscreenCanvas,
    fetch: () => Promise.resolve({ blob: () => Promise.resolve({}) }),
    createImageBitmap: () => Promise.resolve({ close() {} }),
    importScripts() {},
    chrome: {
      runtime: {
        getManifest: () => ({ version }),
        getURL: p => `chrome-extension://test/${p}`,
        onInstalled: { addListener: fn => onInstalledListeners.push(fn) },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} },
      },
      i18n: {
        getMessage: key => messages[key]?.message || '',
      },
      action: {
        setBadgeBackgroundColor: () => Promise.resolve(),
        setBadgeText: () => Promise.resolve(),
        setIcon: opts => { iconCalls.push(opts); return Promise.resolve(); },
      },
      tabs: {
        create: opts => tabsCreated.push(opts),
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
      },
      storage: {
        sync: makeArea('sync'),
        local: makeArea('local'),
        session: makeArea('session'),
        onChanged: { addListener: fn => onChangedListeners.push(fn) },
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(BACKGROUND, ctx);
  return {
    store,
    iconCalls,
    tabsCreated,
    runInstalled: () => onInstalledListeners[0](),
    setLocal: values => ctx.chrome.storage.local.set(values),
  };
}

test('background runSetup: fresh install records lastVersion without showing notice', async () => {
  const env = makeBackgroundEnv({ version: '1.7.0' });
  await env.runInstalled();
  assert.equal(env.store.local.lastVersion, '1.7.0');
  assert.equal(env.store.local.newsVersion, undefined);
  assert.equal(env.tabsCreated.length, 1);
  assert.ok(env.iconCalls.at(-1).path);
});

test('background runSetup: 1.6.x upgrade sets newsVersion, draws blue dot, and restores icon on dismiss', async () => {
  const env = makeBackgroundEnv({
    version: '1.7.0',
    sync: { mode: 'trusted' },
    local: { installedAt: 1000, welcomeShown: true, lastVersion: '1.6.0' },
  });
  await env.runInstalled();
  assert.equal(env.store.local.lastVersion, '1.7.0');
  assert.equal(env.store.local.newsVersion, '1.7.0');
  assert.equal(env.tabsCreated.length, 0);
  const dotCall = env.iconCalls.at(-1);
  assert.ok(dotCall.imageData && dotCall.imageData[16] && dotCall.imageData[32]);

  await env.setLocal({ newsVersion: '' });
  await flush();
  assert.ok(env.iconCalls.at(-1).path);
});

test('background runSetup: patch bump and missing notes key do not trigger notice', async () => {
  const patchEnv = makeBackgroundEnv({
    version: '1.7.1',
    sync: { mode: 'trusted' },
    local: { installedAt: 1000, welcomeShown: true, lastVersion: '1.7.0' },
  });
  await patchEnv.runInstalled();
  assert.equal(patchEnv.store.local.lastVersion, '1.7.1');
  assert.equal(patchEnv.store.local.newsVersion, undefined);
  assert.ok(patchEnv.iconCalls.at(-1).path);

  const noNotesEnv = makeBackgroundEnv({
    version: '1.8.0',
    sync: { mode: 'trusted' },
    local: { installedAt: 1000, welcomeShown: true, lastVersion: '1.7.0' },
  });
  await noNotesEnv.runInstalled();
  assert.equal(noNotesEnv.store.local.lastVersion, '1.8.0');
  assert.equal(noNotesEnv.store.local.newsVersion, undefined);
  assert.ok(noNotesEnv.iconCalls.at(-1).path);
});

function makePopupEnv({ local = {}, pendingByTab = {} } = {}) {
  const elements = new Map();
  const openedUrls = [];
  let closed = false;
  function makeStub(sel) {
    const listeners = {};
    const classes = new Set();
    return {
      sel,
      hidden: false,
      checked: false,
      value: '',
      textContent: '',
      href: '',
      children: [],
      dataset: {},
      content: { firstElementChild: { cloneNode: () => makeStub('pending-card') } },
      querySelector: s => makeStub(s),
      classList: {
        toggle(c, force) { if (force === undefined) { classes.has(c) ? classes.delete(c) : classes.add(c); } else if (force) classes.add(c); else classes.delete(c); },
        contains: c => classes.has(c),
        remove: c => classes.delete(c),
      },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      trigger(type, e = { preventDefault() {}, stopPropagation() {} }) { for (const fn of listeners[type] || []) fn(e); },
    };
  }
  const getEl = sel => {
    if (!elements.has(sel)) elements.set(sel, makeStub(sel));
    return elements.get(sel);
  };
  const doc = {
    querySelector: getEl,
    querySelectorAll: () => [],
    createElement: tag => makeStub(tag),
  };
  const store = {
    sync: { ...AAM.SETTINGS_DEFAULTS },
    local: { ...AAM.LOCAL_DEFAULTS, ...local },
    session: { pendingByTab },
  };
  const area = name => ({
    get(defaults) {
      if (defaults === null) return Promise.resolve({ ...store[name] });
      return Promise.resolve({ ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(k => k in store[name]).map(k => [k, store[name][k]])) });
    },
    set(values) { Object.assign(store[name], values); return Promise.resolve(); },
  });
  const I18N = {
    code: 'en',
    load: () => Promise.resolve(),
    t(key, ...subs) {
      let text = EN_MESSAGES[key]?.message ?? key;
      subs.forEach((sub, i) => { text = text.split(`$${i + 1}`).join(String(sub)); });
      return text;
    },
    apply() {},
    ago: () => 'just now',
    clock: () => '12:00',
  };
  const ctx = {
    AAM, AAT, I18N, URLSearchParams, document: doc,
    window: { close() { closed = true; } },
    chrome: {
      runtime: { getManifest: () => ({ version: '1.7.0' }), openOptionsPage() {} },
      i18n: { getUILanguage: () => 'en' },
      tabs: { create({ url }) { openedUrls.push(url); } },
      storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: { addListener() {} } },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(POPUP, ctx);
  return { getEl, store, openedUrls, isClosed: () => closed };
}

test('popup news card renders items, collapses with pending, expands on click, links to releases, and dismisses', async () => {
  // No newsVersion -> hidden
  const none = makePopupEnv();
  await flush();
  assert.equal(none.getEl('#news').hidden, true);

  // Version without notes key -> hidden
  const unknown = makePopupEnv({ local: { newsVersion: '1.8.0' } });
  await flush();
  assert.equal(unknown.getEl('#news').hidden, true);

  // Active news without pending -> shown, not mini
  const full = makePopupEnv({ local: { newsVersion: '1.7.0' } });
  await flush();
  assert.equal(full.getEl('#news').hidden, false);
  assert.equal(full.getEl('#news').classList.contains('mini'), false);
  assert.equal(full.getEl('#news-title').textContent, "What's new in 1.7.0");
  assert.equal(full.getEl('#news-items').children.length, 3);
  assert.equal(full.getEl('#news-all').href, `${AAM.REPO_URL}/releases`);

  // Clicking "All notes" opens releases page
  full.getEl('#news-all').trigger('click');
  assert.deepEqual(full.openedUrls, [`${AAM.REPO_URL}/releases`]);
  assert.equal(full.isClosed(), true);

  // Active news with pending -> starts mini, expands on click, dismiss clears newsVersion
  const mini = makePopupEnv({
    local: { newsVersion: '1.7.0' },
    pendingByTab: { 1: [{ key: 'example.com|Chat', host: 'example.com', chat: 'Chat', ts: Date.now() }] },
  });
  await flush();
  assert.equal(mini.getEl('#news').hidden, false);
  assert.equal(mini.getEl('#news').classList.contains('mini'), true);

  mini.getEl('#news').trigger('click');
  assert.equal(mini.getEl('#news').classList.contains('mini'), false);

  mini.getEl('#news-x').trigger('click');
  assert.equal(mini.getEl('#news').hidden, true);
  assert.equal(mini.store.local.newsVersion, '');
});
