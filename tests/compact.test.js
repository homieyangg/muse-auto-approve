'use strict';

// Rows of muse's combined chat card (the compact layout). bridge.js runs for real on a fabricated React tree with the keys
// and fiber distances recorded on muse.ai, attached to a fake DOM, and content.js decides from the attributes it writes
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AAM = require('../shared.js');
const AAG = require('../guard.js');
const { markItem } = require('../bridge.js');

const CONTENT = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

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
  remove() { this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  matches(sel) { return matches(this, sel); }
  closest(sel) { for (let e = this; e; e = e.parent) if (e.matches(sel)) return e; return null; }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter(e => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false; }
  get root() { let e = this; while (e.parent) e = e.parent; return e; }
  get isConnected() { return !!this.root.doc; }
  get innerText() { return [this.text, ...this.children.map(c => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }
  get childNodes() { return this.children; }
  get disabled() { return this.attrs.has('disabled'); }
  getClientRects() { return [{}]; }
  click() { this.clicks++; }
  dispatchEvent(e) { e.target = this; this.root.doc?.emit(e); return true; }
}

function makeDocument() {
  const html = new El('html');
  const body = html.append(new El('body'));
  const listeners = {};
  html.doc = {
    documentElement: html,
    body,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    emit(e) { for (const fn of listeners[e.type] || []) fn(e); },
    dispatchEvent(e) { this.emit(e); return true; },
    querySelectorAll: sel => html.querySelectorAll(sel),
    querySelector: sel => html.querySelector(sel),
    getElementById: id => html.descendants().find(e => e.getAttribute('id') === id) || null,
  };
  return html.doc;
}

// content.js's delays and the waits below run at a fifth of their length, in the same order
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms / 5));

function loadContent(doc, sync) {
  const reports = [];
  const store = { sync: { ...AAM.SETTINGS_DEFAULTS, ...sync }, local: { ...AAM.LOCAL_DEFAULTS } };
  const area = name => ({
    get(defaults, cb) {
      const out = { ...defaults, ...store[name] };
      if (cb) cb(out);
      return Promise.resolve(out);
    },
    set(values) { Object.assign(store[name], values); return Promise.resolve(); },
  });
  class Ev { constructor(type, init = {}) { Object.assign(this, init); this.type = type; } }
  const clock = { now: Date.now() };
  const ctx = {
    AAM, AAG, document: doc, console: { info() {}, warn() {} },
    Date: class extends Date { static now() { return clock.now; } },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: Ev, KeyboardEvent: Ev, PointerEvent: Ev,
    setTimeout: (fn, ms) => setTimeout(fn, ms / 5), clearTimeout, setInterval: () => 0, clearInterval() {},
    chrome: {
      runtime: { id: 'test', sendMessage(msg) { reports.push(msg); return Promise.resolve(); } },
      storage: { sync: area('sync'), local: area('local'), onChanged: { addListener() {} } },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(CONTENT, ctx);
  return { ctx, store, clock, pending: () => Array.from(reports.filter(r => r.type === 'pending').at(-1)?.items || [], i => i.key) };
}

const opt = (kind, labelKind, labelText, scope) => ({ kind, label: scope ? { kind: labelKind, scope } : { kind: labelKind }, labelText });
const uploadOptions = ([once, always, deny]) => [
  opt('allow_once', 'allow_once', once),
  opt('allow_always', 'allow_always_scoped', always, 'destination'),
  opt('deny', 'deny_for_this_task', deny),
];
const ZH = ['允許一次', '一律允許上傳到此網站', '拒絕'];
const PT = ['Permitir uma vez', 'Sempre permitir uploads para este site', 'Negar'];
const ID_LABELS = ['Izinkan sekali', 'Selalu izinkan unggahan ke situs ini', 'Tolak'];
const BROAD = opt('allow_always', 'allow_always_scoped', '一律允許所有動作', 'connector_all_actions');

function upload(id, options = uploadOptions(ZH), site = `${id}.example`) {
  return {
    approvalId: id, policySubject: AAM.UPLOAD_POLICY, host: 'browser', payloadPreview: `Destination: https://${site}`,
    serverPresentation: { payloadType: 'connector', paymentProvider: null, purchasePreapproval: null, decisionOptions: options },
  };
}

function webAccess(id, options) {
  return { approvalId: id, policySubject: 'tool.web_fetch', host: 'example.org', payloadPreview: '', serverPresentation: { payloadType: 'network', decisionOptions: options } };
}

function link(parent, children) {
  parent.child = children[0] || null;
  children.forEach((c, i) => { c.return = parent; c.sibling = children[i + 1] || null; });
}

// A chain of fibers where el sits at 0 and each entry of at (distance -> { key, props }) that far above it; returns its top
function chain(el, length, at = {}) {
  let fiber = { memoizedProps: {} };
  el.__reactFiber$test = fiber;
  const fibers = [fiber];
  for (let i = 1; i <= length; i++) {
    const parent = { key: at[i]?.key ?? null, memoizedProps: at[i]?.props || {} };
    link(parent, [fiber]);
    fibers.push(fiber = parent);
  }
  return { top: fiber, fibers };
}

// One row: allow button (keyless, approval 4 up, label 2 up), menu trigger (approval 26 up), deny button (key 2 up,
// approval 4 up) and, once the trigger gets pointerdown, a menu outside the card whose items have their key 12 up
function compactRow(doc, approval, spec = {}) {
  const id = approval.approvalId;
  const options = approval.serverPresentation.decisionOptions || [];
  const allow = options.filter(o => !o.kind.startsWith('deny'));
  const deny = options.find(o => o.kind.startsWith('deny')) || { kind: 'deny', labelText: '拒絕' };
  const { primaryText = allow[0]?.labelText ?? '允許一次', denyKey = `${id}-compact-deny-0-${deny.kind}`, items = allow.slice(1), itemKey = (o, i) => `${id}-compact-allow-${i}-${o.kind}`, itemLabel = o => o.labelText, componentOptions = options, itemDisabled = false, itemUnder = null, missing = [], allowDepth = 3, sentence = '' } = spec;
  const primary = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], primaryText);
  const trigger = new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, [], '');
  const denyButton = new El('button', {}, [], deny.labelText);
  const buttons = [primary, ...(items.length ? [trigger] : []), denyButton].filter(b => !missing.includes(b === primary ? 'allow' : b === denyButton ? 'deny' : ''));
  const el = new El('div', { role: 'button', 'aria-expanded': 'true' }, [new El('span', { title: 'heading' }, [], `上傳 ${id}`), ...(sentence ? [new El('p', {}, [], sentence)] : []), new El('div', {}, buttons)]);
  const allowChain = chain(primary, allowDepth, { 2: { props: { label: primaryText, onClick() {} } } });
  const denyChain = chain(denyButton, 3, { 2: { key: denyKey, props: { label: deny.labelText } } });
  const menuChain = chain(trigger, 25);
  const itemEls = items.map(o => new El('div', { role: 'menuitem' }, [], itemLabel(o)));
  const itemChains = itemEls.map((item, i) => chain(item, 12, { 12: { key: itemKey(items[i], i), props: { label: itemLabel(items[i]), disabled: itemDisabled, onSelect() {} } } }));
  if (itemUnder) for (const c of itemChains) c.fibers[6].memoizedProps = { approval: itemUnder };
  link(menuChain.top, [menuChain.top.child, ...itemChains.map(c => c.top)]);
  const decision = { memoizedProps: { approval, decisionOptions: componentOptions, isDisabled: false, trackingMetadata: {}, onDecide() {} } };
  link(decision, [allowChain.top, ...(items.length ? [menuChain.top] : []), denyChain.top]);
  const host = { memoizedProps: {} };
  link(host, [decision]);
  el.__reactFiber$test = host;
  const comp = { memoizedProps: { approval } };
  link(comp, [host]);
  const row = { el, comp, decision, primary, trigger, deny: denyButton, items: itemEls, opened: 0, list: null, primaryFiber: allowChain.fibers[2], denyFiber: denyChain.fibers[2], keyed: [denyChain.fibers[2], ...itemChains.map(c => c.top)], onOpen: () => {} };
  row.setOpen = open => {
    trigger.setAttribute('aria-expanded', String(open));
    if (open) {
      row.opened++;
      trigger.setAttribute('aria-controls', `menu-${id}`);
      row.list = doc.body.append(new El('div', { id: `menu-${id}`, role: 'menu' }, itemEls));
      row.onOpen(row);
    } else {
      row.list?.remove();
      row.list = null;
      trigger.removeAttribute('aria-controls');
    }
  };
  return row;
}

