'use strict';

// muse.ai tabs that were open before an install or update. background.js, content.js and bridge.js run for real: the fake
// chrome.scripting runs the files in vm contexts that stand for one page's isolated and MAIN world over one fake DOM
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../shared.js');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const MANIFEST = JSON.parse(read('manifest.json'));
const SCRIPTS = MANIFEST.content_scripts;
const plain = v => JSON.parse(JSON.stringify(v));
// Every delay in the pages runs at a twentieth of its length, in the same order
const SPEED = 20;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms / SPEED));

function oldBridge() {
  try {
    return execFileSync('git', ['show', 'v1.7.1:bridge.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

// --- background.js ---

const tick = () => new Promise(resolve => setImmediate(resolve));

function makeBackground({ tabs = [], store = { sync: {}, local: {}, session: {} }, localSet = () => Promise.resolve(), query = () => Promise.resolve(tabs), executeScript = () => Promise.resolve([{ frameId: 0, documentId: 'doc', result: true }]) } = {}) {
  const calls = [], queries = [], created = [], badges = [], icons = [], installed = [], startup = [];
  const area = name => ({
    get: query => Promise.resolve(typeof query === 'string' ? (query in store[name] ? { [query]: store[name][query] } : {}) : { ...query, ...store[name] }),
    set: values => (name === 'local' ? localSet(values) : Promise.resolve()).then(() => { Object.assign(store[name], values); }),
    remove: () => Promise.resolve(),
  });
  const ctx = {
    AAM, importScripts() {}, setTimeout, console: { info() {}, warn() {}, error() {} },
    chrome: {
      runtime: {
        getManifest: () => MANIFEST,
        onInstalled: { addListener: fn => installed.push(fn) },
        onStartup: { addListener: fn => startup.push(fn) },
        onMessage: { addListener() {} },
      },
      action: {
        setBadgeBackgroundColor: () => Promise.resolve(),
        setBadgeText: v => { badges.push(v); return Promise.resolve(); },
        setIcon: v => { icons.push(v); return Promise.resolve(); },
      },
      tabs: {
        query: q => { queries.push(q); return query(); },
        create: v => created.push(v),
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
      },
      scripting: { executeScript: call => { calls.push(call); return executeScript(call); } },
      storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: { addListener() {} } },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(read('background.js'), ctx);
  return {
    calls, queries, created, badges, icons,
    injected: () => calls.filter(c => c.files),
    install: reason => { for (const fn of installed) fn({ reason }); },
    start: () => { for (const fn of startup) fn(); },
  };
}

test('only an install or an update injects into open tabs', async () => {
  for (const [reason, count] of [['install', 2], ['update', 2], ['chrome_update', 0], ['shared_module_update', 0]]) {
    const bg = makeBackground({ tabs: [{ id: 1 }] });
    bg.install(reason);
    await tick();
    assert.equal(bg.injected().length, count, reason);
    assert.equal(bg.calls.length > 0, count > 0, reason);
  }
  const bg = makeBackground({ tabs: [{ id: 1 }] });
  bg.start();
  await tick();
  assert.equal(bg.calls.length, 0, 'browser start');
});

test('open tabs get the files of the manifest in its order and worlds, in the document that answered', async () => {
  const bg = makeBackground({ tabs: [{ id: 7 }] });
  bg.install('install');
  await tick();
  assert.deepEqual(plain(bg.injected()), SCRIPTS.map(s => ({ target: { tabId: 7, documentIds: ['doc'] }, files: s.js, world: s.world || 'ISOLATED' })));
  for (const s of SCRIPTS) {
    assert.deepEqual(plain(bg.queries[0].url), s.matches);
    assert.deepEqual(MANIFEST.host_permissions, s.matches);
  }
  assert.deepEqual(MANIFEST.permissions, ['storage', 'scripting']);
});

test('a discarded tab is left alone', async () => {
  const bg = makeBackground({ tabs: [{ id: 1, discarded: true }, { id: 2, discarded: false }] });
  bg.install('install');
  await tick();
  assert.deepEqual([...new Set(bg.calls.map(c => c.target.tabId))], [2]);
});

test('a page that has the scripts, or gives no answer to rely on, gets no files', async () => {
  for (const answer of [[{ documentId: 'doc', result: false }], [{ documentId: 'doc', result: null }], []]) {
    const bg = makeBackground({ tabs: [{ id: 1 }], executeScript: () => Promise.resolve(answer) });
    bg.install('update');
    await tick();
    assert.equal(bg.calls.length, 1);
  }
});

test('a tab that rejects and one that never answers hold up nothing', async () => {
  const executeScript = ({ target }) => {
    if (target.tabId === 1) return Promise.reject(new Error('No tab with id: 1'));
    if (target.tabId === 2) return new Promise(() => {});
    return Promise.resolve([{ documentId: 'doc', result: true }]);
  };
  const bg = makeBackground({ tabs: [{ id: 1 }, { id: 2 }, { id: 3 }], executeScript });
  bg.install('install');
  await tick();
  await tick();
  assert.deepEqual(bg.injected().map(c => c.target.tabId), [3, 3]);
  assert.deepEqual(plain(bg.created), [{ url: 'welcome.html' }]);
  assert.equal(bg.badges.length, 1);
  assert.equal(bg.icons.length, 1);
});

test('the saved "Just this once" entries are gone before any tab starts, and only after an install or an update', async () => {
  for (const [reason, left] of [['install', []], ['update', []], ['chrome_update', ['id:a']], ['shared_module_update', ['id:a']]]) {
    const store = { sync: {}, local: { allowOnce: ['id:a'] }, session: {} };
    const seen = [];
    const bg = makeBackground({ store, tabs: [{ id: 1 }], executeScript: () => { seen.push([...store.local.allowOnce]); return Promise.resolve([{ documentId: 'doc', result: true }]); } });
    bg.install(reason);
    await tick();
    assert.deepEqual(plain(store.local.allowOnce), left, reason);
    assert.deepEqual(seen, left.length ? [] : [[], [], []], reason);
  }
});

test('no tab starts while the "Just this once" entries could not be removed', async () => {
  const bg = makeBackground({ tabs: [{ id: 1 }], localSet: values => ('allowOnce' in values ? Promise.reject(new Error('disk full')) : Promise.resolve()) });
  bg.install('update');
  await tick();
  assert.equal(bg.calls.length, 0);
});

test('a failing tab query leaves the welcome page alone', async () => {
  const bg = makeBackground({ query: () => Promise.reject(new Error('no tabs')) });
  bg.install('install');
  await tick();
  assert.deepEqual(plain(bg.created), [{ url: 'welcome.html' }]);
});

// --- a page with both worlds ---

// Selectors as [attr], [attr="v"], tag and :not(...), with comma lists and descendant combinators
function parseCompound(sel) {
  const parts = [];
  const re = /:not\((\[[^\]]*\])\)|\[([\w-]+)(?:="([^"]*)")?\]|([a-z]+)/gy;
  for (let m; re.lastIndex < sel.length;) {
    m = re.exec(sel);
    if (!m) throw new Error(`unsupported selector ${sel}`);
    const [, not, name, value, tag] = m;
    if (not) { const inner = parseCompound(not); parts.push(el => !inner(el)); }
    else if (tag) parts.push(el => el.tag === tag);
    else parts.push(el => (value === undefined ? el.attrs.has(name) : el.attrs.get(name) === value));
  }
  return el => parts.every(p => p(el));
}

function matches(el, selector) {
  return selector.split(',').map(s => s.trim()).some(sel => {
    const chain = sel.split(/\s+/).map(parseCompound);
    if (!chain.at(-1)(el)) return false;
    let k = chain.length - 2;
    for (let p = el.parent; p && k >= 0; p = p.parent) if (chain[k](p)) k--;
    return k < 0;
  });
}

class El {
  constructor(tag, attrs = {}, children = [], text = '') {
    Object.assign(this, { tag, attrs: new Map(Object.entries(attrs)), children: [], text, parent: null, clicks: 0 });
    for (const c of children) this.append(c);
  }
  append(c) { c.parent = this; this.children.push(c); return c; }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  matches(sel) { return matches(this, sel); }
  closest(sel) { for (let e = this; e; e = e.parent) if (e.matches(sel)) return e; return null; }
  get parentElement() { return this.parent; }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter(e => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false; }
  get root() { let e = this; while (e.parent) e = e.parent; return e; }
  get isConnected() { return !!this.root.page; }
  get innerText() { return [this.text, ...this.children.map(c => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }
  get childNodes() { return this.children; }
  get disabled() { return this.attrs.has('disabled'); }
  getClientRects() { return [{}]; }
  click() { this.clicks++; }
  dispatchEvent(e) { e.target = this; this.root.page?.capture(e); return true; }
}

class Ev {
  constructor(type, init = {}) { Object.assign(this, init); this.type = type; this.stopped = false; }
  stopPropagation() { this.stopped = true; }
}

function eventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, options) { listeners.push({ type, fn, once: !!options?.once }); },
    removeEventListener(type, fn) { const i = listeners.findIndex(l => l.type === type && l.fn === fn); if (i >= 0) listeners.splice(i, 1); },
    emit(e) {
      for (const l of listeners.filter(l => l.type === e.type)) {
        if (l.once) listeners.splice(listeners.indexOf(l), 1);
        l.fn(e);
      }
    },
    dispatchEvent(e) { this.emit(e); return true; },
    count: type => listeners.filter(l => l.type === type).length,
  };
}

// The page and what runs in it: live intervals and observers, listeners, and the errors Chrome would print to the console
function makePage() {
  const html = new El('html');
  const body = html.append(new El('body'));
  const window = eventTarget();
  const document = Object.assign(eventTarget(), {
    documentElement: html, body,
    querySelectorAll: sel => html.querySelectorAll(sel),
    querySelector: sel => html.querySelector(sel),
    getElementById: id => html.descendants().find(e => e.getAttribute('id') === id) || null,
  });
  const clock = { now: Date.now() };
  const page = {
    body, window, document, clock, errors: [],
    // An event goes through the window's capture listeners before the document's
    capture(e) { window.emit(e); if (!e.stopped) document.emit(e); },
  };
  html.page = page;
  const world = extra => {
    const intervals = new Set(), observers = new Set();
    let id = 0;
    const ctx = vm.createContext({
      document, URL, Element: El, Event: Ev, CustomEvent: Ev, KeyboardEvent: Ev, PointerEvent: Ev, console: { info() {}, warn() {} },
      Date: class extends Date { static now() { return clock.now; } },
      MutationObserver: class { constructor(fn) { this.fn = fn; } observe() { observers.add(this); } disconnect() { observers.delete(this); } },
      setTimeout: (fn, ms = 0) => setTimeout(fn, ms / SPEED), clearTimeout,
      setInterval: fn => { intervals.add(++id); return id; }, clearInterval: n => intervals.delete(n),
      ...extra,
    });
    return { ctx, intervals, observers };
  };
  page.main = world({ window });
  page.run = (where, sources) => {
    for (const source of sources) {
      try { vm.runInContext(source, where.ctx); } catch (e) { page.errors.push(e.message); }
    }
  };
  // The isolated world of one installed version, whose chrome.* dies when the next one replaces it. The next one gets the
  // store of the one before, as an update keeps chrome.storage
  page.extension = (sync = { mode: 'all' }, store = { sync: { ...AAM.SETTINGS_DEFAULTS, ...sync }, local: { ...AAM.LOCAL_DEFAULTS }, session: {} }) => {
    const area = name => ({
      get(defaults, cb) { const out = { ...defaults, ...store[name] }; if (cb) cb(out); return Promise.resolve(out); },
      set(values) { Object.assign(store[name], values); return Promise.resolve(); },
    });
    const runtime = { id: 'test', sendMessage: () => Promise.resolve() };
    const isolated = world({ chrome: { runtime, storage: { sync: area('sync'), local: area('local'), onChanged: { addListener() {} } } } });
    const inject = ({ js, world }) => page.run(world === 'MAIN' ? page.main : isolated, js.map(read));
    return {
      ...isolated,
      store,
      kill() { delete runtime.id; },
      manifestInjection: () => SCRIPTS.forEach(inject),
      async executeScript({ func, files, world }) {
        if (files) inject({ js: files, world });
        return [{ frameId: 0, documentId: 'doc', result: func ? await vm.runInContext(`(${func})()`, isolated.ctx) : null }];
      },
    };
  };
  // An ordinary page load, until the bridge has marked the page once
  page.load = async extension => {
    extension.manifestInjection();
    await sleep(200);
  };
  // Waits for the scripts of a tab open during the install or update
  page.openTab = async extension => {
    makeBackground({ tabs: [{ id: 1 }], store: extension.store, executeScript: extension.executeScript }).install('update');
    await sleep(1600);
  };
  return page;
}

// A website card whose approval data hangs on its fiber as in muse, inside a fabricated React tree
function addCard(page, { approval = {}, menu = false } = {}) {
  const allow = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], 'Allow once');
  const more = new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'true', 'aria-controls': 'menu-1' }, [], 'More allow options');
  const always = new El('div', { role: 'menuitem' }, [], 'Always allow this site');
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel' }, [
    new El('p', {}, [], 'Access example.com? The assistant wants to open this website.'),
    new El('div', {}, [allow, ...(menu ? [more] : []), new El('button', {}, [], 'Deny')]),
  ]);
  const root = { memoizedProps: {} };
  root.stateNode = { current: root };
  root.child = { return: root, memoizedProps: { approval: { approvalId: 'appr-1', policySubject: 'site.access', payloadPreview: 'Destination: https://example.com', ...approval } } };
  card.__reactFiber$test = root.child;
  page.body.append(card);
  if (menu) page.body.append(new El('div', { id: 'menu-1', role: 'menu' }, [always]));
  return { card, allow, always };
}

