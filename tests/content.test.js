'use strict';

// Runs content.js in a vm context against a minimal fake DOM and chrome API, with a stand-in for bridge.js answering
// the maa-mark requests, so scan() can be checked end to end
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../shared.js');
const AAG = require('../guard.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const CONTENT = read('content.js');
// main before this change, to check that the panel surface still behaves exactly as there
const MAIN_COMMIT = '3720d1f';
function mainSources() {
  try {
    const show = file => execFileSync('git', ['show', `${MAIN_COMMIT}:${file}`], { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return ['shared.js', 'guard.js', 'content.js'].map(show);
  } catch {
    return null;
  }
}

// Selectors content.js uses: comma lists, descendant combinators, tag, [attr], [attr="v"] and :not(...)
function parseCompound(sel) {
  const parts = [];
  let i = 0;
  const tag = sel.match(/^[a-z]+/i);
  if (tag) { parts.push(el => el.tag === tag[0].toLowerCase()); i = tag[0].length; }
  while (i < sel.length) {
    if (sel[i] === '[') {
      const end = sel.indexOf(']', i);
      const m = sel.slice(i + 1, end).match(/^([\w-]+)(?:="([^"]*)")?$/);
      const [, name, value] = m;
      parts.push(el => (value === undefined ? el.attrs.has(name) : el.attrs.get(name) === value));
      i = end + 1;
    } else if (sel.startsWith(':not(', i)) {
      let depth = 1, j = i + 5;
      for (; depth; j++) depth += sel[j] === '(' ? 1 : sel[j] === ')' ? -1 : 0;
      const inner = parseCompound(sel.slice(i + 5, j - 1));
      parts.push(el => !inner(el));
      i = j;
    } else throw new Error(`unsupported selector ${sel}`);
  }
  return el => parts.every(p => p(el));
}

function matches(el, selector) {
  return selector.split(',').map(s => s.trim()).some(sel => {
    const chain = sel.split(/\s+/).map(parseCompound);
    if (!chain[chain.length - 1](el)) return false;
    let k = chain.length - 2;
    for (let p = el.parent; p && k >= 0; p = p.parent) if (p.tag && chain[k](p)) k--;
    return k < 0;
  });
}

class El {
  constructor(tag, attrs = {}, children = [], text = '') {
    this.tag = tag;
    this.attrs = new Map(Object.entries(attrs));
    this.children = [];
    this.text = text;
    this.parent = null;
    this.hidden = false;
    this.clicks = 0;
    for (const c of children) this.append(c);
  }
  append(c) { c.parent = this; this.children.push(c); return c; }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  matches(sel) { return matches(this, sel); }
  closest(sel) { for (let e = this; e && e.tag; e = e.parent) if (e.matches(sel)) return e; return null; }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter(e => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false; }
  get isConnected() { let e = this; while (e.parent) e = e.parent; return e.isRoot === true; }
  get innerText() { return [this.text, ...this.children.map(c => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }
  get disabled() { return this.attrs.has('disabled'); }
  getClientRects() { return this.hidden ? [] : [{}]; }
  click() { this.clicks++; }
  dispatchEvent(e) { e.target = this; for (const fn of doc.listeners[e.type] || []) fn(e); return true; }
}

let doc;
function makeDocument() {
  const html = new El('html');
  const body = html.append(new El('body'));
  html.isRoot = true;
  doc = {
    documentElement: html,
    body,
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    dispatchEvent(e) { e.target = this; for (const fn of this.listeners[e.type] || []) fn(e); return true; },
    querySelectorAll: sel => html.querySelectorAll(sel),
    querySelector: sel => html.querySelector(sel),
    getElementById: id => html.descendants().find(e => e.getAttribute('id') === id) || null,
  };
  return doc;
}

// Loads content.js with the given stored settings; returns the context and what it reported to the background.
// sources replaces shared.js, guard.js and content.js with other versions of them
function loadContent(sync = {}, sources = null) {
  const reports = [], changed = [];
  const store = { sync: { ...AAM.SETTINGS_DEFAULTS, ...sync }, local: { allowOnce: [] } };
  const area = name => ({
    get(defaults, cb) {
      const out = defaults === null ? { ...store[name] } : { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(k => k in store[name]).map(k => [k, store[name][k]])) };
      if (cb) cb(out);
      return Promise.resolve(out);
    },
    set(values) { Object.assign(store[name], values); return Promise.resolve(); },
  });
  const chrome = {
    runtime: { id: 'test', sendMessage(msg) { reports.push(msg); return Promise.resolve(); } },
    storage: { sync: area('sync'), local: area('local'), onChanged: { addListener(fn) { changed.push(fn); } } },
  };
  class Ev { constructor(type, init = {}) { Object.assign(this, init); this.type = type; } }
  const ctx = {
    ...(sources ? {} : { AAM, AAG }), chrome, document: doc, console: { info() {}, warn() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: Ev, KeyboardEvent: Ev, PointerEvent: Ev,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  };
  vm.createContext(ctx);
  for (const source of sources || [CONTENT]) vm.runInContext(source, ctx);
  // Tells content.js what local storage holds as allowOnce, as Chrome does after a write; press saves "Just this once" for a
  // waiting item as the popup does
  const deliver = () => changed.forEach(fn => fn({ allowOnce: { newValue: [...store.local.allowOnce] } }, 'local'));
  const press = item => {
    store.local.allowOnce = [...new Set([...store.local.allowOnce, AAM.onceEntry(item.onceId, item.key)])];
    deliver();
  };
  return { ctx, reports, store, deliver, press, pending: () => Array.from(reports.filter(r => r.type === 'pending').at(-1)?.items || [], i => i.key) };
}

// Stand-in for bridge.js: answers maa-mark for cards holding an approval id. onMark may change attributes first, or return
// false to leave the request unanswered while the old attributes stay
function fakeBridge(onMark = () => {}) {
  doc.addEventListener('maa-mark', e => {
    const el = e.target;
    el.removeAttribute('data-maa-marked');
    if (onMark(el) === false) return;
    if (el.hasAttribute('data-maa-approval-id')) el.setAttribute('data-maa-marked', el.getAttribute('data-maa-mark-request'));
  });
}

const optAttrs = (kind, labelKind, scope = '') => ({ 'data-maa-option-kind': kind, 'data-maa-label-kind': labelKind, ...(scope && { 'data-maa-scope': scope }) });

// A chat-surface card for a website access approval. withData false leaves out every bridge.js option attribute; state is
// the card state bridge.js wrote and marked false leaves the buttons unmarked, as when none of them could be confirmed
function accessCard(buttons, { withData = true, options = null, state = 'clean', marked = withData } = {}) {
  const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'chat', 'data-maa-approval-id': 'appr-test-50' };
  if (withData && options) attrs['data-maa-state'] = state;
  const els = buttons.map(([text, option, extra = {}]) => new El('button', { ...(marked ? option : {}), ...extra }, [], text));
  const card = new El('div', attrs, [new El('p', {}, [], 'Access example.com? The assistant wants to open this website.'), new El('div', {}, els)]);
  doc.body.append(card);
  return { card, buttons: els };
}

const BROAD_OPTIONS = [
  { kind: 'allow_always', labelKind: 'allow_always_scoped', scope: 'connector_all_actions' },
  { kind: 'deny', labelKind: 'deny_for_this_task', scope: '' },
];

test('popup: an untrusted card offering only a broad always and deny is listed as waiting, as on main', () => {
  for (const withData of [false, true]) {
    makeDocument();
    fakeBridge();
    const { buttons } = accessCard([
      ['Always allow all actions', optAttrs('allow_always', 'allow_always_scoped', 'connector_all_actions')],
      ['Deny', optAttrs('deny', 'deny_for_this_task')],
    ], { withData, options: BROAD_OPTIONS });
    const { ctx, pending } = loadContent();
    ctx.scan();
    assert.deepEqual(pending(), ['example.com|'], `withData=${withData}`);
    assert.equal(buttons[0].clicks, 0);
  }
});

test('a trusted card with only a broad always and deny is listed as waiting and never clicked', () => {
  makeDocument();
  fakeBridge();
  const { buttons } = accessCard([
    ['Always allow all actions', optAttrs('allow_always', 'allow_always_scoped', 'connector_all_actions')],
    ['Deny', optAttrs('deny', 'deny_for_this_task')],
  ], { options: BROAD_OPTIONS });
  const { ctx, pending } = loadContent({ mode: 'all' });
  ctx.scan();
  assert.deepEqual(pending(), ['example.com|']);
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0]);
});

const SAFE_OPTIONS = [
  { kind: 'allow_once', labelKind: 'allow_once', scope: '' },
  { kind: 'allow_always', labelKind: 'allow_always_scoped', scope: 'destination' },
  { kind: 'deny', labelKind: 'deny_for_this_task', scope: '' },
];
const SAFE_BUTTONS = [
  ['Allow once', optAttrs('allow_once', 'allow_once'), { 'data-hatch-approval-primary-action': 'true' }],
  ['Always allow this site', optAttrs('allow_always', 'allow_always_scoped', 'destination')],
  ['Deny', optAttrs('deny', 'deny_for_this_task')],
];
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a hidden chat card with client rects is neither clicked nor listed until visible', async () => {
  makeDocument();
  fakeBridge();
  const { card, buttons } = accessCard(SAFE_BUTTONS, { options: SAFE_OPTIONS });
  let visible = false;
  for (const el of [card, ...buttons]) el.checkVisibility = () => visible;
  const { ctx, pending } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(pending(), []);
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0, 0]);
  visible = true;
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 1, 0]);
});

test('a trusted card clicks the single-site always button picked by data', async () => {
  makeDocument();
  fakeBridge();
  const { buttons } = accessCard(SAFE_BUTTONS, { options: SAFE_OPTIONS });
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 1, 0]);
});

test('the pre-click re-check refuses when the fresh mark turns the always button broad', async () => {
  makeDocument();
  let marks = 0;
  fakeBridge(el => {
    if (++marks > 1) el.querySelectorAll('button')[1]?.setAttribute('data-maa-scope', 'connector_all_actions');
  });
  const { buttons } = accessCard(SAFE_BUTTONS, { options: SAFE_OPTIONS });
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0, 0]);
});

test('the pre-click re-check refuses when bridge.js stops answering', async () => {
  makeDocument();
  let marks = 0;
  fakeBridge(el => { if (++marks > 1) el.removeAttribute('data-maa-approval-id'); });
  const { buttons } = accessCard(SAFE_BUTTONS, { options: SAFE_OPTIONS });
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0, 0]);
});

test('with Prefer "Always allow" off, a data card with only an always button is waiting, not clicked', async () => {
  makeDocument();
  fakeBridge();
  const { buttons } = accessCard([SAFE_BUTTONS[1], SAFE_BUTTONS[2]], { options: SAFE_OPTIONS.slice(1) });
  const { ctx, pending } = loadContent({ mode: 'all', preferAlways: false });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0]);
  assert.deepEqual(pending(), ['example.com|']);
});

// Codex re-review P1-3
test('an empty option list that was read clicks nothing, even by text', async () => {
  makeDocument();
  fakeBridge();
  const { buttons } = accessCard(SAFE_BUTTONS, { options: [], state: 'anomalous', marked: false });
  const { ctx, pending } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0, 0]);
  assert.deepEqual(pending(), ['example.com|']);
});

