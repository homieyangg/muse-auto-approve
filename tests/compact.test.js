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
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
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
  const { primaryText = allow[0]?.labelText ?? '允許一次', denyKey = `${id}-compact-deny-0-${deny.kind}`, items = allow.slice(1), itemKey = (o, i) => `${id}-compact-allow-${i}-${o.kind}`, itemLabel = o => o.labelText, componentOptions = options } = spec;
  const primary = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], primaryText);
  const trigger = new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, [], '');
  const denyButton = new El('button', {}, [], deny.labelText);
  const buttons = [primary, ...(items.length ? [trigger] : []), denyButton];
  const el = new El('div', { role: 'button', 'aria-expanded': 'true' }, [new El('span', { title: 'heading' }, [], `上傳 ${id}`), new El('div', {}, buttons)]);
  const allowChain = chain(primary, 3, { 2: { props: { label: primaryText, onClick() {} } } });
  const denyChain = chain(denyButton, 3, { 2: { key: denyKey, props: { label: deny.labelText } } });
  const menuChain = chain(trigger, 25);
  const itemEls = items.map(o => new El('div', { role: 'menuitem' }, [], itemLabel(o)));
  const itemChains = itemEls.map((item, i) => chain(item, 12, { 12: { key: itemKey(items[i], i), props: { label: itemLabel(items[i]), disabled: false, onSelect() {} } } }));
  link(menuChain.top, [menuChain.top.child, ...itemChains.map(c => c.top)]);
  const decision = { memoizedProps: { approval, decisionOptions: componentOptions, isDisabled: false, trackingMetadata: {}, onDecide() {} } };
  link(decision, [allowChain.top, ...(items.length ? [menuChain.top] : []), denyChain.top]);
  const host = { memoizedProps: {} };
  link(host, [decision]);
  el.__reactFiber$test = host;
  const comp = { memoizedProps: { approval } };
  link(comp, [host]);
  const row = { el, comp, decision, primary, trigger, deny: denyButton, items: itemEls, opened: 0, list: null, primaryFiber: allowChain.fibers[2], keyed: [denyChain.fibers[2], ...itemChains.map(c => c.top)], onOpen: () => {} };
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

// The combined card with its rows and, below them, the three buttons for all approvals at once
function combinedCard(doc, approvals, specs = [], { surface = 'chat', single = false } = {}) {
  const container = {};
  const root = { stateNode: container, memoizedProps: {} };
  container.current = root;
  const rows = approvals.map((a, i) => compactRow(doc, a, specs[i]));
  const all = single ? [] : ['全部允許一次', '全部一律允許', '全部拒絕'].map((text, i) => new El('button', i ? {} : { 'data-hatch-approval-primary-action': 'true' }, [], text));
  const cardHost = { memoizedProps: {} };
  const comp = { memoizedProps: single ? {} : { approvals } };
  link(root, [comp]);
  link(comp, [cardHost]);
  link(cardHost, [...rows.map(r => r.comp), ...all.map(b => chain(b, 3).top)]);
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': surface }, [new El('p', {}, [], 'Nova 需要核准才能繼續。'), ...rows.map(r => r.el), ...all]);
  card.__reactFiber$test = single ? rows[0].decision : cardHost;
  if (single) rows[0].el.attrs.delete('role');
  doc.body.append(card);
  doc.addEventListener('pointerdown', e => rows.find(r => r.trigger === e.target)?.setOpen(true));
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') rows.filter(r => r.list).forEach(r => r.setOpen(false)); });
  return { card, rows, all };
}

function realBridge(doc, pending) {
  const pendingById = id => pending.find(a => a.approvalId === id) || null;
  globalThis.document = doc;
  for (const el of doc.querySelectorAll('[data-testid="hatch-inline-approval-card"], [aria-expanded]')) markItem(el, undefined, pendingById);
  doc.addEventListener('maa-mark', e => {
    e.target.removeAttribute('data-maa-marked');
    if (markItem(e.target, undefined, pendingById)) e.target.setAttribute('data-maa-marked', e.target.getAttribute('data-maa-mark-request') || '');
  });
}

const EVERYTHING = { mode: 'all', includeActions: true };
const menuWait = () => new Promise(resolve => setTimeout(resolve, 180));

// Builds a card, marks it, scans once and waits long enough for one menu to open and be answered
async function run(approvals, { specs, sync = EVERYTHING, pending = approvals, card: cardOptions, prepare = () => {} } = {}) {
  const doc = makeDocument();
  const card = combinedCard(doc, approvals, specs, cardOptions);
  prepare(card);
  realBridge(doc, pending);
  const env = loadContent(doc, sync);
  env.ctx.scan();
  await menuWait();
  const [row] = card.rows;
  return { ...card, row, env, clicks: { once: row.primary.clicks, items: row.items.map(i => i.clicks), deny: row.deny.clicks }, state: row.el.getAttribute('data-maa-state') };
}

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
});

test('an unconfirmed menu item is not clicked, nor is any item beside it', async () => {
  const [once, always, deny] = uploadOptions(ZH);
  const domain = opt('allow_always', 'allow_always_scoped', '一律允許此網域', 'destination_domain');
  const cases = {
    'key of another approval': { itemKey: (o, i) => `b-compact-allow-${i}-${o.kind}` },
    'index off by one': { itemKey: (o, i) => `a-compact-allow-${i + 1}-${o.kind}` },
    'kind does not match': { itemKey: (o, i) => `a-compact-allow-${i}-allow_once` },
    'label is not the option text': { itemLabel: () => '一律允許' },
    'one bad item of two': { itemKey: (o, i) => (i ? `b-compact-allow-${i}-${o.kind}` : `a-compact-allow-${i}-${o.kind}`) },
    'no key': { itemKey: () => null },
  };
  for (const [name, spec] of Object.entries(cases)) {
    const options = name === 'one bad item of two' ? [once, always, domain, deny] : [once, always, deny];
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
    assert.equal(result.state, 'anomalous', name);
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

test('a stale allow button and a row with two primary buttons are anomalous and not clicked', async () => {
  const stale = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => { row.primary.__reactFiber$test = { memoizedProps: {}, return: row.primaryFiber }; } });
  assert.deepEqual([stale.state, stale.clicks.once, stale.row.opened], ['anomalous', 0, 0]);
  const two = await run([upload('a'), upload('b')], { prepare: ({ rows: [row] }) => row.deny.setAttribute('data-hatch-approval-primary-action', 'true') });
  assert.deepEqual([two.state, two.clicks.once, two.clicks.deny], ['anomalous', 0, 0]);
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