const RETRY_MS = 5000;

function assertOneCopy(page, extension, message) {
  assert.deepEqual(page.errors, [], message);
  const live = [extension.intervals.size, extension.observers.size, page.document.count('click'), page.main.intervals.size, page.main.observers.size, page.window.count('maa-mark')];
  assert.deepEqual(live, [1, 1, 1, 1, 1, 1], message);
}

test('a tab open since before the install starts working without a reload', async () => {
  const page = makePage(), extension = page.extension();
  const { allow } = addCard(page);
  await page.openTab(extension);
  assertOneCopy(page, extension);
  page.clock.now += RETRY_MS;
  extension.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 1);
});

test('a page that also gets the manifest injection runs one copy and clicks an approval once', async () => {
  const cases = {
    'manifest first': (extension, install) => { extension.manifestInjection(); return install(); },
    'manifest right after the check started': (extension, install) => { const done = install(); setTimeout(extension.manifestInjection, 200 / SPEED); return done; },
  };
  for (const [name, order] of Object.entries(cases)) {
    const page = makePage(), extension = page.extension();
    const { allow } = addCard(page);
    await order(extension, () => page.openTab(extension));
    assertOneCopy(page, extension, name);
    page.clock.now += RETRY_MS - 1;
    extension.ctx.scan();
    await tick();
    assert.equal(allow.clicks, 1, name);
  }
});