// Codex re-review P1-4 and 3: an anomalous card clicks only its confirmed once, after a fresh answer for the same approval
test('an anomalous card clicks only its confirmed once button, and only on a fresh answer', async () => {
  const onlyOnceMarked = [SAFE_BUTTONS[0], [SAFE_BUTTONS[1][0], {}], [SAFE_BUTTONS[2][0], {}]];
  const cases = [
    ['answering', SAFE_BUTTONS, () => true, [1, 0, 0]],
    ['confirmed once only', onlyOnceMarked, () => true, [1, 0, 0]],
    ['no fresh answer', SAFE_BUTTONS, (el, n) => n <= 1, [0, 0, 0]],
    ['another approval now', SAFE_BUTTONS, (el, n) => { if (n > 1) el.setAttribute('data-maa-approval-id', 'appr-test-51'); }, [0, 0, 0]],
  ];
  for (const [name, spec, onMark, clicks] of cases) {
    makeDocument();
    let n = 0;
    fakeBridge(el => onMark(el, ++n));
    const { buttons } = accessCard(spec, { options: SAFE_OPTIONS, state: 'anomalous' });
    const { ctx } = loadContent({ mode: 'all' });
    ctx.scan();
    await tick();
    assert.deepEqual(buttons.map(b => b.clicks), clicks, name);
  }
  makeDocument();
  fakeBridge();
  const { buttons } = accessCard(SAFE_BUTTONS, { options: SAFE_OPTIONS, state: 'anomalous', marked: false });
  const { ctx, pending } = loadContent({ mode: 'all' });
  ctx.scan();
  await tick();
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0, 0]);
  assert.deepEqual(pending(), ['example.com|']);
});

// A panel card as bridge.js leaves it: the approval id, but no state and no option marks. A primary, a "more allow
// options" menu holding one item, and deny. bare leaves out the approval id too; surface 'chat' makes it a chat card
// whose options were not read
function panelCard({ itemText = 'Always allow this site', primaryText = 'Allow once', bare = false, surface = 'panel' } = {}) {
  const item = new El('div', { role: 'menuitem' }, [], itemText);
  doc.body.append(new El('div', { id: 'menu-test-1', role: 'menu' }, [item]));
  const primary = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], primaryText);
  const menu = new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'true', 'aria-controls': 'menu-test-1' }, [], 'More allow options');
  const deny = new El('button', {}, [], 'Deny');
  const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': surface };
  if (surface === 'chat') attrs['data-hatch-single-approval'] = 'true';
  if (!bare) attrs['data-maa-approval-id'] = 'appr-test-50';
  const card = new El('div', attrs, [new El('p', {}, [], 'Access example.com? The assistant wants to open this website.'), new El('div', {}, [primary, menu, deny])]);
  doc.body.append(card);
  return { card, primary, deny, item };
}
const menuWait = () => new Promise(resolve => setTimeout(resolve, 300));

test('a card hidden while its menu opens cannot approve via a portal or the fallback button', async () => {
  for (const itemText of ['Always allow this site', 'Other']) {
    makeDocument();
    fakeBridge();
    const { card, primary, item } = panelCard({ itemText });
    const { ctx } = loadContent({ mode: 'all' });
    ctx.scan();
    for (const b of card.querySelectorAll('button')) b.checkVisibility = () => false;
    await menuWait();
    assert.deepEqual([primary.clicks, item.clicks], [0, 0], itemText);
  }
});

test('an always item still fading in is clicked, as in a background tab where the menu animation may not run', async () => {
  makeDocument();
  fakeBridge();
  const { primary, item } = panelCard();
  item.checkVisibility = options => !options.checkOpacity;
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await menuWait();
  assert.deepEqual([primary.clicks, item.clicks], [0, 1]);
});

// Codex re-review 2, P2: without data the refused menu stays main's
test('without data, a menu item that disappears before the click leaves the card unclicked, as on main', async () => {
  makeDocument();
  fakeBridge();
  const { primary, item } = panelCard({ bare: true });
  let reads = 0;
  Object.defineProperty(item, 'innerText', { get() { if (!reads++) queueMicrotask(() => { item.parent.children = []; item.parent = null; }); return 'Always allow this site'; } });
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await menuWait();
  assert.deepEqual([primary.clicks, item.clicks], [0, 0]);
});

// Codex re-review 4, P2: on a chat card without data the pre-click check is main's, so a primary disabled while the menu is
// open does not stop the menu item; data turning up meanwhile sends the card back to the next scan instead
test('without data, the pre-click check is main\'s: a menu item is clicked though the primary is disabled meanwhile', async () => {
  for (const [name, dataAppears, clicks] of [['no data', false, 1], ['data turned up', true, 0]]) {
    makeDocument();
    let n = 0;
    fakeBridge(el => {
      if (dataAppears && el.matches('[data-testid]') && ++n > 1) {
        el.setAttribute('data-maa-approval-id', 'appr-test-63');
        el.setAttribute('data-maa-state', 'clean');
      }
    });
    const { primary, item } = panelCard({ bare: true, surface: 'chat' });
    const { ctx } = loadContent({ mode: 'all' });
    ctx.scan();
    primary.setAttribute('disabled', '');
    await menuWait();
    assert.deepEqual([primary.clicks, item.clicks], [0, clicks], name);
  }
});

// Scope cut: the panel and its menu are not read from data; every panel case must click exactly what main clicks
test('a panel card behaves exactly as on main', { skip: !mainSources() && `${MAIN_COMMIT} is not in this clone` }, async () => {
  const fixtures = {
    'always item in the menu': {},
    'no always item in the menu': { itemText: 'Allow once' },
    'broad always item in the menu': { itemText: 'Always allow all actions' },
    'text-only primary': { primaryText: 'Send', itemText: 'Other' },
    'without approval id': { bare: true },
  };
  const settings = { 'prefer always': { mode: 'all' }, 'just once': { mode: 'all', preferAlways: false }, untrusted: {} };
  const run = async (spec, sync, sources) => {
    makeDocument();
    fakeBridge();
    const { primary, deny, item } = panelCard(spec);
    const { ctx, pending } = loadContent(sync, sources);
    ctx.scan();
    await menuWait();
    return { clicks: [primary.clicks, deny.clicks, item.clicks], pending: pending() };
  };
  const main = mainSources();
  for (const [name, spec] of Object.entries(fixtures)) {
    for (const [mode, sync] of Object.entries(settings)) {
      const expected = await run(spec, sync, main);
      assert.deepEqual(await run(spec, sync, null), expected, `${name}, ${mode}`);
    }
  }
  // A sanity check that the fixture exercises the menu at all
  assert.deepEqual((await run({}, { mode: 'all' }, main)).clicks, [0, 0, 1]);
});

test('a chat card read from data never opens a menu: it clicks its once button instead', async () => {
  makeDocument();
  fakeBridge();
  const { card, buttons } = accessCard([SAFE_BUTTONS[0], SAFE_BUTTONS[2]], { options: SAFE_OPTIONS });
  const item = new El('div', { role: 'menuitem' }, [], 'Always allow this site');
  doc.body.append(new El('div', { id: 'menu-test-2', role: 'menu' }, [item]));
  card.children[1].append(new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'menu-test-2' }, [], 'More allow options'));
  let opened = 0;
  doc.addEventListener('pointerdown', () => opened++);
  const { ctx } = loadContent({ mode: 'all' });
  ctx.scan();
  await menuWait();
  assert.deepEqual([...buttons.map(b => b.clicks), item.clicks, opened], [1, 0, 0, 0]);
});

// An action card bridge.js marked with its policy; the log keeps policy and purchase so a row can be trusted later
function postCard() {
  const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'chat', 'data-maa-approval-id': 'appr-test-70', 'data-maa-state': 'clean', 'data-maa-policy': 'connector.example.post.create' };
  const buttons = [
    new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Post'),
    new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
  ];
  doc.body.append(new El('div', attrs, [new El('p', {}, [], 'Post to Example? This task is from Chat A.'), new El('div', {}, buttons)]));
  return buttons;
}

test('log entries store the policy and purchase state of waiting and approved cards', async () => {
  makeDocument();
  fakeBridge();
  postCard();
  const waiting = loadContent();
  waiting.ctx.scan();
  for (let i = 0; i < 4; i++) await tick();
  const [pendingEntry] = waiting.store.local.log;
  assert.deepEqual([pendingEntry.result, pendingEntry.action, pendingEntry.chat, pendingEntry.policy, pendingEntry.purchase], ['pending', 'Post to Example', 'Chat A', 'connector.example.post.create', false]);

  makeDocument();
  fakeBridge();
  const buttons = postCard();
  const trusted = loadContent({ actions: [{ id: 'a1', title: 'Post to Example', chats: [], on: true }] });
  trusted.ctx.scan();
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(buttons[0].clicks, 1);
  const [allowedEntry] = trusted.store.local.log;
  assert.deepEqual([allowedEntry.result, allowedEntry.policy, allowedEntry.purchase], ['allowed', 'connector.example.post.create', false]);
});

// Card -> parseCard -> log entry: the approval data each row keeps. SITE stands in for a muse website policy type
const SITE = 'connector.example.site.open';
const UPLOAD = 'connector.browser.page.upload';

// A chat card with the bridge.js attributes given; set() changes them as a later bridge read would, and onMark runs on each
// fresh mark request
function siteCard(text, marks = {}) {
  makeDocument();
  const hooks = { onMark: () => {} };
  fakeBridge(el => hooks.onMark(el));
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'chat', 'data-maa-state': 'clean' }, [
    new El('p', {}, [], text),
    new El('div', {}, [
      new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Allow'),
      new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
    ]),
  ]);
  doc.body.append(card);
  const set = ({ policy = '', host = '', id = 'appr-test-80', purchase = false }) => {
    const attrs = [['data-maa-policy', policy], ['data-maa-host', host], ['data-maa-approval-id', id], ['data-maa-purchase', purchase ? '1' : '']];
    for (const [name, value] of attrs) {
      if (value) card.setAttribute(name, value);
      else card.removeAttribute(name);
    }
  };
  set(marks);
  const loaded = loadContent();
  const scan = async next => {
    if (next) set(next);
    loaded.ctx.scan();
    for (let i = 0; i < 6; i++) await tick();
    return loaded.store.local.log;
  };
  const trustSite = () => vm.runInContext("settings.sites = [{ id: 's1', host: 'a.example', sub: false, chats: [], on: true }]", loaded.ctx);
  return { ...loaded, scan, set, hooks, trustSite };
}

async function loggedRow(text, marks) {
  const [entry] = await siteCard(text, marks).scan();
  return entry;
}

const ACCESS = 'Access a.example? This task is from Chat A.';
const OPEN_UPLOAD = 'Open a.example to upload a file? This task is from Chat A.';

test('a card titled "open <host>" whose policy is an upload is logged with that policy', async () => {
  const entry = await loggedRow(OPEN_UPLOAD, { policy: UPLOAD, host: 'browser' });
  assert.deepEqual([entry.host, entry.policy, entry.approvalHost, entry.mixed, entry.result], ['a.example', UPLOAD, 'browser', false, 'pending']);
  assert.equal(AAM.parseCard('Open a.example to upload a file?', '', UPLOAD, 'a.example').policy, '');
});

test('a website row logs the policy type and host muse gave, or none', async () => {
  for (const [text, marks] of [[ACCESS, {}], [OPEN_UPLOAD, {}], [ACCESS, { host: 'a.example' }], [ACCESS, { policy: 'connector.example.unknown' }]]) {
    const entry = await loggedRow(text, marks);
    assert.equal(entry.host, 'a.example');
  }
  const site = await loggedRow(ACCESS, { policy: SITE, host: 'a.example' });
  assert.deepEqual([site.policy, site.approvalHost, site.chat], [SITE, 'a.example', 'Chat A']);
});

// Browser connector approvals that can name a site in their title are not website access
test('goto and download connector cards that name a site are logged with their policy', async () => {
  const cards = [
    ['Open a.example? This task is from Chat A.', 'connector.browser.page.goto'],
    ['Access a.example? This task is from Chat A.', 'connector.browser.page.goto'],
    ['Open a.example to download a file? This task is from Chat A.', 'connector.browser.page.download'],
  ];
  for (const [text, policy] of cards) {
    const entry = await loggedRow(text, { policy, host: 'browser' });
    assert.deepEqual([entry.host, entry.policy], ['a.example', policy], text);
  }
});

test('a waiting card read without data first gets the data of a later scan on its one log row', async () => {
  const card = siteCard(ACCESS);
  const [first] = await card.scan();
  assert.deepEqual([first.policy, first.approvalHost], ['', '']);
  const log = await card.scan({ policy: SITE, host: 'a.example' });
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].result, log[0].policy, log[0].approvalHost, log[0].mixed], ['pending', SITE, 'a.example', false]);
  // A later scan that reads nothing keeps what was read
  const [kept] = await card.scan({});
  assert.deepEqual([kept.policy, kept.approvalHost], [SITE, 'a.example']);
});