// The combined card with its rows and, below them, the three buttons for all approvals at once. single: a card for one
// approval without them, under a list of that approval. rowsDrawn false: the rows are not in the page yet
function combinedCard(doc, approvals, specs = [], { surface = 'chat', single = false, rowsDrawn = true, allDepth = 3, allTexts = ['全部允許一次', '全部一律允許', '全部拒絕'], text = 'Nova 需要核准才能繼續。' } = {}) {
  const container = {};
  const root = { stateNode: container, memoizedProps: {} };
  container.current = root;
  const rows = approvals.map((a, i) => compactRow(doc, a, specs[i]));
  const all = single ? [] : allTexts.map((t, i) => new El('button', i ? {} : { 'data-hatch-approval-primary-action': 'true' }, [], t));
  const cardHost = { memoizedProps: {} };
  const comp = { memoizedProps: { approvals } };
  link(root, [comp]);
  link(comp, [cardHost]);
  link(cardHost, [...rows.map(r => r.comp), ...all.map(b => chain(b, allDepth).top)]);
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': surface, ...(single && { 'data-hatch-single-approval': 'true' }) }, [new El('p', {}, [], text), ...(rowsDrawn ? rows.map(r => r.el) : []), ...all]);
  card.__reactFiber$test = single ? rows[0].decision : cardHost;
  if (single) rows[0].el.attrs.delete('role');
  doc.body.append(card);
  doc.addEventListener('pointerdown', e => rows.find(r => r.trigger === e.target)?.setOpen(true));
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') rows.filter(r => r.list).forEach(r => r.setOpen(false)); });
  return { card, rows, all };
}

function realBridge(doc, pending, premark = true) {
  const pendingById = id => pending.find(a => a.approvalId === id) || null;
  globalThis.document = doc;
  if (premark) for (const el of doc.querySelectorAll('[data-testid="hatch-inline-approval-card"], [aria-expanded]')) markItem(el, undefined, pendingById);
  doc.addEventListener('maa-mark', e => {
    e.target.removeAttribute('data-maa-marked');
    if (markItem(e.target, undefined, pendingById)) e.target.setAttribute('data-maa-marked', e.target.getAttribute('data-maa-mark-request') || '');
  });
}

const EVERYTHING = { mode: 'all', includeActions: true };
const menuWait = () => sleep(180);

// Builds a card, marks it, scans once and waits long enough for one menu to open and be answered. premark false: bridge.js
// has not marked anything before the scan
async function run(approvals, { specs, sync = EVERYTHING, pending = approvals, card: cardOptions, prepare = () => {}, premark, wait = menuWait } = {}) {
  const doc = makeDocument();
  const card = combinedCard(doc, approvals, specs, cardOptions);
  prepare(card);
  realBridge(doc, pending, premark);
  const env = loadContent(doc, sync);
  env.ctx.scan();
  await wait();
  const [row] = card.rows;
  return { ...card, row, env, clicks: { once: row.primary.clicks, items: row.items.map(i => i.clicks), deny: row.deny.clicks }, state: row.el.getAttribute('data-maa-state') };
}