// --- content.js after an update ---

test('an approval the old copy just clicked is not clicked again by the new copy', async () => {
  const page = makePage(), old = page.extension();
  const { allow } = addCard(page);
  await page.load(old);
  old.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 1);
  old.kill();
  const next = page.extension();
  await page.openTab(next);
  old.ctx.scan();
  assert.equal(old.intervals.size + old.observers.size, 0);
  assertOneCopy(page, next);
  page.clock.now += RETRY_MS - 1;
  next.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 1);
  // Still there after the usual retry time: clicked again, as the old copy would have done
  page.clock.now += 1;
  next.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 2);
});

// The update lands between the old copy's click and its removal of the entry, and muse leaves the card on the page
test('a "Just this once" the old copy already spent is not spent again after the update, also on a checkout', async () => {
  for (const approval of [{}, { browserCheckoutApproval: {} }]) {
    const page = makePage(), old = page.extension({ mode: 'trusted' });
    const { allow } = addCard(page, { approval });
    old.store.local.allowOnce = ['id:appr-1'];
    await page.load(old);
    old.ctx.scan();
    old.kill();
    assert.equal(allow.clicks, 1);
    await tick();
    assert.deepEqual(plain(old.store.local.allowOnce), ['id:appr-1']);
    const next = page.extension(undefined, old.store);
    await page.openTab(next);
    assertOneCopy(page, next);
    for (let i = 0; i < 3; i++) {
      page.clock.now += RETRY_MS;
      next.ctx.scan();
      await tick();
    }
    assert.equal(allow.clicks, 1);
  }
});