test('scans that disagree mark the row mixed for good', async () => {
  for (const [before, after] of [[{ policy: SITE }, { policy: UPLOAD }], [{ policy: UPLOAD }, { policy: SITE }], [{ policy: SITE, host: 'a.example' }, { policy: SITE, host: 'browser' }]]) {
    const card = siteCard(ACCESS, before);
    await card.scan();
    const [mixed] = await card.scan(after);
    assert.equal(mixed.mixed, true, JSON.stringify([before, after]));
    const [again] = await card.scan(before);
    assert.equal(again.mixed, true);
  }
});

test('an approved row keeps the evidence read while it waited, never relaxed by the read at the click', async () => {
  for (const [waited, clicked, policy, mixed] of [[{}, { policy: SITE }, SITE, false], [{ policy: UPLOAD }, { policy: SITE }, SITE, true]]) {
    const card = siteCard(ACCESS, waited);
    await card.scan();
    card.trustSite();
    const [entry] = await card.scan(clicked);
    assert.deepEqual([entry.result, entry.policy, entry.mixed], ['allowed', policy, mixed]);
  }
});

test('a later read fills only the row its own approval wrote, never another tab\'s row with the same key', async () => {
  const card = siteCard(ACCESS);
  const [own] = await card.scan();
  // Another muse tab logged a different approval with the same card key after this one
  const other = { ...own, ts: own.ts + 1, approvalId: 'appr-test-81', policy: 'connector.example.unknown', approvalHost: '' };
  card.store.local.log = [other, ...card.store.local.log];
  const log = await card.scan({ policy: SITE, host: 'a.example' });
  assert.equal(log.length, 2);
  assert.deepEqual([log[0].approvalId, log[0].policy, log[0].approvalHost], ['appr-test-81', 'connector.example.unknown', '']);
  assert.deepEqual([log[1].approvalId, log[1].policy, log[1].approvalHost], ['appr-test-80', SITE, 'a.example']);
});

test('a card first read without an approval id is never filled by a later read', async () => {
  const card = siteCard(ACCESS, { id: '' });
  const [first] = await card.scan();
  assert.deepEqual([first.result, first.approvalId, first.policy], ['pending', '', '']);
  const [after] = await card.scan({ policy: SITE, host: 'a.example' });
  assert.deepEqual([after.approvalId, after.policy, after.approvalHost], ['', '', '']);
});

test('two cards with one key in one scan make a mixed row unless they hold the same approval id', async () => {
  for (const [id, mixed] of [['appr-test-81', true], ['', true], ['appr-test-80', false]]) {
    const card = siteCard(ACCESS, { policy: SITE, host: 'a.example' });
    const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel', 'data-maa-state': 'clean', 'data-maa-policy': SITE, 'data-maa-host': 'a.example', ...(id && { 'data-maa-approval-id': id }) };
    doc.body.append(new El('div', attrs, [
      new El('p', {}, [], ACCESS),
      new El('div', {}, [
        new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Allow'),
        new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
      ]),
    ]));
    const log = await card.scan();
    assert.equal(log.length, 1, id);
    assert.equal(log[0].mixed, mixed, id);
  }
});

test('an approved row merges the pre-click re-read: a policy or host that changed there makes it mixed', async () => {
  for (const [change, mixed] of [[null, false], [['data-maa-policy', UPLOAD], true], [['data-maa-host', 'browser'], true]]) {
    const card = siteCard(ACCESS, { policy: SITE, host: 'a.example' });
    card.trustSite();
    let marks = 0;
    // The scan's own read is the first mark; the re-reads before the click come after it
    card.hooks.onMark = el => { if (++marks === 2 && change) el.setAttribute(...change); };
    const [entry] = await card.scan();
    assert.ok(marks >= 2);
    assert.deepEqual([entry.result, entry.mixed], ['allowed', mixed], JSON.stringify(change));
  }
});

test('a purchase seen on any read stays a purchase on the row', async () => {
  const waiting = siteCard(ACCESS, { policy: SITE, purchase: true });
  await waiting.scan();
  const [kept] = await waiting.scan({ policy: SITE, purchase: false });
  assert.deepEqual([kept.result, kept.purchase], ['pending', true]);

  const later = siteCard(ACCESS, { policy: SITE });
  const [before] = await later.scan();
  assert.equal(before.purchase, false);
  const [filled] = await later.scan({ policy: SITE, purchase: true });
  assert.equal(filled.purchase, true);

  const approved = siteCard(ACCESS, { policy: SITE, purchase: true });
  await approved.scan();
  approved.trustSite();
  const [entry] = await approved.scan({ policy: SITE, purchase: false });
  assert.deepEqual([entry.result, entry.purchase], ['allowed', true]);
});

test('an approved row is mixed when what was read while it waited is not the same approval id', async () => {
  for (const [waitedId, mixed] of [['', true], ['appr-test-81', true], ['appr-test-80', false]]) {
    const card = siteCard(ACCESS, { id: waitedId });
    const [first] = await card.scan();
    assert.equal(first.result, 'pending');
    card.trustSite();
    const [entry] = await card.scan({ policy: SITE, host: 'a.example' });
    assert.deepEqual([entry.result, entry.approvalId, entry.mixed], ['allowed', 'appr-test-80', mixed], waitedId);
  }
  // A later waiting read with an id does not make the id-less first read count
  const card = siteCard(ACCESS, { id: '' });
  await card.scan();
  await card.scan({ policy: SITE, host: 'a.example' });
  card.trustSite();
  const [entry] = await card.scan({ policy: SITE, host: 'a.example' });
  assert.deepEqual([entry.result, entry.mixed], ['allowed', true]);
});

test('a purchase seen by the re-read that refuses the click stays on the card\'s rows', async () => {
  const card = siteCard(ACCESS, { policy: SITE, host: 'a.example' });
  const [waiting] = await card.scan();
  assert.deepEqual([waiting.result, waiting.purchase], ['pending', false]);
  card.trustSite();
  let marks = 0;
  card.hooks.onMark = el => { if (++marks === 2) el.setAttribute('data-maa-purchase', '1'); };
  const log = await card.scan();
  assert.deepEqual(Array.from(log, e => [e.result, e.purchase]), [['handled', true]]);
  // Back to waiting on the next scan, read without the purchase: the new row of that approval keeps it
  card.hooks.onMark = () => {};
  vm.runInContext('settings.sites = []', card.ctx);
  const next = await card.scan({ policy: SITE, host: 'a.example' });
  assert.deepEqual(Array.from(next, e => [e.result, e.purchase]), [['pending', true], ['handled', true]]);
});

test('an approved row merges the rows another tab wrote for the same approval id', async () => {
  const template = await loggedRow(ACCESS, { policy: SITE, host: 'a.example' });
  const cases = [[{ purchase: true }, { purchase: true, mixed: false }], [{ mixed: true }, { purchase: false, mixed: true }], [{ approvalId: 'appr-test-81', purchase: true, mixed: true }, { purchase: false, mixed: false }]];
  for (const [other, expected] of cases) {
    const card = siteCard(ACCESS, { policy: SITE, host: 'a.example' });
    card.store.local.log = [{ ...template, ...other }];
    card.trustSite();
    const [entry] = await card.scan();
    assert.deepEqual([entry.result, entry.approvalId, entry.purchase, entry.mixed], ['allowed', 'appr-test-80', expected.purchase, expected.mixed], JSON.stringify(other));
  }
});

// Issue: saving a rule for a waiting card logged 'handled' (the card left the waiting set) and then 'allowed' (the click).
// One approval now ends as one 'allowed' row, whether the rule came from the Waiting list or from Trust on an activity row
const AAT = require('../trust.js');
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const plain = value => JSON.parse(JSON.stringify(value));
const rowsOf = (log, key) => Array.from(log.filter(e => e.key === key), e => e.result);

async function approveAfterTrust(makeCard, ruleFrom) {
  makeDocument();
  fakeBridge();
  const buttons = makeCard();
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const [row] = loaded.store.local.log;
  assert.equal(row.result, 'pending');
  const [item] = Array.from(loaded.reports.filter(r => r.type === 'pending').at(-1).items);
  const settings = vm.runInContext('settings', loaded.ctx);
  Object.assign(settings, ruleFrom({ settings, item, row }));
  loaded.ctx.scan();
  await settle();
  return { buttons, log: loaded.store.local.log, key: row.key, loaded };
}

const siteButtonsCard = () => {
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'chat', 'data-maa-state': 'clean', 'data-maa-approval-id': 'appr-test-90', 'data-maa-policy': SITE }, [
    new El('p', {}, [], ACCESS),
    new El('div', {}, [
      new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Allow'),
      new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
    ]),
  ]);
  doc.body.append(card);
  return card.children[1].children;
};

const PATHS = {
  waiting: ({ settings, item, row }) => AAM.ruleChange(settings, item, row.host ? 'site' : 'action'),
  activity: ({ settings, row }) => AAT.trustPlan(settings, row, 'any').patch,
};

test('one approval after a rule is saved from the Waiting list or an activity row logs one allowed row', async () => {
  for (const [kind, makeCard] of [['website', siteButtonsCard], ['action', postCard]]) {
    for (const [path, ruleFrom] of Object.entries(PATHS)) {
      const { buttons, log, key } = await approveAfterTrust(makeCard, ruleFrom);
      assert.equal(buttons[0].clicks, 1, `${kind} ${path}`);
      assert.deepEqual(rowsOf(log, key), ['allowed'], `${kind} ${path}`);
      assert.equal(log.length, 1, `${kind} ${path}`);
    }
  }
});

test('"Just this once" from the Waiting list also logs one allowed row', async () => {
  const { buttons, log, key } = await approveAfterTrust(postCard, () => ({}));
  assert.equal(buttons[0].clicks, 0);
  assert.deepEqual(rowsOf(log, key), ['pending']);
  makeDocument();
  fakeBridge();
  const again = postCard();
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  loaded.press(lastPending(loaded));
  loaded.ctx.scan();
  await settle();
  assert.equal(again[0].clicks, 1);
  assert.deepEqual(rowsOf(loaded.store.local.log, key), ['allowed']);
});

test('a card the user answers in muse still logs handled', async () => {
  makeDocument();
  fakeBridge();
  postCard();
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  doc.body.children.length = 0;
  loaded.ctx.scan();
  await settle();
  assert.deepEqual(Array.from(loaded.store.local.log, e => e.result), ['handled']);
});

test('a click refused on fresh data after the rule was saved still leaves the row handled, then waiting again', async () => {
  for (const ruleFrom of Object.values(PATHS)) {
    makeDocument();
    let marks = 0;
    let refuse = false;
    fakeBridge(el => { if (refuse && ++marks === 2) el.setAttribute('data-maa-purchase', '1'); });
    const buttons = postCard();
    const loaded = loadContent();
    loaded.ctx.scan();
    await settle();
    const [row] = loaded.store.local.log;
    const [item] = Array.from(loaded.reports.filter(r => r.type === 'pending').at(-1).items);
    const settings = vm.runInContext('settings', loaded.ctx);
    Object.assign(settings, ruleFrom({ settings, item, row }));
    refuse = true;
    loaded.ctx.scan();
    await settle();
    assert.equal(buttons[0].clicks, 0);
    assert.deepEqual(Array.from(loaded.store.local.log, e => e.result), ['handled']);
  }
});

// The Waiting-list input frozen on a card's waiting row, carried to the row that replaces it

// A chat card for an action approval; text and attributes can change between scans as a redraw would
function actionCardEl(text, { id = 'appr-test-95', policy = '' } = {}) {
  const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'chat', 'data-maa-approval-id': id, 'data-maa-state': 'clean', ...(policy && { 'data-maa-policy': policy }) };
  const p = new El('p', {}, [], text);
  const buttons = [
    new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Publish'),
    new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
  ];
  const card = new El('div', attrs, [p, new El('div', {}, buttons)]);
  doc.body.append(card);
  return { card, p, buttons };
}