const PREFER_ONCE = { ...EVERYTHING, preferAlways: false };
const kindOf = el => el.getAttribute('data-maa-option-kind');
const unreadable = env => {
  env.ctx.scan();
  env.clock.now += 4000;
  env.ctx.scan();
  return env.store.local.unreadable;
};
const never = result => assert.deepEqual([...result.all, ...result.rows.map(r => r.deny)].map(b => b.clicks), [0, 0, 0, ...result.rows.map(() => 0)]);

test('two upload rows read clean, are marked from data and are not reported', async () => {
  const { rows, env } = await run([upload('a'), upload('b')], { sync: {} });
  for (const { el, primary, deny } of rows) {
    assert.equal(el.getAttribute('data-maa-state'), 'clean');
    assert.equal(el.getAttribute('data-maa-data-path'), null);
    assert.equal(el.getAttribute('data-maa-read-error'), null);
    assert.deepEqual([kindOf(primary), kindOf(deny)], ['allow_once', 'deny']);
  }
  assert.equal(unreadable(env).count, 0);
  assert.equal(env.pending().length, 2);
});

test('always is picked from the menu by data in any language, one row at a time', async () => {
  for (const labels of [ZH, PT, ID_LABELS]) {
    const result = await run([upload('a', uploadOptions(labels)), upload('b', uploadOptions(labels))]);
    assert.deepEqual(result.clicks, { once: 0, items: [1], deny: 0 }, labels[1]);
    assert.equal(result.env.store.local.log[0].kind, 'always');
    assert.deepEqual([result.rows[1].primary.clicks, result.rows[1].items[0].clicks], [0, 0]);
    never(result);
  }
});

test('with prefer always off the once button is clicked and the menu stays closed', async () => {
  for (const labels of [ZH, PT, ID_LABELS]) {
    const result = await run([upload('a', uploadOptions(labels)), upload('b')], { sync: { ...EVERYTHING, preferAlways: false } });
    assert.deepEqual(result.clicks, { once: 1, items: [0], deny: 0 }, labels[0]);
    assert.equal(result.row.opened, 0);
    never(result);
  }
});

test('a broad menu option is never clicked: the menu is closed and once is clicked', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const only = await run([upload('a', [once, { ...BROAD, labelText: 'Always allow all actions' }, deny]), upload('b')]);
  assert.deepEqual(only.clicks, { once: 1, items: [0], deny: 0 });
  assert.deepEqual([only.row.opened, only.row.list], [1, null]);
  const beside = await run([upload('a', [once, BROAD, always, deny]), upload('b')]);
  assert.deepEqual(beside.clicks, { once: 0, items: [0, 1], deny: 0 });
});

test('a broad allow button is not clicked', async () => {
  for (const first of [BROAD, opt('allow_once', 'allow_all_web_access_for_this_task', '允許')]) {
    for (const preferAlways of [true, false]) {
      const result = await run([upload('a', [first, ...uploadOptions(ZH)]), upload('b')], { sync: { ...EVERYTHING, preferAlways } });
      assert.equal(result.state, 'clean');
      assert.deepEqual(result.clicks, { once: 0, items: [0, 0], deny: 0 });
      assert.equal(result.row.opened, 0);
    }
  }
});

test('a deny key of another approval: once at most, never the menu, and the row is reported', async () => {
  const result = await run([upload('a'), upload('b')], { specs: [{ denyKey: 'b-compact-deny-0-deny' }] });
  assert.equal(result.state, 'anomalous');
  assert.equal(kindOf(result.row.deny), null);
  assert.deepEqual(result.clicks, { once: 1, items: [0], deny: 0 });
  assert.equal(result.row.opened, 0);
  const { count, groups } = unreadable(result.env);
  assert.deepEqual([count, groups[0].reason], [1, 'inconsistent options']);
  const short = await run([upload('a'), upload('b')], { specs: [{ denyKey: 'a-compact-deny-x' }] });
  assert.equal(short.row.el.getAttribute('data-maa-read-error'), 'inconsistent options');
});

test('an unconfirmed menu item is not clicked, nor is any item beside it', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const domain = opt('allow_always', 'allow_always_scoped', '一律允許此網域', 'destination_domain');
  const lists = {
    'one bad item of two': [once, always, domain, deny],
    'same label as a broad option': [once, always, { ...BROAD, labelText: always.labelText }, deny],
    'no label': [once, { ...always, labelText: undefined }, deny],
  };
  const cases = {
    'key of another approval': { itemKey: (o, i) => `b-compact-allow-${i}-${o.kind}` },
    'index off by one': { itemKey: (o, i) => `a-compact-allow-${i + 1}-${o.kind}` },
    'kind does not match': { itemKey: (o, i) => `a-compact-allow-${i}-allow_once` },
    'label is not the option text': { itemLabel: () => '一律允許' },
    'one bad item of two': { itemKey: (o, i) => (i ? `b-compact-allow-${i}-${o.kind}` : `a-compact-allow-${i}-${o.kind}`) },
    'no key': { itemKey: () => null },
    'under another approval, with the key further up': { itemUnder: upload('b') },
    'key cut short': { itemKey: () => 'a-compact-allow-x' },
    'same label as a broad option': {},
    'no label': { itemLabel: () => '' },
  };
  for (const [name, spec] of Object.entries(cases)) {
    const options = lists[name] || [once, always, deny];
    const result = await run([upload('a', options), upload('b')], { specs: [spec] });
    assert.equal(result.state, 'clean', name);
    assert.deepEqual(result.clicks, { once: 1, items: options.slice(2).map(() => 0), deny: 0 }, name);
    assert.deepEqual([result.row.opened, result.row.list], [1, null], name);
  }
});