test('a "Just this once" pressed after the update is used, even before the tab has started', async () => {
  const page = makePage(), extension = page.extension({ mode: 'trusted' });
  const { allow } = addCard(page, { approval: { browserCheckoutApproval: {} } });
  extension.store.local.allowOnce = ['id:old'];
  const started = page.openTab(extension);
  await sleep(300);
  assert.deepEqual([extension.store.local.allowOnce.length, extension.intervals.size], [0, 0]);
  extension.store.local.allowOnce = ['id:appr-1'];
  await started;
  page.clock.now += RETRY_MS;
  extension.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 1);
  assert.deepEqual(plain(extension.store.local.allowOnce), []);
});

test('a copy that loads with its page does not hold its first click', async () => {
  const page = makePage(), extension = page.extension();
  const { allow } = addCard(page);
  await page.load(extension);
  extension.ctx.scan();
  await tick();
  assert.equal(allow.clicks, 1);
});

test('a copy replaced while it waits for the allow menu clicks nothing', async () => {
  for (const [replaced, clicks] of [[false, 1], [true, 0]]) {
    const page = makePage(), extension = page.extension();
    const { allow, always } = addCard(page, { menu: true });
    await page.load(extension);
    extension.ctx.scan();
    if (replaced) extension.kill();
    await sleep(400);
    assert.deepEqual([allow.clicks, always.clicks], [0, clicks], `replaced=${replaced}`);
  }
});