function withHooks() {
  makeDocument();
  const hooks = { onMark: () => {} };
  fakeBridge(el => hooks.onMark(el));
  return hooks;
}

const lastPending = loaded => Array.from(loaded.reports.filter(r => r.type === 'pending').at(-1).items)[0];
const offeredRow = (log, row) => AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(row);
const PUBLISH = 'connector.example.publish';

test('a waiting row freezes the Waiting-list input, the allowed row carries it, and Trust saves its permission type', async () => {
  withHooks();
  const { buttons } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const item = lastPending(loaded);
  const [pending] = loaded.store.local.log;
  assert.deepEqual(plain(pending.waitingInput), { key: item.key, host: '', chat: 'Chat A', action: 'Publish draft', policy: PUBLISH, site: '' });
  loaded.press(item);
  loaded.ctx.scan();
  await settle();
  assert.equal(buttons[0].clicks, 1);
  const log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => e.result), ['allowed']);
  assert.deepEqual(plain(log[0].waitingInput), plain(pending.waitingInput));
  assert.equal(log[0].inputChanged, undefined);
  assert.equal(offeredRow(log, log[0]), true);
  // The rule is the permission type of what Waiting showed, in the picked chats
  for (const [pick, chats] of [['any', []], ['only', ['Chat A']]]) {
    const activity = AAT.trustPlan(AAM.SETTINGS_DEFAULTS, log[0], pick).patch;
    assert.deepEqual(plain(activity).actions.map(({ id, ...r }) => r), [{ title: '', policy: item.policy, chats, on: true }], pick);
  }
});

test('a policy a pre-click read adds to the row is not trusted: the input keeps what Waiting showed and the row offers nothing', async () => {
  const hooks = withHooks();
  const { buttons } = actionCardEl('Publish draft? This task is from Chat A.');
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const item = lastPending(loaded);
  assert.equal(item.policy, '');
  const settings = vm.runInContext('settings', loaded.ctx);
  Object.assign(settings, AAM.ruleChange(settings, item, 'action'));
  let marks = 0;
  hooks.onMark = el => { if (++marks >= 2) el.setAttribute('data-maa-policy', PUBLISH); };
  loaded.ctx.scan();
  await settle();
  assert.equal(buttons[0].clicks, 0);
  const log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.result, e.policy, e.mixed]), [['handled', PUBLISH, false]]);
  assert.equal(log[0].waitingInput.policy, '');
  assert.equal(log[0].inputChanged, true);
  assert.equal(offeredRow(log, log[0]), false);
});

test('a card redrawn with another title under the same key offers nothing, while waiting or at the click', async () => {
  for (const when of ['waiting', 'click']) {
    const hooks = withHooks();
    const { p, buttons } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
    const loaded = loadContent();
    loaded.ctx.scan();
    await settle();
    const item = lastPending(loaded);
    if (when === 'waiting') {
      p.text = 'Share document? This task is from Chat A.';
      loaded.ctx.scan();
      await settle();
      assert.deepEqual(Array.from(loaded.store.local.log, e => [e.result, e.inputChanged]), [['pending', true]], when);
    } else {
      let marks = 0;
      hooks.onMark = () => { if (++marks >= 2) p.text = 'Share document? This task is from Chat A.'; };
    }
    loaded.press(item);
    loaded.ctx.scan();
    await settle();
    assert.equal(buttons[0].clicks, 1, when);
    const log = loaded.store.local.log;
    assert.deepEqual(Array.from(log, e => e.result), ['allowed'], when);
    if (when === 'waiting') assert.equal(log[0].action, 'Share document');
    assert.equal(log[0].waitingInput.action, 'Publish draft', when);
    assert.equal(log[0].inputChanged, true, when);
    assert.equal(offeredRow(log, log[0]), false, when);
  }
});

test('a card approved without ever waiting logs no input and offers nothing', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent({ actions: [{ id: 'a1', title: 'Publish draft', chats: [], on: true }] });
  loaded.ctx.scan();
  await settle();
  const log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => e.result), ['allowed']);
  assert.equal(log[0].waitingInput, undefined);
  assert.equal(AAT.offers({ ...AAM.SETTINGS_DEFAULTS }, log).size, 0);
});

// A right-panel section: an expanded panel card that stays untrusted, and a collapsed preview row for the card under test
function panelWithPreview({ previewPolicy = true } = {}) {
  const section = new El('section');
  doc.body.append(section);
  const other = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel', 'data-maa-approval-id': 'appr-test-96', 'data-maa-state': 'clean', 'data-maa-policy': 'connector.example.other' }, [
    new El('p', {}, [], 'Send a message? This task is from Chat A.'),
    new El('div', {}, [
      new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Send'),
      new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
    ]),
  ]);
  section.append(other);
  const previewAttrs = { 'aria-expanded': 'false', 'data-maa-approval-id': 'appr-test-97', ...(previewPolicy && { 'data-maa-policy': 'connector.example.post.create' }) };
  const preview = section.append(new El('button', previewAttrs, [], 'Post to Example? This task is from Chat A.'));
  // muse expands the preview into a full panel card in its place
  const expand = () => {
    section.children.splice(section.children.indexOf(preview), 1);
    const attrs = { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel', 'data-maa-approval-id': 'appr-test-97', 'data-maa-state': 'clean', 'data-maa-policy': 'connector.example.post.create' };
    const buttons = [
      new El('button', { ...optAttrs('allow_once', 'allow_once'), 'data-hatch-approval-primary-action': 'true' }, [], 'Post'),
      new El('button', optAttrs('deny', 'deny_for_this_task'), [], 'Deny'),
    ];
    section.append(new El('div', attrs, [new El('p', {}, [], 'Post to Example? This task is from Chat A.'), new El('div', {}, buttons)]));
    return buttons;
  };
  const dismiss = () => section.children.splice(section.children.indexOf(preview), 1);
  return { preview, expand, dismiss };
}

async function previewWaiting(ruleFrom) {
  withHooks();
  const panel = panelWithPreview();
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const key = 'connector.example.post.create|Chat A';
  const item = Array.from(loaded.reports.filter(r => r.type === 'pending').at(-1).items).find(i => i.key === key);
  const row = loaded.store.local.log.find(e => e.key === key);
  assert.equal(row.result, 'pending');
  const settings = vm.runInContext('settings', loaded.ctx);
  Object.assign(settings, ruleFrom({ settings, item, row }));
  loaded.ctx.scan();
  await settle();
  assert.equal(panel.preview.clicks, 1);
  return { ...panel, loaded, key };
}

test('a trusted collapsed preview expanded and clicked logs one allowed row, via the Waiting list or an activity row', async () => {
  for (const [path, ruleFrom] of Object.entries(PATHS)) {
    const { loaded, key, expand } = await previewWaiting(ruleFrom);
    assert.deepEqual(rowsOf(loaded.store.local.log, key), ['pending'], path);
    const buttons = expand();
    loaded.ctx.scan();
    await settle();
    assert.equal(buttons[0].clicks, 1, path);
    assert.deepEqual(rowsOf(loaded.store.local.log, key), ['allowed'], path);
  }
});

test('a trusted preview that goes away without a click still logs handled', async () => {
  const { loaded, key, dismiss } = await previewWaiting(PATHS.waiting);
  dismiss();
  loaded.ctx.scan();
  await settle();
  assert.deepEqual(rowsOf(loaded.store.local.log, key), ['handled']);
});

// Two muse tabs show the same approval, tab A first; both write the one shared log
async function twoTabs(titleA, titleB) {
  const tabs = [];
  for (const title of [titleA, titleB]) {
    withHooks();
    actionCardEl(`${title}? This task is from Chat A.`, { policy: PUBLISH });
    const loaded = loadContent();
    if (tabs.length) loaded.store.local = tabs[0].store.local;
    loaded.ctx.scan();
    await settle();
    await new Promise(resolve => setTimeout(resolve, 5));
    tabs.push(loaded);
  }
  const waiting = AAM.mergePending(Object.fromEntries(tabs.map((t, i) => [i, Array.from(t.reports.filter(r => r.type === 'pending').at(-1).items)])));
  return { log: tabs[0].store.local.log, waiting };
}

test('two tabs with one key keep one waiting row, the earliest card the Waiting list shows; a different read offers nothing', async () => {
  const { log, waiting } = await twoTabs('Publish draft', 'Share document');
  assert.deepEqual(Array.from(waiting, i => i.action), ['Publish draft']);
  assert.deepEqual(Array.from(log, e => [e.result, e.action, e.inputChanged]), [['pending', 'Publish draft', true]]);
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).size, 0);
});

test('two tabs that read one card alike offer Trust with the permission-type rule of the card the Waiting list shows', async () => {
  const { log, waiting } = await twoTabs('Publish draft', 'Publish draft');
  assert.deepEqual(Array.from(log, e => [e.result, e.inputChanged]), [['pending', undefined]]);
  assert.equal(offeredRow(log, log[0]), true);
  for (const [pick, chats] of [['any', []], ['only', [waiting[0].chat]]]) {
    const activity = AAT.trustPlan(AAM.SETTINGS_DEFAULTS, log[0], pick).patch;
    assert.deepEqual(plain(activity).actions.map(({ id, ...r }) => r), [{ title: '', policy: waiting[0].policy, chats, on: true }], pick);
  }
});

test('a skipped or handled row of a card still on the page is marked when the card is redrawn with another title', async () => {
  for (const result of ['skipped', 'handled']) {
    withHooks();
    const { p } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
    const loaded = loadContent();
    loaded.ctx.scan();
    await settle();
    const { key } = lastPending(loaded);
    // Skip in the popup, or another tab saw the card go
    loaded.store.local.log = loaded.store.local.log.map(e => ({ ...e, result }));
    if (result === 'skipped') loaded.store.local.dismissed = [key];
    assert.equal(offeredRow(loaded.store.local.log, loaded.store.local.log[0]), true, result);
    p.text = 'Share document? This task is from Chat A.';
    loaded.ctx.scan();
    await settle();
    const log = loaded.store.local.log;
    assert.deepEqual(Array.from(log, e => [e.result, e.inputChanged]), [[result, true]], result);
    assert.equal(offeredRow(log, log[0]), false, result);
  }
});

test('a trusted preview held while the extension is off logs handled when it is gone on re-enable, one allowed row when clicked', async () => {
  for (const ending of ['gone', 'clicked']) {
    const { loaded, key, dismiss, expand } = await previewWaiting(PATHS.waiting);
    const settings = vm.runInContext('settings', loaded.ctx);
    settings.enabled = false;
    loaded.ctx.scan();
    await settle();
    assert.deepEqual(rowsOf(loaded.store.local.log, key), ['pending'], ending);
    if (ending === 'gone') dismiss();
    settings.enabled = true;
    loaded.ctx.scan();
    await settle();
    if (ending === 'gone') {
      assert.deepEqual(rowsOf(loaded.store.local.log, key), ['handled'], ending);
      continue;
    }
    assert.deepEqual(rowsOf(loaded.store.local.log, key), ['pending'], ending);
    const buttons = expand();
    loaded.ctx.scan();
    await settle();
    assert.equal(buttons[0].clicks, 1, ending);
    assert.deepEqual(rowsOf(loaded.store.local.log, key), ['allowed'], ending);
  }
});

test('an approval read under one key in waiting and clicked under another logs one row, which offers nothing', async () => {
  withHooks();
  const panel = panelWithPreview({ previewPolicy: false });
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const ofApproval = () => loaded.store.local.log.filter(e => e.approvalId === 'appr-test-97');
  assert.deepEqual(Array.from(ofApproval(), e => [e.key, e.result]), [['Post to Example|Chat A', 'pending']]);
  const settings = vm.runInContext('settings', loaded.ctx);
  settings.actions = [{ id: 'p1', title: 'Create a post', policy: 'connector.example.post.create', chats: [], on: true }];
  const buttons = panel.expand();
  loaded.ctx.scan();
  await settle();
  assert.equal(buttons[0].clicks, 1);
  const rows = ofApproval();
  assert.deepEqual(Array.from(rows, e => [e.key, e.result, e.inputChanged]), [['connector.example.post.create|Chat A', 'allowed', true]]);
  assert.equal(offeredRow(loaded.store.local.log, rows[0]), false);
});