test('allow button text that is not the first allow option: another option\'s text is never clicked', async () => {
  const other = await run([upload('a'), upload('b')], { specs: [{ primaryText: ZH[1] }] });
  assert.equal(other.state, 'anomalous');
  assert.equal(kindOf(other.row.primary), null);
  assert.deepEqual(other.clicks, { once: 0, items: [0], deny: 0 });
  assert.equal(unreadable(other.env).count, 1);
});

test('an unconfirmed allow button is clicked as once only if no option it could be is off limits', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const bare = options => options.map(({ labelText, ...o }) => o);
  const cases = [
    ['unknown text, safe options', [once, always, deny], { primaryText: '允許' }, 1],
    ['unknown text, broad option', [once, BROAD, deny], { primaryText: '允許' }, 0],
    ['no labelText, safe options', bare([once, always, deny]), { itemLabel: () => ZH[1] }, 1],
    ['no labelText, broad option', bare([once, BROAD, deny]), { itemLabel: () => ZH[1] }, 0],
    ['no text and no labelText, broad option', [...bare([once]), BROAD, deny], { primaryText: '' }, 0],
    ['same text as a broad option', [once, { ...BROAD, labelText: once.labelText }, deny], {}, 0],
  ];
  for (const [name, options, spec, clicks] of cases) {
    const result = await run([upload('a', options), upload('b')], { specs: [spec] });
    assert.equal(result.state, 'anomalous', name);
    assert.deepEqual([result.clicks.once, result.clicks.items, result.row.opened], [clicks, [0], 0], name);
    assert.equal(unreadable(result.env).groups[0].reason, 'inconsistent options', name);
  }
});

test('a pending-list entry or component options that disagree: no menu, and once only where all agree', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const cases = [
    ['pending has a broad always', { pending: [upload('a', [once, BROAD, deny])] }, 1],
    ['pending starts with another option', { pending: [upload('a', [always, once, deny])] }, 0],
    ['pending is empty', { pending: [upload('a', [])] }, 0],
    ['component starts with another option', { specs: [{ componentOptions: [BROAD, once, deny] }] }, 0],
  ];
  for (const [name, setup, clicks] of cases) {
    const result = await run([upload('a'), upload('b')], setup);
    assert.equal(result.row.el.getAttribute('data-maa-read-error'), 'inconsistent options', name);
    assert.deepEqual([result.clicks.once, result.clicks.items, result.row.opened], [clicks, [0], 0], name);
  }
});

test('a row swapped to another approval, or an item to another option, while the menu is open is not clicked', async () => {
  // Same site and type, so only the approval id tells the two apart. With rekey, every key follows the new approval too
  for (const rekey of [false, true]) {
    const swapRow = ({ rows: [row] }) => {
      const next = upload('c', uploadOptions(ZH), 'a.example');
      row.onOpen = () => {
        for (const f of [row.comp, row.decision]) f.memoizedProps = { ...f.memoizedProps, approval: next };
        if (rekey) for (const f of row.keyed) f.key = f.key.replace(/^a-/, 'c-');
      };
    };
    const swapped = await run([upload('a'), upload('b')], { prepare: swapRow });
    assert.equal(swapped.state, rekey ? 'clean' : 'anomalous');
    assert.deepEqual(swapped.clicks, { once: 0, items: [0], deny: 0 });
    assert.equal(swapped.row.opened, 1);
  }

  // The deny button moves to another approval: the row is no longer read clean, though the item still maps
  const turned = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => { row.onOpen = () => { row.denyFiber.key = 'b-compact-deny-0-deny'; }; } });
  assert.deepEqual([turned.state, turned.clicks], ['anomalous', { once: 0, items: [0], deny: 0 }]);

  // The item is confirmed when found, then the data under it changes before the re-check
  const appr = upload('a');
  const changed = await run([appr, upload('b')], {
    prepare: ({ rows: [row] }) => {
      const read = row.items[0].getAttribute.bind(row.items[0]);
      let kinds = 0;
      row.items[0].getAttribute = name => {
        const value = read(name);
        if (name === 'data-maa-option-kind' && value && ++kinds === 2) appr.serverPresentation.decisionOptions[1].label.scope = 'destination_domain';
        return value;
      };
    },
  });
  assert.deepEqual(changed.clicks, { once: 0, items: [0], deny: 0 });
});

test('an allow button that is stale, keyed to another approval or far below its own, or one of two, is not clicked', async () => {
  const foreign = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => { row.primaryFiber.key = 'b-compact-allow-0-allow_once'; } });
  assert.deepEqual([foreign.state, foreign.clicks.once, foreign.row.opened], ['anomalous', 0, 0]);
  const far = await run([upload('a'), upload('b')], { specs: [{ allowDepth: 14 }] });
  assert.deepEqual([far.state, far.clicks.once, far.row.opened], ['anomalous', 0, 0]);
  const none = await run([upload('a')], { specs: [{ missing: ['allow'] }], card: { single: true } });
  assert.deepEqual([none.state, unreadable(none.env).count], ['anomalous', 1]);
  const stale = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => { row.primary.__reactFiber$test = { memoizedProps: {}, return: row.primaryFiber }; } });
  assert.deepEqual([stale.state, stale.clicks.once, stale.row.opened], ['anomalous', 0, 0]);
  const two = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => row.deny.setAttribute('data-hatch-approval-primary-action', 'true') });
  assert.deepEqual([two.state, two.clicks.once, two.clicks.deny], ['anomalous', 0, 0]);
});