// --- two bridges ---

// What a maa-mark request leaves on the card, read as content.js does
function request(card) {
  card.setAttribute('data-maa-mark-request', 'token-1');
  card.dispatchEvent(new Ev('maa-mark'));
  assert.equal(card.getAttribute('data-maa-marked'), 'token-1');
  return ['data-maa-purchase', 'data-maa-approval-id', 'data-maa-site'].map(name => card.getAttribute(name));
}

test('a newer bridge stops the one before it: listener, observer, interval and pending timer', async () => {
  const page = makePage();
  const { card } = addCard(page);
  page.run(page.main, [read('bridge.js')]);
  const [first] = page.main.observers;
  // Its first update is still pending here. Without the newer copy's own timer nothing may be marked
  page.window.dispatchEvent(new Ev('maa-bridge-stop'));
  assert.deepEqual([page.main.intervals.size, page.main.observers.size, page.window.listeners.length], [0, 0, 0]);
  await sleep(200);
  assert.equal(card.hasAttribute('data-maa-approval-id'), false);

  page.run(page.main, [read('bridge.js'), read('bridge.js')]);
  assert.deepEqual(page.errors, []);
  assert.deepEqual([page.main.intervals.size, page.main.observers.size, page.window.count('maa-mark'), page.window.count('maa-bridge-stop')], [1, 1, 1, 1]);
  assert.equal(page.main.observers.has(first), false);
  assert.deepEqual(request(card), [null, 'appr-1', 'example.com']);
});

// 1.7.1 as published, except that what it reads is wrong on purpose: its answers must be told apart from the new bridge's
function wrongOldBridge(source) {
  const wrong = {
    'function isPurchaseApproval(approval) {': 'return false;',
    'function destinationOf(approval) {': "return 'old.example';",
    'function writeOption(button, mark) {': "for (const name of Object.values(OPTION_ATTRS)) button.setAttribute(name, 'old'); return;",
    "setAttr(el, 'data-maa-approval-id', marks?.approvalId);": "setAttr(el, 'data-maa-approval-id', 'old-id');",
  };
  return Object.entries(wrong).reduce((s, [line, extra]) => {
    assert.equal(s.split(line).length, 2, line);
    return s.replace(line, `${line} ${extra}`);
  }, source);
}

test('next to the 1.7.1 bridge, the marks after a request are the new bridge\'s', { skip: !oldBridge() && 'v1.7.1 is not in this clone' }, async () => {
  const page = makePage();
  const { card, allow } = addCard(page, { approval: { browserCheckoutApproval: {} } });
  page.run(page.main, [wrongOldBridge(oldBridge())]);
  assert.deepEqual(request(card), [null, 'old-id', 'old.example']);
  page.run(page.main, [read('bridge.js')]);
  // Both still write on their own timers, the old one last here
  await sleep(200);
  const [oldObserver] = page.main.observers;
  oldObserver.fn();
  await sleep(200);
  assert.equal(card.getAttribute('data-maa-approval-id'), 'old-id');
  assert.deepEqual(request(card), ['1', 'appr-1', 'example.com']);
  for (const name of ['data-maa-option-kind', 'data-maa-label-kind', 'data-maa-scope', 'data-maa-option-maybe']) assert.equal(allow.hasAttribute(name), false, name);
  assert.deepEqual(page.errors, []);
});