// Item 330: action rows save the permission type only. Whatever row of a card offers Trust, the rule covers that row's own
// permission type, and purchase or changed rows get no button

const SHARE = 'connector.example.share';
const ruleOf = plan => plain(plan.change.after);
const permissionOnly = (plan, policy, chats) => assert.deepEqual((({ id, ...r }) => r)(ruleOf(plan)), { title: '', policy, chats, on: true });
const offeredIn = log => Array.from(log.filter(e => AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(e)));

test('a card that reappears under its key with another title: only the newest row offers, with its permission type', async () => {
  withHooks();
  const first = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  doc.body.children.splice(doc.body.children.indexOf(first.card), 1);
  loaded.ctx.scan();
  await settle();
  actionCardEl('Share document? This task is from Chat A.', { id: 'appr-test-98', policy: PUBLISH });
  loaded.ctx.scan();
  await settle();
  const log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.result, e.waitingInput.action]), [['pending', 'Share document'], ['handled', 'Publish draft']]);
  assert.deepEqual(offeredIn(log), [log[0]]);
  for (const [pick, chats] of [['any', []], ['only', ['Chat A']]]) {
    const plan = AAT.trustPlan(AAM.SETTINGS_DEFAULTS, log[0], pick);
    permissionOnly(plan, PUBLISH, chats);
    const after = { ...AAM.SETTINGS_DEFAULTS, ...plan.patch };
    // Either title with this permission type is covered; the title alone covers nothing
    assert.equal(AAM.isTrusted(after, { host: '', chat: 'Chat A', action: 'Publish draft', policy: PUBLISH, site: '' }), true);
    assert.equal(AAM.isTrusted(after, { host: '', chat: 'Chat A', action: 'Share document', policy: SHARE, site: '' }), false);
  }
});

test('a pending row reused by a later purchase card of its key (another approval id) is marked a changed purchase and offers nothing', async () => {
  // Tab A lists the card, then closes while it waits: its row stays pending
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const tabA = loadContent();
  tabA.ctx.scan();
  await settle();
  // Tab B shows a purchase card with the same key and another approval id; it reuses the row
  withHooks();
  const bought = actionCardEl('Publish draft? This task is from Chat A.', { id: 'appr-test-99', policy: PUBLISH });
  bought.card.setAttribute('data-maa-purchase', '1');
  const tabB = loadContent();
  tabB.store.local = tabA.store.local;
  tabB.ctx.scan();
  await settle();
  const log = tabB.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.result, e.approvalId, e.purchase, e.inputChanged, plain(e.conflictsWith)]), [['pending', 'appr-test-95', true, true, ['appr-test-99']]]);
  assert.deepEqual(offeredIn(log), []);
  // A permission-type rule saved some other way still never clicks the purchase
  Object.assign(vm.runInContext('settings', tabB.ctx), { actions: [{ id: 'p1', title: '', policy: PUBLISH, chats: [], on: true }] });
  tabB.ctx.scan();
  await settle();
  assert.equal(bought.buttons[0].clicks, 0);
  // A purchase card's own row offers nothing
  withHooks();
  const alone = actionCardEl('Publish draft? This task is from Chat A.', { id: 'appr-test-99', policy: PUBLISH });
  alone.card.setAttribute('data-maa-purchase', '1');
  const tabC = loadContent();
  tabC.ctx.scan();
  await settle();
  assert.deepEqual(Array.from(tabC.store.local.log, e => [e.result, e.purchase]), [['pending', true]]);
  assert.deepEqual(offeredIn(tabC.store.local.log), []);
});

test('a card whose policy changes while it waits: both rows of its approval id are marked and offer nothing, before or after the click', async () => {
  withHooks();
  const { card, buttons } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  card.setAttribute('data-maa-policy', SHARE);
  loaded.ctx.scan();
  await settle();
  let log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.key, e.result, e.waitingInput.policy]), [[`${SHARE}|Chat A`, 'pending', SHARE], [`${PUBLISH}|Chat A`, 'handled', PUBLISH]]);
  assert.deepEqual(Array.from(log, e => [e.approvalId, e.inputChanged]), [['appr-test-95', true], ['appr-test-95', true]]);
  assert.deepEqual(offeredIn(log), []);
  loaded.press(lastPending(loaded));
  loaded.ctx.scan();
  await settle();
  assert.equal(buttons[0].clicks, 1);
  log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.key, e.result, e.inputChanged]), [[`${SHARE}|Chat A`, 'allowed', true]]);
  assert.deepEqual(offeredIn(log), []);
});

test('linking a policy to an old title-only rule never touches a rule without a title', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  actionCardEl('? This task is from Chat A.', { id: 'appr-test-98', policy: SHARE });
  const actions = [
    { id: 'p1', title: '', policy: 'connector.example.other', chats: [], on: true },
    { id: 'b1', title: '', chats: [], on: true },
    { id: 'a1', title: 'Publish draft', chats: [], on: true },
  ];
  const loaded = loadContent({ actions });
  loaded.ctx.scan();
  await settle();
  assert.deepEqual(plain(loaded.store.sync.actions), [actions[0], actions[1], { ...actions[2], policy: PUBLISH }]);
});

// Codex round 1 (item 330): evidence conflicts are kept per approval id, for good

test('a pending row reused by a card of its key with another approval id is marked, even when that card is no purchase', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const tabA = loadContent();
  tabA.ctx.scan();
  await settle();
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { id: 'appr-test-99', policy: PUBLISH });
  const tabB = loadContent();
  tabB.store.local = tabA.store.local;
  tabB.ctx.scan();
  await settle();
  const log = tabB.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.approvalId, e.purchase, e.inputChanged, plain(e.conflictsWith)]), [['appr-test-95', false, true, ['appr-test-99']]]);
  assert.deepEqual(offeredIn(log), []);
});

test('the other approval\'s own row, written once the reused row is gone, inherits the conflict', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const tabA = loadContent();
  tabA.ctx.scan();
  await settle();
  withHooks();
  const other = actionCardEl('Publish draft? This task is from Chat A.', { id: 'appr-test-99', policy: PUBLISH });
  const tabB = loadContent();
  tabB.store.local = tabA.store.local;
  tabB.ctx.scan();
  await settle();
  // The card leaves tab B (the reused row turns handled), then comes back: tab B writes the approval's own row
  doc.body.children.splice(doc.body.children.indexOf(other.card), 1);
  tabB.ctx.scan();
  await settle();
  doc.body.append(other.card);
  tabB.ctx.scan();
  await settle();
  const log = tabB.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.approvalId, e.result, e.inputChanged]), [['appr-test-99', 'pending', true], ['appr-test-95', 'handled', true]]);
  assert.deepEqual(offeredIn(log), []);
});

test('two tabs that read one approval differently: the mark survives tab B hiding the card and showing it again', async () => {
  const tabs = [];
  for (const title of ['Publish draft', 'Share document']) {
    withHooks();
    const el = actionCardEl(`${title}? This task is from Chat A.`, { policy: PUBLISH });
    const loaded = loadContent();
    if (tabs.length) loaded.store.local = tabs[0].loaded.store.local;
    loaded.ctx.scan();
    await settle();
    tabs.push({ loaded, el });
  }
  const [, b] = tabs;
  assert.deepEqual(Array.from(b.loaded.store.local.log, e => [e.result, e.inputChanged]), [['pending', true]]);
  doc.body.children.splice(doc.body.children.indexOf(b.el.card), 1);
  b.loaded.ctx.scan();
  await settle();
  doc.body.append(b.el.card);
  b.loaded.ctx.scan();
  await settle();
  const log = b.loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.result, e.waitingInput.action, e.inputChanged]), [['pending', 'Share document', true], ['handled', 'Publish draft', true]]);
  assert.deepEqual(offeredIn(log), []);
});

test('a click refused on a purchase re-read makes every row of that approval id a purchase, under any key', async () => {
  makeDocument();
  let marks = 0;
  let refuse = false;
  fakeBridge(el => { if (refuse && ++marks === 2) el.setAttribute('data-maa-purchase', '1'); });
  const buttons = postCard();
  const loaded = loadContent();
  loaded.ctx.scan();
  await settle();
  const [row] = loaded.store.local.log;
  // The same approval logged earlier under another key (a preview read without its policy, say)
  const elsewhere = { ...row, key: 'Post to Example|Chat A', policy: '', waitingInput: { ...row.waitingInput, key: 'Post to Example|Chat A', policy: '' }, result: 'handled', ts: row.ts - 1 };
  loaded.store.local.log = [row, elsewhere];
  const [item] = Array.from(loaded.reports.filter(r => r.type === 'pending').at(-1).items);
  const settings = vm.runInContext('settings', loaded.ctx);
  Object.assign(settings, AAM.ruleChange(settings, item, 'action'));
  refuse = true;
  loaded.ctx.scan();
  await settle();
  assert.equal(buttons[0].clicks, 0);
  assert.deepEqual(Array.from(loaded.store.local.log, e => [e.key, e.result, e.purchase, e.inputChanged]), [
    [row.key, 'handled', true, true],
    ['Post to Example|Chat A', 'handled', true, true],
  ]);
});

test('markConflicts: rows of one approval id that disagree are all marked; agreeing rows are left as they are', () => {
  const input = { key: 'p|A', host: '', chat: 'A', action: 'Post', policy: 'p', site: '' };
  const base = { approvalId: 'x', key: 'p|A', host: '', action: 'Post', policy: 'p', site: '', purchase: false, waitingInput: input };
  const same = [{ ...base, result: 'pending' }, { ...base, result: 'handled' }, { ...base, approvalId: 'y', key: 'q|A', policy: 'q' }];
  assert.equal(AAM.markConflicts(same), same);
  const cases = {
    key: { key: 'q|A' }, policy: { policy: 'q' }, site: { site: 'b.example' }, action: { action: 'Share' }, host: { host: 'a.example' },
    purchase: { purchase: true }, input: { waitingInput: { ...input, action: 'Share' } }, marked: { inputChanged: true },
  };
  for (const [what, diff] of Object.entries(cases)) {
    const out = AAM.markConflicts([{ ...base }, { ...base, ...diff }, { ...base, approvalId: 'y' }]);
    assert.deepEqual(out.map(e => !!e.inputChanged), [true, true, false], what);
    assert.deepEqual(out.map(e => e.purchase), what === 'purchase' ? [true, true, false] : [false, false, false], what);
  }
  // Rows without an approval id are never grouped
  const loose = [{ ...base, approvalId: '' }, { ...base, approvalId: '', key: 'q|A' }];
  assert.equal(AAM.markConflicts(loose), loose);
  // A row naming another approval in conflictsWith marks that approval's rows
  const named = AAM.markConflicts([{ ...base, inputChanged: true, conflictsWith: ['y'] }, { ...base, approvalId: 'y' }, { ...base, approvalId: 'z' }]);
  assert.deepEqual(named.map(e => !!e.inputChanged), [true, true, false]);
});

// Item 330 round C-3: every read that sees a purchase marks the card's permission type in local storage, and Trust
// is never offered for those types, whatever the log rows of the approval lost along the way (Codex round 2 on 116824b)

const boughtTypes = loaded => Array.from(AAM.purchasePoliciesIn(loaded.store.local));
// The rows the popup and Settings would offer Trust on, with the current purchase types
const offeredNow = (loaded, settings = AAM.SETTINGS_DEFAULTS) => {
  const { log } = loaded.store.local;
  return Array.from(log.filter(e => AAT.offers(settings, log, AAM.purchasePoliciesIn(loaded.store.local)).has(e)));
};
const scanned = async loaded => { loaded.ctx.scan(); await settle(); };
const removeCard = el => doc.body.children.splice(doc.body.children.indexOf(el), 1);