test('a deny button keyed with an allow kind is not marked, so never taken for the once button', async () => {
  const result = await run([upload('a'), upload('b')], { specs: [{ denyKey: 'a-compact-deny-0-allow_once', primaryText: ZH[1] }] });
  assert.deepEqual([result.state, kindOf(result.row.deny), result.clicks], ['anomalous', null, { once: 0, items: [0], deny: 0 }]);
});

test('a row mixing cta and compact keys is anomalous', async () => {
  const mix = ({ rows: [row] }) => { row.primaryFiber.key = 'a-cta-0-allow_once'; };
  const result = await run([upload('a'), upload('b')], { prepare: mix });
  assert.equal(result.state, 'anomalous');
  assert.deepEqual([result.clicks.once, result.clicks.items, result.row.opened], [1, [0], 0]);
});

test('the buttons for all approvals are never clicked, even when no row is recognized', async () => {
  const hideRows = ({ rows }) => rows.forEach(r => r.el.removeAttribute('role'));
  for (const sync of [EVERYTHING, { ...EVERYTHING, preferAlways: false }]) {
    never(await run([upload('a'), upload('b')], { sync }));
    const bare = await run([upload('a'), upload('b')], { sync, prepare: hideRows });
    never(bare);
    assert.deepEqual(bare.rows.map(r => r.primary.clicks), [0, 0]);
    assert.equal(bare.env.pending().length, 1);
  }
});

test('a task-wide web-access row is clicked when trusted, as 1.6.0 did, and only then', async () => {
  const grant = opt('allow_once', 'allow_all_web_access_for_this_task', '允許');
  const deny = opt('deny', 'deny', '拒絕');
  const trust = { actions: [{ id: 'r1', title: 'Other', policy: 'tool.web_fetch', chats: [], on: true }] };
  for (const [sync, clicks] of [[EVERYTHING, 1], [trust, 1], [{}, 0]]) {
    const result = await run([webAccess('a', [grant, deny]), upload('b')], { sync });
    assert.equal(result.state, 'clean');
    assert.deepEqual(result.clicks, { once: clicks, items: [], deny: 0 });
  }
  const wider = await run([webAccess('a', [grant, BROAD, deny]), upload('b')]);
  assert.deepEqual(wider.clicks, { once: 0, items: [0], deny: 0 });
});

test('a single chat card in the compact layout is read the same way; the panel is not read', async () => {
  const single = await run([upload('a', uploadOptions(PT))], { card: { single: true } });
  assert.equal(single.card.getAttribute('data-maa-state'), 'clean');
  assert.deepEqual(single.clicks, { once: 0, items: [1], deny: 0 });
  const panel = await run([upload('a', uploadOptions(PT)), upload('b')], { card: { surface: 'panel' } });
  assert.equal(panel.state, null);
  assert.deepEqual([kindOf(panel.row.primary), panel.clicks.once, panel.clicks.items], [null, 1, [0]]);
});

test('a compact row without decision options is still reported and keeps the text rules', async () => {
  const appr = upload('a');
  appr.serverPresentation.decisionOptions = null;
  const result = await run([appr, upload('b')], { specs: [{ componentOptions: null }] });
  assert.equal(result.state, null);
  assert.equal(result.clicks.once, 1);
  assert.equal(unreadable(result.env).groups[0].reason, 'no decision options');
});

test('a combined card with one approval left: its row is clicked exactly once and the menu opens once', async () => {
  // Long enough for the rescans a refused click would schedule
  const wait = () => sleep(900);
  for (const [sync, clicks, opened] of [[EVERYTHING, { once: 0, items: [1], deny: 0 }, 1], [PREFER_ONCE, { once: 1, items: [0], deny: 0 }, 0]]) {
    const result = await run([upload('a')], { sync, wait });
    assert.equal(result.state, 'clean');
    assert.deepEqual(result.clicks, clicks);
    assert.equal(result.row.opened, opened);
    never(result);
  }
});

test('marking a combined card, even when the read fails, leaves the marks of its rows and their open menu alone', async () => {
  const { card, row, all } = await run([upload('a')], { sync: {} });
  row.setOpen(true);
  markItem(row.el, undefined, () => null);
  const marks = () => [row.primary, row.deny, row.items[0]].map(kindOf);
  assert.deepEqual(marks(), ['allow_once', 'deny', 'allow_always']);
  markItem(card, undefined, () => null);
  assert.deepEqual(marks(), ['allow_once', 'deny', 'allow_always']);
  assert.deepEqual(all.map(kindOf), [null, null, null]);
  all[0].matches = sel => { if (sel.includes('haspopup')) throw new Error('boom'); return matches(all[0], sel); };
  const { warn } = console;
  console.warn = () => {};
  try { markItem(card, undefined, () => null); } finally { console.warn = warn; }
  assert.equal(card.getAttribute('data-maa-read-error'), 'option read failed');
  assert.deepEqual(marks(), ['allow_once', 'deny', 'allow_always']);
});

test('a card read as one approval leaves a row of another approval and its open menu alone', () => {
  const doc = makeDocument();
  const approvals = [upload('a'), upload('b')];
  const { card, rows: [, row] } = combinedCard(doc, approvals, [], { single: true });
  globalThis.document = doc;
  row.setOpen(true);
  markItem(row.el, undefined, () => null);
  markItem(card, undefined, () => null);
  assert.equal(card.getAttribute('data-maa-state'), 'clean');
  assert.deepEqual([row.primary, row.deny, row.items[0]].map(kindOf), ['allow_once', 'deny', 'allow_always']);
});

test('a row with a button of its own under the card\'s list is still read as a row', async () => {
  const addToggle = ({ rows: [row], all }) => {
    const toggle = row.el.append(new El('button', {}, [], 'Details'));
    toggle.__reactFiber$test = all[2].__reactFiber$test;
  };
  const result = await run([upload('a')], { prepare: addToggle });
  assert.deepEqual([result.state, result.clicks], ['clean', { once: 0, items: [1], deny: 0 }]);
});

const ALL_EN = ['Allow all once', 'Always allow all', 'Deny all'];
const dropFibers = ({ card }) => { for (const el of [card, ...card.descendants()]) delete el.__reactFiber$test; };

test('a card-level button is never clicked, whatever the number of approvals or how much of the card could be read', async () => {
  const [once, , deny] = uploadOptions(ZH);
  const site = 'Access example.com? This task needs the website.';
  const cases = {
    'one approval, no allow button yet': [[upload('a')], { specs: [{ missing: ['allow'] }] }],
    'one approval, row not drawn': [[upload('a')], { card: { rowsDrawn: false } }],
    'one approval, row not drawn, broad always': [[upload('a', [once, BROAD, deny])], { card: { rowsDrawn: false } }],
    'no React data, no rows': [[upload('a'), upload('b')], { card: { rowsDrawn: false, text: site }, prepare: dropFibers }],
    'no React data, one primary, row without allow button': [[upload('a')], { specs: [{ missing: ['allow'] }], card: { text: site, allTexts: ['Allow all once'] }, prepare: dropFibers }],
    'no React data, no rows, no always button': [[upload('a'), upload('b')], { card: { rowsDrawn: false, text: site, allTexts: ['Allow all once', 'Deny all'] }, prepare: dropFibers }],
    'one approval, no rows, the list far above, Chinese': [[upload('a')], { card: { rowsDrawn: false, allDepth: 26, allTexts: ['全部允許一次', '全部一律允許', '全部拒絕'] } }],
    'one approval, row not recognized and without allow button': [[upload('a')], { specs: [{ missing: ['allow'] }], prepare: ({ rows: [row] }) => row.el.removeAttribute('role') }],
    'one approval, only a row that is not usable': [[upload('a')], { specs: [{ missing: ['allow'] }], card: { allTexts: ['Always allow all'] }, prepare: ({ all }) => { delete all[0].__reactFiber$test; } }],
  };
  for (const [name, [approvals, setup]] of Object.entries(cases)) {
    for (const sync of [EVERYTHING, PREFER_ONCE]) {
      const result = await run(approvals, { ...setup, sync, card: { allTexts: ALL_EN, ...setup.card } });
      assert.deepEqual(result.all.map(b => b.clicks), result.all.map(() => 0), name);
      assert.deepEqual([result.clicks.deny, result.row.opened], [0, 0], name);
      assert.equal(result.env.pending().length, 1, name);
    }
  }
});

test('a card found to be a combined one only right before the click is not clicked', async () => {
  // muse redraws the single card as a combined one after the scan picked its button
  const redraw = ({ card }) => {
    card.setAttribute('data-hatch-single-approval', 'true');
    card.root.doc.addEventListener('maa-mark', () => card.removeAttribute('data-hatch-single-approval'));
  };
  for (const approvals of [[upload('a')], [upload('a'), upload('b')]]) {
    const result = await run(approvals, { premark: false, prepare: redraw, card: { rowsDrawn: false, allTexts: ['Allow all once', 'Deny all'] } });
    assert.deepEqual(result.all.map(b => b.clicks), [0, 0]);
  }
});

test('a single card is never taken for a combined one: read from data under a list, or by text when it cannot be read', async () => {
  const read = await run([upload('a')], { card: { single: true } });
  assert.equal(read.card.getAttribute('data-maa-layout'), 'compact');
  assert.deepEqual(read.clicks, { once: 0, items: [1], deny: 0 });
  const addAlways = card => {
    dropFibers(card);
    card.card.append(new El('div', { role: 'button', 'aria-expanded': 'false' }, [], 'Details'));
    card.rows[0].el.append(new El('button', {}, [], 'Always allow this site'));
  };
  const unread = await run([upload('a')], { card: { single: true, text: 'Access example.com? This task needs the website.' }, prepare: addAlways });
  assert.equal(unread.row.el.children.at(-1).clicks, 1);
  // The panel keeps its text rules, with or without muse's single-card attribute
  const panel = await run([upload('a')], {
    card: { single: true, surface: 'panel' },
    prepare: card => { card.card.removeAttribute('data-hatch-single-approval'); card.rows[0].el.append(new El('button', {}, [], 'Always allow this site')); },
  });
  assert.equal(panel.row.el.children.at(-1).clicks, 1);
});

test('a row whose deny button is not drawn yet is an inconsistent read: a confirmed once at most', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const cases = [
    ['broad always in the menu', [once, BROAD, deny], {}, 1],
    ['safe always in the menu', [once, always, deny], {}, 1],
    ['broad allow button', [BROAD, deny], {}, 0],
    ['allow button text not confirmed', [once, always, deny], { primaryText: '允許' }, 0],
  ];
  for (const [name, options, spec, clicks] of cases) {
    const result = await run([upload('a', options), upload('b')], { specs: [{ ...spec, missing: ['deny'] }] });
    assert.equal(result.state, 'anomalous', name);
    assert.deepEqual([result.clicks.once, result.clicks.items.some(Boolean), result.row.opened], [clicks, false, 0], name);
    assert.equal(unreadable(result.env).groups[0].reason, 'inconsistent options', name);
  }
});

test('with the pending list as the only data a row is not clean: once, never the menu', async () => {
  const appr = upload('a');
  appr.serverPresentation = { ...appr.serverPresentation, decisionOptions: null };
  const result = await run([appr, upload('b')], { specs: [{ componentOptions: null, items: uploadOptions(ZH).slice(1, 2) }], pending: [upload('a')] });
  assert.equal(result.state, 'anomalous');
  assert.deepEqual([result.clicks, result.row.opened], [{ once: 1, items: [0], deny: 0 }, 0]);
});