test('round 2 #1: a card replaced in place by a purchase that keeps the old approval id offers nothing afterwards', async () => {
  withHooks();
  const x = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  await scanned(loaded);
  assert.equal(offeredNow(loaded).length, 1);
  x.card.setAttribute('data-maa-approval-id', 'appr-next');
  x.card.setAttribute('data-maa-purchase', '1');
  await scanned(loaded);
  removeCard(x.card);
  await scanned(loaded);
  x.card.removeAttribute('data-maa-purchase');
  doc.body.append(x.card);
  await scanned(loaded);
  const log = loaded.store.local.log;
  // Without the list the newest row (appr-next, read without the purchase this time) would offer
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(log[0]), true);
  assert.deepEqual(boughtTypes(loaded), [PUBLISH]);
  assert.deepEqual(offeredNow(loaded), []);
});

test('round 2 #2: a purchase row reused by another approval\'s allowed row offers nothing when the purchase card returns', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH }).card.setAttribute('data-maa-purchase', '1');
  const a = loadContent();
  await scanned(a);
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH, id: 'id-b' });
  const b = loadContent();
  b.store.local = a.store.local;
  await scanned(b);
  b.press(lastPending(b));
  await scanned(b);
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const c = loadContent();
  c.store.local = b.store.local;
  await scanned(c);
  const log = c.store.local.log;
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(log[0]), true);
  assert.deepEqual(boughtTypes(c), [PUBLISH]);
  assert.deepEqual(offeredNow(c), []);
});

test('round 2 #3: a purchase seen only by the pre-click re-read, under the card\'s new policy, also covers the old policy\'s row', async () => {
  const hooks = withHooks();
  const y = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  await scanned(loaded);
  const settings = vm.runInContext('settings', loaded.ctx);
  settings.actions = [{ id: 's', on: true, chats: [], title: 'Other', policy: SHARE }];
  y.card.setAttribute('data-maa-policy', SHARE);
  let marks = 0;
  hooks.onMark = el => { if (++marks === 2) el.setAttribute('data-maa-purchase', '1'); };
  await scanned(loaded);
  assert.equal(y.buttons[0].clicks, 0);
  removeCard(y.card);
  await scanned(loaded);
  const log = loaded.store.local.log;
  assert.deepEqual(Array.from(log, e => [e.policy, e.approvalId, e.purchase]), [[PUBLISH, 'appr-test-95', false]]);
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(log[0]), true);
  // The read's own type, and the type its approval id's rows were logged under
  assert.deepEqual(boughtTypes(loaded), [SHARE, PUBLISH]);
  assert.deepEqual(offeredNow(loaded), []);
});

test('round 2 #4: a collapsed preview that turns into a purchase of another policy, with openBackground off, leaves no offer on its old row', async () => {
  withHooks();
  const panel = panelWithPreview({ previewPolicy: true });
  const loaded = loadContent({ openBackground: false, actions: [{ id: 'rule-q', policy: SHARE, title: 'Other', on: true, chats: [] }] });
  await scanned(loaded);
  panel.preview.setAttribute('data-maa-policy', SHARE);
  panel.preview.setAttribute('data-maa-purchase', '1');
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded), [SHARE, 'connector.example.post.create']);
  // Only the unrelated panel card (no purchase) still offers
  assert.deepEqual(offeredNow(loaded).map(e => e.policy), ['connector.example.other']);
});

test('round 2 #4 without a purchase (known limitation): the old row offers, and saves its own permission type only', async () => {
  withHooks();
  const panel = panelWithPreview({ previewPolicy: true });
  const loaded = loadContent({ openBackground: false, actions: [{ id: 'rule-q', policy: SHARE, title: 'Other', on: true, chats: [] }] });
  await scanned(loaded);
  panel.preview.setAttribute('data-maa-policy', SHARE);
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded), []);
  const row = offeredNow(loaded).find(e => e.policy === 'connector.example.post.create');
  assert.ok(row);
  permissionOnly(AAT.trustPlan(AAM.SETTINGS_DEFAULTS, row, 'any', []), 'connector.example.post.create', []);
});

test('round 2 #5: the purchase type outlives the 200-row log, so the same approval offers nothing after its rows are evicted', async () => {
  withHooks();
  const first = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  first.card.setAttribute('data-maa-purchase', '1');
  const one = loadContent();
  await scanned(one);
  removeCard(first.card);
  await scanned(one);
  withHooks();
  for (let i = 0; i < AAM.LOG_LIMIT + 10; i++) actionCardEl('Post? This task is from Chat A.', { policy: `connector.other.${i}`, id: `other-${i}` });
  const bulk = loadContent();
  bulk.store.local = one.store.local;
  await scanned(bulk);
  assert.equal(bulk.store.local.log.length, AAM.LOG_LIMIT);
  assert.equal(bulk.store.local.log.some(e => e.approvalId === 'appr-test-95'), false);
  withHooks();
  actionCardEl('Share document? This task is from Chat A.', { policy: PUBLISH });
  const revived = loadContent();
  revived.store.local = bulk.store.local;
  await scanned(revived);
  const log = revived.store.local.log;
  assert.equal(log[0].approvalId, 'appr-test-95');
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(log[0]), true);
  assert.deepEqual(boughtTypes(revived), [PUBLISH]);
  assert.equal(offeredNow(revived).includes(log[0]), false);
  // The unrelated types never seen on a purchase still offer
  assert.equal(offeredNow(revived).length, AAM.LOG_LIMIT - 1);
});

test('every read path writes the purchase type: chat and panel scans, a refresh, the pre-click re-read, a preview, and the wording', async () => {
  const cases = {
    chatScan: async () => {
      withHooks();
      actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH }).card.setAttribute('data-maa-purchase', '1');
      const loaded = loadContent();
      await scanned(loaded);
      return loaded;
    },
    panelScan: async () => {
      withHooks();
      const { card } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
      card.setAttribute('data-hatch-approval-surface', 'panel');
      card.setAttribute('data-maa-purchase', '1');
      const loaded = loadContent();
      await scanned(loaded);
      return loaded;
    },
    // Waiting first as no purchase, a later read of the same card sees one
    refresh: async () => {
      withHooks();
      const { card } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
      const loaded = loadContent();
      await scanned(loaded);
      assert.deepEqual(boughtTypes(loaded), []);
      card.setAttribute('data-maa-purchase', '1');
      await scanned(loaded);
      return loaded;
    },
    // Trusted and about to be clicked; the fresh mark right before the click reads a purchase and refuses it
    refusedClick: async () => {
      const hooks = withHooks();
      const { buttons } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
      let marks = 0;
      hooks.onMark = el => { if (++marks === 2) el.setAttribute('data-maa-purchase', '1'); };
      const loaded = loadContent({ actions: [{ id: 'r', on: true, chats: [], title: 'Publish draft', policy: PUBLISH }] });
      await scanned(loaded);
      assert.equal(buttons[0].clicks, 0);
      return loaded;
    },
    preview: async () => {
      withHooks();
      panelWithPreview().preview.setAttribute('data-maa-purchase', '1');
      const loaded = loadContent();
      await scanned(loaded);
      return loaded;
    },
    wording: async () => {
      withHooks();
      actionCardEl('Buy the premium plan? This task is from Chat A.', { policy: PUBLISH });
      const loaded = loadContent();
      await scanned(loaded);
      return loaded;
    },
  };
  const expected = { preview: ['connector.example.post.create'] };
  for (const [name, run] of Object.entries(cases)) {
    const loaded = await run();
    assert.deepEqual(boughtTypes(loaded), expected[name] || [PUBLISH], name);
    // Read again on later scans: still one entry
    await scanned(loaded);
    await scanned(loaded);
    assert.deepEqual(boughtTypes(loaded), expected[name] || [PUBLISH], name);
  }
});

// Codex round 2 on 5a391f7: two tabs read the stored types before either writes, then one writes P and the other Q.
// Each type is its own key, so both are kept at once, with no later read of either card
test('two tabs writing purchase types at once keep both, with no further reads', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH }).card.setAttribute('data-maa-purchase', '1');
  const a = loadContent();
  withHooks();
  actionCardEl('Share document? This task is from Chat B.', { policy: SHARE, id: 'appr-q' }).card.setAttribute('data-maa-purchase', '1');
  const b = loadContent();
  b.store.local = a.store.local;
  // Hold every whole-storage read (notePurchase's) until both tabs have issued theirs
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  let held = 0;
  for (const tab of [a, b]) {
    const { get } = tab.ctx.chrome.storage.local;
    tab.ctx.chrome.storage.local.get = (defaults, cb) => (defaults === null ? (held++, gate.then(() => get(defaults, cb))) : get(defaults, cb));
  }
  a.ctx.scan();
  b.ctx.scan();
  await settle();
  assert.ok(held >= 2);
  assert.deepEqual(boughtTypes(a), []);
  open();
  await settle();
  assert.deepEqual(boughtTypes(a).sort(), [PUBLISH, SHARE].sort());
  assert.equal('purchasePolicies' in a.store.local, false);
});

// Codex round 3 on 4271621: one rejected write of type P, the card leaves, storage recovers. The tab keeps P queued and
// the next scan stores it, so a later non-purchase row of type P is never offered Trust
test('a rejected purchase write is retried on later scans until stored, after its card is gone', async () => {
  withHooks();
  const { card } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  card.setAttribute('data-maa-purchase', '1');
  const loaded = loadContent();
  const { set } = loaded.ctx.chrome.storage.local;
  let failing = 1;
  loaded.ctx.chrome.storage.local.set = values => (
    Object.keys(values).some(k => k.startsWith('purchasePolicy:')) && failing-- > 0 ? Promise.reject(new Error('quota')) : set(values));
  await scanned(loaded);
  assert.equal(failing, 0);
  assert.deepEqual(boughtTypes(loaded), []);
  removeCard(card);
  actionCardEl('Publish draft? This task is from Chat B.', { policy: PUBLISH, id: 'appr-other' });
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded), [PUBLISH]);
  const log = loaded.store.local.log;
  const row = log.find(e => e.approvalId === 'appr-other');
  assert.ok(row);
  assert.equal(AAT.offers(AAM.SETTINGS_DEFAULTS, log).has(row), true);
  assert.deepEqual(offeredNow(loaded), []);
  // Stored: the queue is empty and later scans write nothing more
  const before = Object.keys(loaded.store.local).length;
  await scanned(loaded);
  assert.equal(vm.runInContext('unsavedPurchase.policies.size + unsavedPurchase.approvalIds.size', loaded.ctx), 0);
  assert.equal(Object.keys(loaded.store.local).length, before);
});

test('a rejected read keeps the purchase type and its approval id queued until a later scan stores them', async () => {
  withHooks();
  const { card } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  card.setAttribute('data-maa-purchase', '1');
  const loaded = loadContent();
  loaded.store.local.log = [{ key: 'old', approvalId: 'appr-test-95', policy: SHARE, result: 'waiting' }];
  const { get } = loaded.ctx.chrome.storage.local;
  let failing = true;
  loaded.ctx.chrome.storage.local.get = (defaults, cb) => (defaults === null && failing ? Promise.reject(new Error('read')) : get(defaults, cb));
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded), []);
  removeCard(card);
  failing = false;
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded).sort(), [PUBLISH, SHARE].sort());
});

test('a purchase write sets only the missing type keys and never touches other local keys', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH }).card.setAttribute('data-maa-purchase', '1');
  const loaded = loadContent();
  loaded.store.local[AAM.purchaseKey(SHARE)] = 1;
  const sets = [];
  const { set } = loaded.ctx.chrome.storage.local;
  loaded.ctx.chrome.storage.local.set = values => { sets.push(Object.keys(values)); return set(values); };
  await scanned(loaded);
  const purchaseSets = sets.filter(keys => keys.some(k => k.startsWith('purchasePolicy:')));
  assert.deepEqual(purchaseSets, [[AAM.purchaseKey(PUBLISH)]]);
  // Already stored: later reads write nothing more
  await scanned(loaded);
  assert.equal(sets.filter(keys => keys.some(k => k.startsWith('purchasePolicy:'))).length, 1);
});

test('a purchase read with no permission type adds nothing; a read with no purchase adds nothing; entries are never removed', async () => {
  withHooks();
  actionCardEl('Publish draft? This task is from Chat A.', { id: '' }).card.setAttribute('data-maa-purchase', '1');
  const empty = loadContent();
  await scanned(empty);
  assert.deepEqual(boughtTypes(empty), []);

  withHooks();
  const { card } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent();
  loaded.store.local[AAM.purchaseKey('connector.example.earlier')] = 1;
  await scanned(loaded);
  assert.deepEqual(boughtTypes(loaded), ['connector.example.earlier']);
  card.setAttribute('data-maa-purchase', '1');
  await scanned(loaded);
  removeCard(card);
  await scanned(loaded);
  vm.runInContext('updateLocal({ log: [] }, () => ({ log: [] }))', loaded.ctx);
  await settle();
  assert.deepEqual(boughtTypes(loaded), ['connector.example.earlier', PUBLISH]);
});

test('click decisions never read the purchase types: a trusted card of a listed type is still clicked', async () => {
  withHooks();
  const { buttons } = actionCardEl('Publish draft? This task is from Chat A.', { policy: PUBLISH });
  const loaded = loadContent({ actions: [{ id: 'r', on: true, chats: [], title: 'Publish draft', policy: PUBLISH }] });
  loaded.store.local[AAM.purchaseKey(PUBLISH)] = 1;
  await scanned(loaded);
  assert.equal(buttons[0].clicks, 1);
  // Only notePurchase and storePurchase (and their comments) name the purchase keys
  const outside = CONTENT.replace(/\/\/ Every read of a card passes here[\s\S]*?\nfunction notePurchase[\s\S]*?\nfunction storePurchase[\s\S]*?\n}\n/, '');
  assert.notEqual(outside, CONTENT);
  assert.match(CONTENT, /purchaseKey/);
  assert.doesNotMatch(outside, /purchaseKey|purchasePoliciesIn|purchasePolicy/);
});

// The chat remembered by approval id

const ONLY_A = { sites: [{ id: 's1', host: 'a.example', sub: false, chats: ['Chat A'], on: true }] };
const BARE = 'Access a.example?';
const setText = (card, text) => { card.querySelector('p').text = text; };
const setId = (card, id) => card.setAttribute('data-maa-approval-id', id);

// How a card is picked: from data, by main's text rules without data, or by the text rules a task-wide web card is sent to
const KINDS = {
  data: () => {},
  'no data': card => {
    card.removeAttribute('data-maa-state');
    card.setAttribute('data-hatch-single-approval', 'true');
    for (const b of card.querySelectorAll('button')) b.removeAttribute('data-maa-option-kind');
  },
  'text rules': card => {
    card.setAttribute('data-maa-policy', 'tool.web_fetch');
    card.querySelector('button').setAttribute('data-maa-label-kind', 'allow_all_web_access_for_this_task');
  },
};

// A website card for approval appr-a, shown once with its sentence while nothing is trusted, then with ONLY_A
async function namedCard(prepare = () => {}, text = ACCESS) {
  const hooks = withHooks();
  const { card, buttons } = actionCardEl(text, { id: 'appr-a' });
  prepare(card);
  const loaded = loadContent();
  await scanned(loaded);
  Object.assign(vm.runInContext('settings', loaded.ctx), ONLY_A);
  return { hooks, card, buttons, loaded };
}

test('the same approval shown again without its sentence keeps its chat, however the card is picked', async () => {
  for (const [name, prepare] of Object.entries(KINDS)) {
    const { card, buttons, loaded } = await namedCard(prepare);
    setText(card, BARE);
    await scanned(loaded);
    assert.deepEqual(buttons.map(b => b.clicks), [1, 0], name);
  }
});

test('a node reused for another approval never gets the chat of the old one', async () => {
  const reuse = {
    'stale id, bridge.js silent': ({ hooks }) => { hooks.onMark = () => false; },
    'stale id until the mark': ({ hooks }) => { hooks.onMark = el => setId(el, 'appr-b'); },
    'reused right before the click': ({ hooks }) => { let n = 0; hooks.onMark = el => { if (++n > 1) setId(el, 'appr-b'); }; },
    'reused right before the click, bridge.js silent': ({ hooks }) => { let n = 0; hooks.onMark = () => ++n <= 1; },
  };
  for (const [kind, prepare] of Object.entries(KINDS)) {
    for (const [name, change] of Object.entries(reuse)) {
      const env = await namedCard(prepare);
      setText(env.card, BARE);
      change(env);
      await scanned(env.loaded);
      if (name.startsWith('stale id')) assert.deepEqual(env.loaded.pending(), ['a.example|'], `${kind}, ${name}`);
      await scanned(env.loaded);
      assert.deepEqual(env.buttons.map(b => b.clicks), [0, 0], `${kind}, ${name}`);
      assert.deepEqual(env.loaded.pending(), ['a.example|'], `${kind}, ${name}`);
    }
  }
});

test('a node reused while its menu opens is not clicked, with a silent bridge.js or a fresh id', async () => {
  for (const answer of [() => false, el => setId(el, 'appr-b')]) {
    const hooks = withHooks();
    const { card, primary, item } = panelCard();
    setText(card, 'Access example.com? This task is from Chat A.');
    const loaded = loadContent();
    await scanned(loaded);
    vm.runInContext("settings.sites = [{ id: 's1', host: 'example.com', sub: false, chats: ['Chat A'], on: true }]", loaded.ctx);
    setText(card, 'Access example.com?');
    loaded.ctx.scan();
    hooks.onMark = answer;
    await menuWait();
    assert.deepEqual([primary.clicks, item.clicks], [0, 0]);
  }
});

test('a name read while the id is not confirmed is not remembered for that id', async () => {
  const { hooks, card, buttons, loaded } = await namedCard(() => {}, BARE);
  hooks.onMark = () => false;
  setText(card, ACCESS);
  vm.runInContext('settings.sites = []', loaded.ctx);
  await scanned(loaded);
  hooks.onMark = () => {};
  setText(card, BARE);
  Object.assign(vm.runInContext('settings', loaded.ctx), ONLY_A);
  await scanned(loaded);
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0]);
});

test('a sentence naming another chat replaces the remembered one', async () => {
  const { card, buttons, loaded } = await namedCard();
  setText(card, 'Access a.example? This task is from Chat B.');
  await scanned(loaded);
  assert.deepEqual(loaded.pending(), ['a.example|Chat B']);
  setText(card, BARE);
  await scanned(loaded);
  assert.deepEqual(loaded.pending(), ['a.example|Chat B']);
  assert.deepEqual(buttons.map(b => b.clicks), [0, 0]);
});

test('every copy of an approval has one key, whichever copy names the chat', async () => {
  const POST = 'connector.example.post.create';
  const text = 'Post to Example?', named = `${text} This task is from Chat A.`;
  for (const [cardText, previewText] of [[named, text], [text, named]]) {
    withHooks();
    const { preview } = panelWithPreview();
    preview.text = previewText;
    actionCardEl(cardText, { id: 'appr-test-97', policy: POST });
    const loaded = loadContent();
    await scanned(loaded);
    assert.deepEqual(loaded.pending().sort(), ['connector.example.other|Chat A', `${POST}|Chat A`]);
    assert.deepEqual(rowsOf(loaded.store.local.log, `${POST}|`), []);
  }
});

test('a preview gets no chat from a stale id', async () => {
  const hooks = withHooks();
  const { preview } = panelWithPreview();
  const loaded = loadContent();
  await scanned(loaded);
  Object.assign(vm.runInContext('settings', loaded.ctx), ONLY_A);
  preview.text = BARE;
  hooks.onMark = el => (el === preview ? false : undefined);
  await scanned(loaded);
  assert.equal(preview.clicks, 0);
  assert.ok(loaded.pending().includes('a.example|'));
});

test('copies of one approval that name different chats each keep their own', async () => {
  withHooks();
  panelWithPreview();
  actionCardEl('Post to Example? This task is from Chat B.', { id: 'appr-test-97', policy: 'connector.example.post.create' });
  const loaded = loadContent();
  await scanned(loaded);
  assert.deepEqual(loaded.pending().filter(k => k.includes('post')).sort(), ['connector.example.post.create|Chat A', 'connector.example.post.create|Chat B']);
});

test('the remembered chats stay bounded, and the ones still in use are kept', async () => {
  const { card, loaded } = await namedCard();
  vm.runInContext('settings.sites = []', loaded.ctx);
  setText(card, BARE);
  const size = () => vm.runInContext('chatById.size', loaded.ctx);
  const fill = (name, n) => vm.runInContext(`for (let i = 0; i < ${n}; i++) rememberChat('${name}' + i, 'Chat B')`, loaded.ctx);
  fill('x', 1500);
  await scanned(loaded);
  fill('y', 600);
  assert.ok(size() <= 2000 && size() >= 1000, String(size()));
  await scanned(loaded);
  assert.deepEqual(loaded.pending(), ['a.example|Chat A']);
  fill('z', 5000);
  assert.ok(size() <= 2000, String(size()));
});

// "Just this once" on an approval whose chat becomes known

const NAMELESS = 'a.example|';
const clicksOf = (...cards) => cards.map(c => c.buttons[0].clicks);
const onceScan = async loaded => {
  await scanned(loaded);
  loaded.deliver();
};
const purchase = card => card.setAttribute('data-maa-purchase', '1');

// A website card for appr-a listed without a chat
async function listedCard(prepare = () => {}) {
  const hooks = withHooks();
  const a = actionCardEl(BARE, { id: 'appr-a' });
  prepare(a.card);
  const loaded = loadContent();
  await scanned(loaded);
  assert.deepEqual(loaded.pending(), [NAMELESS]);
  return { hooks, a, loaded };
}

test('a once pressed before or after the name is read clicks that approval once, is used up and reaches no later card', async () => {
  for (const [kind, prepare] of Object.entries(KINDS)) {
    for (const early of [true, false]) {
      for (const asPurchase of [false, true]) {
        const { a, loaded } = await listedCard(prepare);
        // The panel shows a copy that names the chat
        const copy = actionCardEl(ACCESS, { id: 'appr-a' });
        prepare(copy.card);
        const item = lastPending(loaded);
        if (!early) await scanned(loaded);
        loaded.press(item);
        await onceScan(loaded);
        const what = `${kind}, early ${early}, purchase ${asPurchase}`;
        assert.deepEqual(clicksOf(a, copy), [1, 0], what);
        assert.deepEqual(plain(loaded.store.local.allowOnce), [], what);
        removeCard(a.card);
        removeCard(copy.card);
        const later = actionCardEl(BARE, { id: 'appr-b' });
        if (asPurchase) purchase(later.card);
        await onceScan(loaded);
        await onceScan(loaded);
        assert.deepEqual(clicksOf(later), [0], what);
      }
    }
  }
});

test('a once reaches no other card of that site waiting beside its approval', async () => {
  for (const early of [true, false]) {
    withHooks();
    const known = actionCardEl('Access a.example? This task is from Chat B.', { id: 'appr-b' });
    const a = actionCardEl(BARE, { id: 'appr-a' });
    const loaded = loadContent();
    await scanned(loaded);
    const item = Array.from(loaded.reports.at(-1).items).find(i => i.key === NAMELESS);
    setText(a.card, ACCESS);
    // Another approval without a chat turns up first in the page, in the scan that reads the name
    const bare = actionCardEl(BARE, { id: 'appr-c' });
    doc.body.children.unshift(doc.body.children.pop());
    if (!early) await scanned(loaded);
    loaded.press(item);
    await onceScan(loaded);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(a, known, bare), [1, 0, 0], `early ${early}`);
    assert.deepEqual(plain(loaded.store.local.allowOnce), []);
  }
});

test('a once whose card disappears before the scan reaches no later card with its key', async () => {
  for (const asPurchase of [false, true]) {
    const { a, loaded } = await listedCard();
    loaded.press(lastPending(loaded));
    removeCard(a.card);
    const later = actionCardEl(BARE, { id: 'appr-b' });
    if (asPurchase) purchase(later.card);
    await onceScan(loaded);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(later), [0]);
    // The approval comes back: the press was for it
    doc.body.append(a.card);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(a, later), [1, 0]);
  }
});