test('a button that sits under another approval is not marked', async () => {
  for (const [button, fiber, clicks] of [['primary', 'primaryFiber', 0], ['deny', 'denyFiber', 1]]) {
    const move = ({ rows: [row] }) => { row[fiber].return.memoizedProps = { approval: upload('b') }; };
    const result = await run([upload('a'), upload('b')], { prepare: move });
    assert.equal(result.state, 'anomalous', button);
    assert.equal(kindOf(result.row[button]), null, button);
    assert.deepEqual([result.clicks.once, result.row.opened], [clicks, 0], button);
  }
});

test('sources whose first allow option differs under the same text: the allow button is not clicked', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const wide = opt('allow_once', 'allow_all_web_access_for_this_task', once.labelText);
  for (const setup of [{ pending: [upload('a', [wide, always, deny])] }, { specs: [{ componentOptions: [wide, always, deny] }] }]) {
    const result = await run([upload('a'), upload('b')], setup);
    assert.deepEqual([result.state, kindOf(result.row.primary), result.clicks.once], ['anomalous', null, 0]);
  }
});

test('a disabled menu item is skipped for the once button, by its data or on the page', async () => {
  const onPage = ({ rows: [row] }) => row.items[0].setAttribute('aria-disabled', 'true');
  for (const setup of [{ specs: [{ itemDisabled: true }] }, { prepare: onPage }]) {
    const result = await run([upload('a'), upload('b')], setup);
    assert.deepEqual([result.clicks, result.row.opened, result.row.list], [{ once: 1, items: [0], deny: 0 }, 1, null]);
  }
});

// The keys of the usual single card: every button keyed, no menu
const useCtaKeys = ({ rows: [row] }) => {
  row.primaryFiber.key = 'a-cta-0-allow_once';
  row.denyFiber.key = 'a-cta-2-deny';
  row.trigger.remove();
};
// Adds an element to the card whose fiber sits under holder, beside what is already there
function addBeside(card, holder, el) {
  const kids = [];
  for (let c = holder.child; c; c = c.sibling) kids.push(c);
  link(holder, [...kids, chain(el, 1).top]);
  return card.card.append(el);
}

test('a single card is clicked whatever its other buttons sit under and whatever expanders it holds', async () => {
  const single = { single: true, text: 'Access example.com? This task needs the website.' };
  const underList = card => addBeside(card, card.rows[0].comp.return, new El('button', {}, [], 'Details'));
  const expander = card => card.card.append(new El('div', { role: 'button', 'aria-expanded': 'false' }, [new El('button', {}, [], 'Copy')]));
  const noOptions = upload('a');
  noOptions.serverPresentation.decisionOptions = null;
  const cases = {
    'cta, a button under a list': [upload('a'), card => { useCtaKeys(card); underList(card); }, false, 'clean'],
    'compact, a button under a list': [upload('a'), underList, true, 'clean'],
    'read, without the single-card attribute': [upload('a'), ({ card }) => card.removeAttribute('data-hatch-single-approval'), true, 'clean'],
    'not read, an expander with a button': [upload('a'), card => { useCtaKeys(card); expander(card); dropFibers(card); }, false, null],
    'no options, an expander with a button': [noOptions, expander, false, null],
  };
  for (const [name, [approval, prepare, menu, state]] of Object.entries(cases)) {
    for (const sync of [EVERYTHING, PREFER_ONCE]) {
      const result = await run([approval], { sync, prepare, card: single });
      const always = menu && sync === EVERYTHING;
      assert.equal(result.card.getAttribute('data-maa-state'), state, name);
      assert.deepEqual([result.clicks.once, result.clicks.items.some(Boolean), result.clicks.deny], [always ? 0 : 1, always, 0], name);
    }
  }
});

test('the details toggle of a readable single card gets no state or layout, and the card is clicked and not reported', async () => {
  for (const sync of [EVERYTHING, PREFER_ONCE]) {
    let toggle;
    const prepare = card => {
      useCtaKeys(card);
      toggle = addBeside(card, card.rows[0].decision, new El('div', { role: 'button', 'aria-expanded': 'false' }, [], 'Details'));
    };
    const result = await run([upload('a')], { sync, prepare, card: { single: true } });
    assert.equal(toggle.getAttribute('data-maa-approval-id'), 'a');
    assert.deepEqual(['data-maa-state', 'data-maa-layout'].map(name => toggle.getAttribute(name)), [null, null]);
    assert.equal(result.card.getAttribute('data-maa-state'), 'clean');
    assert.deepEqual(result.clicks, { once: 1, items: [0], deny: 0 });
    assert.equal(unreadable(result.env).count, 0);
  }
});

const from = chat => `Nova 想上傳檔案。此任務來自副聊天室「\u2068${chat}\u2069」。`;
const uploadsFrom = chat => ({ actions: [{ id: 'r1', title: '', policy: AAM.UPLOAD_POLICY, chats: [chat], on: true }] });
const trustedChat = name => ({ chats: [{ id: 'c1', name, on: true }] });
const allowed = row => [row.primary, ...row.items].some(b => b.clicks);
const keyOf = (id, chat) => `${AAM.UPLOAD_POLICY}@${id}.example|${chat}`;

// Scans until every row had its turn. The card is not redrawn after a click as on muse.ai, so a row may be clicked again
async function scanAll(env, times = 3) {
  for (let i = 0; i < times; i++) {
    env.clock.now += 2000;
    env.ctx.scan();
    await menuWait();
  }
}