test('a once for a card in one tab does not click another approval with the same key in a second tab', async () => {
  const tabs = [];
  for (const id of ['appr-a', 'appr-b']) {
    withHooks();
    const card = actionCardEl(BARE, { id });
    const loaded = loadContent();
    if (tabs.length) loaded.store.local = tabs[0].loaded.store.local;
    await scanned(loaded);
    await new Promise(resolve => setTimeout(resolve, 5));
    tabs.push({ card, loaded });
  }
  const [item, ...rest] = AAM.mergePending(Object.fromEntries(tabs.map(({ loaded }, i) => [i, Array.from(loaded.reports.at(-1).items)])));
  assert.deepEqual([item.onceId, rest.length], ['appr-a', 0]);
  tabs[1].loaded.press(item);
  tabs[0].loaded.deliver();
  // The other tab scans first
  for (const { loaded } of [tabs[1], tabs[0]]) await scanned(loaded);
  assert.deepEqual(clicksOf(...tabs.map(t => t.card)), [1, 0]);
  assert.deepEqual(plain(tabs[0].loaded.store.local.allowOnce), []);
});

// Two approvals of one site without a chat share one waiting item
test('one press on an item two approvals share approves exactly one that still waits and can be clicked', async () => {
  const cases = {
    'both wait': [() => {}, [1, 0]],
    'the first has left': [(a, b) => removeCard(a.card), [0, 1]],
    'the first has no button to click': [a => a.buttons[0].setAttribute('disabled', ''), [0, 1]],
    'the first only offers always': [a => { for (const [n, v] of Object.entries(optAttrs('allow_always', 'allow_always'))) a.buttons[0].setAttribute(n, v); }, [0, 1]],
    'the first has no confirmed id': [(a, b, hooks) => { hooks.onMark = el => (el === a.card ? false : undefined); }, [0, 1]],
  };
  for (const [name, [change, clicks]] of Object.entries(cases)) {
    const { hooks, a, loaded } = await listedCard();
    const b = actionCardEl(BARE, { id: 'appr-b' });
    await scanned(loaded);
    change(a, b, hooks);
    await scanned(loaded);
    assert.deepEqual(loaded.pending(), [NAMELESS], name);
    loaded.press(lastPending(loaded));
    await onceScan(loaded);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(a, b), clicks, name);
    assert.deepEqual(plain(loaded.store.local.allowOnce), [], name);
  }
});

test('a card without an approval id is approved by its key, a card with one never is', async () => {
  const { a, loaded } = await listedCard(noId);
  const other = actionCardEl(BARE, { id: 'appr-b' });
  doc.body.children.unshift(doc.body.children.pop());
  const item = lastPending(loaded);
  assert.equal(item.onceId, '');
  loaded.press(item);
  assert.deepEqual(plain(loaded.store.local.allowOnce), [NAMELESS]);
  await onceScan(loaded);
  assert.deepEqual(clicksOf(other, a), [0, 1]);
  assert.deepEqual(plain(loaded.store.local.allowOnce), []);
});

test('a card whose id bridge.js does not confirm waits for a later scan, by id and by key', async () => {
  for (const [kind, prepare] of Object.entries(KINDS)) {
    const { hooks, a, loaded } = await listedCard(prepare);
    loaded.press(lastPending(loaded));
    loaded.press({ key: NAMELESS });
    hooks.onMark = () => false;
    await scanned(loaded);
    assert.deepEqual(clicksOf(a), [0], kind);
    // Answered in the scan, silent right before the click
    let n = 0;
    hooks.onMark = () => ++n <= 1;
    await scanned(loaded);
    assert.deepEqual(clicksOf(a), [0], kind);
    hooks.onMark = () => {};
    await scanned(loaded);
    assert.deepEqual(clicksOf(a), [1], kind);
  }
});

test('a name read between the scan and the click refuses it, and the next scan clicks with the same once', async () => {
  for (const [kind, prepare] of Object.entries(KINDS)) {
    const { hooks, a, loaded } = await listedCard(prepare);
    loaded.press(lastPending(loaded));
    let n = 0;
    hooks.onMark = () => { if (++n > 1) setText(a.card, ACCESS); };
    await onceScan(loaded);
    assert.deepEqual(clicksOf(a), [0], kind);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(a), [1], kind);
    assert.deepEqual(plain(loaded.store.local.allowOnce), []);
  }
});

test('a once does not click its node once that is reused for another approval, named or not', async () => {
  for (const [kind, prepare] of Object.entries(KINDS)) {
    for (const text of [BARE, ACCESS]) {
      const { hooks, a, loaded } = await listedCard(prepare);
      loaded.press(lastPending(loaded));
      let n = 0;
      hooks.onMark = el => { if (++n > 1) { setId(el, 'appr-b'); setText(el, text); } };
      await scanned(loaded);
      await scanned(loaded);
      assert.deepEqual(clicksOf(a), [0], `${kind}, ${text}`);
    }
  }
});

test('a spent once is not used again before storage drops it', async () => {
  const { a, loaded } = await listedCard();
  loaded.press(lastPending(loaded));
  await scanned(loaded);
  assert.deepEqual([...vm.runInContext('usedOnce', loaded.ctx)], ['id:appr-a']);
  vm.runInContext('handledIds.clear()', loaded.ctx);
  const copy = actionCardEl(BARE, { id: 'appr-a' });
  await scanned(loaded);
  assert.deepEqual(clicksOf(a, copy), [1, 0]);
});

test('without option data, a node reused for an approval clicked elsewhere in the same scan is not clicked again', async () => {
  const run = async (onSecond, kind = 'no data') => {
    const hooks = withHooks();
    const cards = ['appr-a', 'appr-b'].map(id => actionCardEl(ACCESS, { id }));
    for (const { card } of cards) KINDS[kind](card);
    const loaded = loadContent({ mode: 'all' });
    hooks.onMark = el => (el === cards[1].card ? onSecond(el) : undefined);
    loaded.ctx.scan();
    await settle();
    return clicksOf(...cards);
  };
  assert.deepEqual(await run(el => setId(el, 'appr-a')), [1, 0]);
  assert.deepEqual(await run(el => setId(el, 'appr-a'), 'text rules'), [1, 0]);
  assert.deepEqual(await run(() => {}), [1, 1]);
  // As on main: bridge.js silent, or no approval id at all
  assert.deepEqual(await run(() => false), [1, 1]);
  assert.deepEqual(await run(el => el.removeAttribute('data-maa-approval-id')), [1, 1]);
});

// Action cards of one permission type and chat share a waiting item whatever their titles
const mailCard = (name, id) => actionCardEl(`Send mail to ${name}? This task is from Chat A.`, { id, policy: PUBLISH });
const namedIn = item => [item.title, item.action, item.onceId];
const mail = (name, id) => [`Send mail to ${name}`, `Send mail to ${name}`, id];

test('the popup names the approval a press on a shared item clicks', async () => {
  const disable = card => card.buttons[0].setAttribute('disabled', '');
  for (const [unclickable, shown, clicks] of [['none', mail('Bob', 'appr-b'), [1, 0]], ['first', mail('Carol', 'appr-c'), [0, 1]]]) {
    withHooks();
    const cards = [mailCard('Bob', 'appr-b'), mailCard('Carol', 'appr-c')];
    if (unclickable === 'first') disable(cards[0]);
    const loaded = loadContent();
    await scanned(loaded);
    assert.deepEqual(namedIn(lastPending(loaded)), shown);
    const [row] = loaded.store.local.log;
    assert.deepEqual([row.title, row.waitingInput.action, row.inputChanged, row.mixed], [shown[0], shown[1], true, true]);
    loaded.press(lastPending(loaded));
    await onceScan(loaded);
    assert.deepEqual(clicksOf(...cards), clicks);
    assert.equal(loaded.store.local.log[0].title, shown[0]);
  }
  // Neither can be clicked: the later card is shown, as before, with its own id
  withHooks();
  [mailCard('Bob', 'appr-b'), mailCard('Carol', 'appr-c')].forEach(disable);
  const loaded = loadContent();
  await scanned(loaded);
  assert.deepEqual(namedIn(lastPending(loaded)), mail('Carol', 'appr-c'));
});

test('a listed item takes the name of the card that replaced it, or of its redrawn card, and the popup gets it again', async () => {
  for (const redrawn of [false, true]) {
    withHooks();
    const bob = mailCard('Bob', 'appr-b');
    const loaded = loadContent();
    await scanned(loaded);
    const key = lastPending(loaded).key;
    assert.deepEqual(namedIn(lastPending(loaded)), mail('Bob', 'appr-b'));
    let now = bob;
    if (redrawn) setText(bob.card, 'Send mail to Carol? This task is from Chat A.');
    else {
      removeCard(bob.card);
      now = mailCard('Carol', 'appr-c');
    }
    await scanned(loaded);
    const item = lastPending(loaded);
    assert.deepEqual(namedIn(item), mail('Carol', redrawn ? 'appr-b' : 'appr-c'));
    assert.deepEqual([item.key, item.inputChanged], [key, true]);
    // The row stays the one written for Bob, and offers no Trust
    let log = loaded.store.local.log;
    assert.deepEqual(Array.from(log, e => [e.title, e.result, e.waitingInput.action, e.inputChanged]), [['Send mail to Bob', 'pending', 'Send mail to Bob', true]]);
    loaded.press(item);
    await onceScan(loaded);
    assert.deepEqual(clicksOf(now), [1]);
    log = loaded.store.local.log;
    assert.deepEqual(Array.from(log, e => [e.title, e.result, e.inputChanged]), [['Send mail to Carol', 'allowed', true]]);
    assert.deepEqual(offeredIn(log), []);
  }
});

const noId = card => {
  KINDS['no data'](card);
  card.removeAttribute('data-maa-approval-id');
};

test('a plain key saved before the id was readable is dropped and approves neither that card nor a later one', async () => {
  const { a, loaded } = await listedCard(noId);
  loaded.press(lastPending(loaded));
  assert.deepEqual(plain(loaded.store.local.allowOnce), [NAMELESS]);
  setId(a.card, 'appr-a');
  await onceScan(loaded);
  assert.deepEqual(clicksOf(a), [0]);
  assert.deepEqual(plain(loaded.store.local.allowOnce), []);
  removeCard(a.card);
  const later = actionCardEl(BARE, { id: 'appr-b' });
  noId(later.card);
  await onceScan(loaded);
  await onceScan(loaded);
  assert.deepEqual(clicksOf(later), [0]);
});

test('a plain key left from 1.6.0 is dropped by a card with an id, and no other entry is', async () => {
  withHooks();
  const a = actionCardEl(BARE, { id: 'appr-a' });
  const loaded = loadContent();
  loaded.store.local.allowOnce = [NAMELESS, 'b.example|', 'id:appr-x'];
  loaded.deliver();
  await scanned(loaded);
  // Gone for this tab at once, before storage tells it
  assert.deepEqual(plain(vm.runInContext('allowOnce', loaded.ctx)), ['b.example|', 'id:appr-x']);
  assert.deepEqual(plain(loaded.store.local.allowOnce), ['b.example|', 'id:appr-x']);
  assert.deepEqual(clicksOf(a), [0]);
});

test('a plain key stays for a card without a readable id waiting beside one with an id', async () => {
  const { hooks, a, loaded } = await listedCard();
  const other = actionCardEl(BARE, { id: 'appr-b' });
  KINDS['no data'](other.card);
  // Its id is there, but bridge.js does not confirm it
  hooks.onMark = el => (el === other.card ? false : undefined);
  loaded.press({ key: NAMELESS });
  await onceScan(loaded);
  assert.deepEqual(clicksOf(a, other), [0, 0]);
  assert.deepEqual(plain(loaded.store.local.allowOnce), [NAMELESS]);
  other.card.removeAttribute('data-maa-approval-id');
  await onceScan(loaded);
  assert.deepEqual(clicksOf(a, other), [0, 1]);
  assert.deepEqual(plain(loaded.store.local.allowOnce), []);
});