test('each row of a combined card takes the chat of its own sentence, whatever its place', async () => {
  for (const chats of [['AAA', 'BBB'], ['BBB', 'AAA']]) {
    for (const sync of [uploadsFrom('AAA'), trustedChat('AAA')]) {
      const { rows, env } = await run([upload('a'), upload('b')], { specs: chats.map(c => ({ sentence: from(c) })), sync });
      await scanAll(env);
      assert.deepEqual(rows.map(allowed), chats.map(c => c === 'AAA'), chats.join());
      const other = chats.indexOf('BBB');
      assert.deepEqual(env.pending(), [keyOf('ab'[other], 'BBB')]);
    }
  }
});

test('a row without a sentence never takes the one of another row', async () => {
  for (const specs of [[{ sentence: from('AAA') }, {}], [{}, { sentence: from('AAA') }]]) {
    const { rows, env } = await run([upload('a'), upload('b')], { specs, sync: uploadsFrom('AAA') });
    await scanAll(env);
    assert.deepEqual(rows.map(allowed), specs.map(s => !!s.sentence));
    assert.deepEqual(env.pending(), [keyOf(specs[0].sentence ? 'b' : 'a', '')]);
  }
});

// The sentence beside the rows is about none of them for certain, and a row without its own takes no name from it
const single = (env, approval) => combinedCard(env.ctx.document, [approval], [], { single: true, text: '要上傳檔案嗎？Nova 想上傳檔案。' }).rows[0];

test('a known row under a caption naming another chat keeps its chat, and so does its leftover card', async () => {
  const approvals = [upload('b')];
  const doc = makeDocument();
  const named = combinedCard(doc, approvals, [], { single: true, text: from('BBB') });
  const combined = combinedCard(doc, [upload('a'), approvals[0]], [{ sentence: from('CCC') }], { text: from('AAA') });
  realBridge(doc, approvals);
  const env = loadContent(doc, uploadsFrom('AAA'));
  await scanAll(env, 2);
  named.card.remove();
  await scanAll(env, 2);
  combined.card.remove();
  const left = single(env, approvals[0]);
  await scanAll(env);
  assert.deepEqual([...combined.rows, left].map(allowed), [false, false, false]);
  assert.deepEqual(env.pending(), [keyOf('b', 'BBB')]);
});

test('a decided row that stays visible as a plain line lends its chat to no other row', async () => {
  const approvals = [upload('a'), upload('b')];
  const { card, rows, env } = await run(approvals, { specs: [{ sentence: from('AAA') }], sync: uploadsFrom('AAA') });
  assert.deepEqual(rows.map(allowed), [true, false]);
  rows[0].el.attrs.delete('role');
  rows[0].el.attrs.delete('aria-expanded');
  await scanAll(env);
  card.remove();
  const left = single(env, approvals[1]);
  await scanAll(env);
  assert.deepEqual([rows[1], left].map(allowed), [false, false]);
  assert.deepEqual(env.pending(), [keyOf('b', '')]);
});

test('rows without a sentence wait under one caption and when a second one arrives later', async () => {
  const { card, rows, env } = await run([upload('a'), upload('b')], { sync: uploadsFrom('AAA'), card: { text: from('AAA') } });
  card.append(new El('p', {}, [], from('BBB')));
  await scanAll(env);
  assert.deepEqual(rows.map(allowed), [false, false]);
  assert.deepEqual(env.pending(), [keyOf('a', ''), keyOf('b', '')]);
});

// Two rows from the given chats; row a is decided and muse draws approval b again as a single card without the sentence
async function leftover(chats, sync) {
  const approvals = [upload('a'), upload('b')];
  const result = await run(approvals, { specs: chats.map(c => (c ? { sentence: from(c) } : {})), sync });
  result.card.remove();
  approvals.shift();
  const { rows: [row] } = combinedCard(result.env.ctx.document, approvals, [], { single: true, text: '要上傳檔案嗎？Nova 想上傳檔案。' });
  await scanAll(result.env);
  return { ...result, left: row };
}

test('the card left over from a combined one keeps the chat its row named', async () => {
  for (const sync of [uploadsFrom('AAA'), trustedChat('AAA')]) {
    const { rows, left, env } = await leftover(['AAA', 'AAA'], sync);
    assert.deepEqual([...rows, left].map(allowed), [true, false, true]);
    assert.equal(env.store.local.log[0].chat, 'AAA');
    assert.deepEqual(env.pending(), []);
  }
});

test('a leftover card waits when its row named another chat, or none', async () => {
  for (const chat of ['BBB', '']) {
    for (const sync of [uploadsFrom('AAA'), trustedChat('AAA')]) {
      const { rows, left, env } = await leftover(['AAA', chat], sync);
      assert.deepEqual([...rows, left].map(allowed), [true, false, false], chat);
      assert.deepEqual(env.pending(), [keyOf('b', chat)]);
    }
  }
});

test('a combined card whose rows are not drawn gives its last approval no chat', async () => {
  const approvals = [upload('b')];
  const { card, env } = await run(approvals, { sync: uploadsFrom('AAA'), card: { rowsDrawn: false, text: from('AAA') } });
  card.remove();
  const { rows: [left] } = combinedCard(env.ctx.document, approvals, [], { single: true });
  await scanAll(env);
  assert.equal(allowed(left), false);
  assert.deepEqual(env.pending(), [keyOf('b', '')]);
});

test('a row that loses its sentence while its menu opens is still clicked', async () => {
  const onOpen = card => { card.rows[0].onOpen = row => { row.el.querySelector('p').text = ''; }; };
  const { clicks } = await run([upload('a'), upload('b')], { specs: [{ sentence: from('AAA') }], sync: uploadsFrom('AAA'), prepare: onOpen });
  assert.deepEqual(clicks, { once: 0, items: [1], deny: 0 });
});
