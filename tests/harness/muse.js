'use strict';

// A fake muse page for the panel and gate tests. Each version's own bridge.js runs on fabricated React trees shaped as
// recorded live (step 0b): a keyless panel primary, `<id>-compact-deny-<i>-<kind>` two fibers above deny, the approval four
// fibers above both, and menu items drawn in a portal with `<id>-compact-allow-<n>-<kind>` twelve fibers up. Several pages
// (tabs) may share one storage, and a virtual clock drives Date.now in the content scripts
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../../shared.js');

const ROOT = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const show = (rev, files) => {
  try {
    return files.map(file => execFileSync('git', ['show', `${rev}:${file}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
};

// --- DOM ---

function parseCompound(sel) {
  const parts = [];
  let i = 0;
  const tag = sel.match(/^[a-z]+/i);
  if (tag) { parts.push(el => el.tag === tag[0].toLowerCase()); i = tag[0].length; }
  while (i < sel.length) {
    if (sel[i] === '[') {
      const end = sel.indexOf(']', i);
      const [, name, value] = sel.slice(i + 1, end).match(/^([\w-]+)(?:="([^"]*)")?$/);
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
    this.clicks = 0;
    for (const c of children) this.append(c);
  }
  append(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  root() { let e = this; while (e.parent) e = e.parent; return e; }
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
  get isConnected() { return this.root().isRoot === true; }
  get innerText() { return [this.text, ...this.children.map(c => c.innerText)].filter(Boolean).join(' '); }
  get textContent() { return this.innerText; }
  get childNodes() { return this.children; }
  get disabled() { return this.attrs.has('disabled'); }
  getClientRects() { return [{}]; }
  click() { this.clicks++; this.root().doc?.onClick(this); }
  dispatchEvent(e) { e.target = this; this.root().doc?.fire(e); return true; }
}

// The page the builders below draw into
const state = { doc: null };
const $ = () => state.doc;

function makeDocument() {
  const html = new El('html');
  const body = html.append(new El('body'));
  html.isRoot = true;
  const doc = {
    documentElement: html,
    body,
    listeners: {},
    trace: [],
    fx: null,
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    fire(e) { for (const fn of this.listeners[e.type] || []) fn(e); },
    dispatchEvent(e) { e.target = this; this.fire(e); return true; },
    querySelectorAll: sel => html.querySelectorAll(sel),
    querySelector: sel => html.querySelector(sel),
    getElementById: id => html.descendants().find(e => e.getAttribute('id') === id) || null,
    onClick(el) { this.trace.push({ label: this.fx?.labelOf(el) || '?', decision: this.fx?.decisionOf(el) || '?', vetoed: false }); this.fx?.clicked(el); },
  };
  html.doc = doc;
  state.doc = doc;
  return doc;
}

// Runs fn with the given page as the current one (the bridge reads `document`)
function on(doc, fn) {
  const prev = state.doc;
  state.doc = doc;
  try { return fn(); } finally { state.doc = prev; }
}

// --- Fibers ---

function link(parent, children) {
  parent.child = children[0] || null;
  children.forEach((c, i) => { c.return = parent; c.sibling = children[i + 1] || null; });
}

function addChild(parent, child) {
  child.return = parent;
  child.sibling = null;
  if (!parent.child) { parent.child = child; return; }
  let last = parent.child;
  while (last.sibling) last = last.sibling;
  last.sibling = child;
}

function fiberRoot() {
  const container = {};
  const root = { stateNode: container, memoizedProps: {} };
  container.current = root;
  return root;
}

// Button component (key) -> inner -> host <button>: the key two fibers above the button
function buttonFibers(el, key) {
  const comp = { key, memoizedProps: { variant: 'primary' } };
  const inner = { memoizedProps: {} };
  const leaf = { memoizedProps: { type: 'button' } };
  link(comp, [inner]);
  link(inner, [leaf]);
  el.__reactFiber$test = leaf;
  return comp;
}

// Item component (key, label, disabled, onSelect) twelve fibers above the [role=menuitem] host. ownAt puts an approval
// prop on the wrapper that many fibers above the host
function itemFibers(el, key, label, { own, ownAt = 5 } = {}) {
  const comp = { key, memoizedProps: { label, disabled: false, onSelect() {} } };
  let parent = comp;
  for (let depth = 11; depth >= 1; depth--) {
    const wrapper = { memoizedProps: own && depth === ownAt ? { approval: own } : {} };
    link(parent, [wrapper]);
    parent = wrapper;
  }
  const leaf = { memoizedProps: { role: 'menuitem' } };
  link(parent, [leaf]);
  el.__reactFiber$test = leaf;
  return comp;
}

// --- Approvals ---

const CHAT = '測試聊天室';
const UPLOAD = 'connector.browser.page.upload';
const opt = (kind, labelKind, labelText, scope) => ({ kind, label: scope === undefined ? { kind: labelKind } : { kind: labelKind, scope }, labelText });
const ONCE = opt('allow_once', 'allow_once', '允許');
const SITE_ALWAYS = opt('allow_always', 'allow_always_scoped', '一律允許上傳到此網站', 'destination');
const DOMAIN_ALWAYS = opt('allow_always', 'allow_always_scoped', '一律允許上傳到此網域', 'destination_domain');
const BROAD_ALWAYS = opt('allow_always', 'allow_always_scoped', '一律允許所有動作', 'connector_all_actions');
const DENY = opt('deny', 'deny', '拒絕');

function approval({ id, policy = UPLOAD, host = 'browser', preview = 'Destination: https://tmpfiles.org', options, extra = {} }) {
  return {
    approvalId: id, policySubject: policy, host, payloadPreview: preview, declaredHosts: [],
    decisionOptions: Array.isArray(options) ? options.map(o => o?.kind) : null,
    serverPresentation: { payloadType: 'connector', paymentProvider: null, purchasePreapproval: null, decisionOptions: options, ...extra },
  };
}

// The cards of the matrix. title is what parseCard reads before the question mark; site the upload site
const CARDS = {
  'upload (recorded shape)': {
    question: '要允許Nova上傳檔案到tmpfiles.org嗎？', title: '要允許Nova上傳檔案到tmpfiles.org嗎', policy: UPLOAD, site: 'tmpfiles.org',
    approval: id => approval({ id, options: [ONCE, SITE_ALWAYS, DENY] }),
  },
  'upload, labels 1.6.0 cannot read': {
    question: 'tmpfiles.org에 파일을 업로드할까요? 이 작업은 테스트 채팅에서 왔습니다.', title: 'tmpfiles.org에 파일을 업로드할까요', policy: UPLOAD, site: 'tmpfiles.org', chat: '',
    approval: id => approval({ id, options: [opt('allow_once', 'allow_once', '허용'), opt('allow_always', 'allow_always_scoped', '이 사이트에 항상 업로드 허용', 'destination'), opt('deny', 'deny', '거부')] }),
  },
  'connector action': {
    question: '要在Gmail中傳送電子郵件嗎？', title: '要在Gmail中傳送電子郵件嗎', policy: 'connector.gmail.users.messages.send',
    approval: id => approval({ id, policy: 'connector.gmail.users.messages.send', host: 'gmail', preview: '', options: [opt('allow_once', 'allow_once', '傳送'), opt('allow_always', 'allow_always', '一律允許傳送電子郵件'), opt('deny', 'deny', '不要傳送')] }),
  },
  'website access (unseen shape)': {
    question: '要存取example.com嗎？', title: '要存取example.com嗎', host: 'example.com', policy: 'tool.web_fetch',
    approval: id => approval({ id, policy: 'tool.web_fetch', host: 'example.com', preview: '', options: [ONCE, opt('allow_always', 'allow_always_scoped', '一律允許此網站', 'destination_domain'), DENY] }),
  },
  'task-wide web access (PR #18)': {
    question: '是否允許Nova存取網路以執行此任務？', title: '是否允許Nova存取網路以執行此任務', policy: 'tool.web_fetch',
    approval: id => approval({ id, policy: 'tool.web_fetch', host: 'example.org', preview: '', options: [opt('allow_once', 'allow_all_web_access_for_this_task', '允許'), DENY] }),
  },
  'task-wide web access, panel copy with a menu trigger': {
    question: '是否允許Nova存取網路以執行此任務？', title: '是否允許Nova存取網路以執行此任務', policy: 'tool.web_fetch', trigger: true,
    approval: id => approval({ id, policy: 'tool.web_fetch', host: 'example.org', preview: '', options: [opt('allow_once', 'allow_all_web_access_for_this_task', '允許'), DENY] }),
  },
};

function cardText(card) {
  const chat = card.chat ?? CHAT;
  return [new El('p', {}, [], card.question), ...(chat ? [new El('p', {}, [], `此任務來自${chat}。`)] : [])];
}

const CARD_ATTRS = surface => ({ 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': surface, 'data-hatch-single-approval': 'true' });
const isDeny = o => typeof o?.kind === 'string' && o.kind.startsWith('deny');
const optionsOf = a => (Array.isArray(a.serverPresentation.decisionOptions) ? a.serverPresentation.decisionOptions : []);

// The chat copy: every option a button with its cta key
function chatCopy(fx, card, a) {
  const options = optionsOf(a);
  const buttons = options.map((o, i) => new El('button', i === 0 ? { 'data-hatch-approval-primary-action': 'true' } : { 'data-pel-click': 'chat_inline_approval_decision' }, [], o.labelText));
  const el = new El('div', CARD_ATTRS('chat'), [...cardText(card), new El('div', {}, buttons)]);
  const comp = { memoizedProps: { approval: a } };
  const host = { memoizedProps: {} };
  addChild(fiberRoot(), comp);
  link(comp, [host]);
  link(host, buttons.map((b, i) => buttonFibers(b, `${a.approvalId}-cta-${i}-${options[i].kind}`)));
  el.__reactFiber$test = host;
  $().body.append(el);
  buttons.forEach((b, i) => fx.track(`chat:${options[i].kind}${i}`, b, `${a.approvalId}#${i}`));
  return el;
}

// The panel copy in its own section: a keyless primary (the first option), the menu trigger when there are more allow
// options, and the deny buttons with compact keys. spec may override keys, the menu items, the props and the trigger
function panelCopy(fx, card, a, spec = {}) {
  const options = optionsOf(a);
  const id = a.approvalId;
  const allow = options.filter(o => !isDeny(o));
  const denies = options.filter(isDeny);
  const primary = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], allow[0]?.labelText || '允許');
  const menuId = `menu-${id}-${fx.seq++}`;
  const hasMenu = spec.trigger ?? card.trigger ?? allow.length > 1;
  const trigger = hasMenu && new El('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId, 'data-pel-click': 'chat_inline_approval_allow_options_menu_open' }, [], '更多允許選項');
  const denyEls = denies.map(o => new El('button', {}, [], o.labelText));
  const row = new El('div', {}, [primary, ...(trigger ? [trigger] : []), ...denyEls]);
  const el = spec.wrap ? spec.wrap(row) : new El('div', CARD_ATTRS('panel'), [...cardText(card), row]);
  const comp = spec.parent || { memoizedProps: spec.props || { approval: a } };
  const host = { memoizedProps: {} };
  if (!spec.parent) addChild(fiberRoot(), comp);
  addChild(comp, host);
  const denyKeys = spec.denyKeys || denies.map((o, i) => `${id}-compact-deny-${i}-${o.kind}`);
  const fibers = [buttonFibers(primary, spec.primaryKey ?? null), ...(trigger ? [buttonFibers(trigger, null)] : []), ...denyEls.map((b, i) => buttonFibers(b, denyKeys[i]))];
  link(host, fibers);
  el.__reactFiber$test = host;
  if (!spec.wrap) (spec.section || $().body.append(new El('section'))).append(el);
  // Which decision each panel element stands for, by option index, as this fixture draws it
  const decision = o => `${id}#${options.indexOf(o)}`;
  fx.track('panel:primary', primary, allow[0] ? decision(allow[0]) : '');
  denyEls.forEach((b, i) => fx.track('panel:deny', b, decision(denies[i])));
  if (trigger) {
    const items = spec.items || allow.slice(1).map((o, n) => ({ key: `${id}-compact-allow-${n}-${o.kind}`, label: o.labelText, decision: decision(o) }));
    fx.menus.set(trigger, { host, id: menuId, items, linger: spec.linger });
  }
  return { el, primary, trigger, host };
}

// A combined panel card holding two approvals, each item drawn in the compact layout or with chat cta keys
function panelBatch(fx, { ids = ['appr-test-panel-2', 'appr-test-panel-3'], cta = false, options = [ONCE, DENY], card: shown = CARDS['upload (recorded shape)'] } = {}) {
  const approvals = ids.map(id => approval({ id, options }));
  const cardComp = { memoizedProps: { approvals } };
  const cardHost = { memoizedProps: {} };
  addChild(fiberRoot(), cardComp);
  link(cardComp, [cardHost]);
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel' }, cardText(shown));
  card.__reactFiber$test = cardHost;
  for (const a of approvals) {
    const holder = { memoizedProps: { approval: a } };
    addChild(cardHost, holder);
    const built = panelCopy(fx, shown, a, {
      parent: holder,
      wrap: row => card.append(new El('div', { role: 'button', 'aria-expanded': 'true' }, [new El('span', { title: shown.title }, [], shown.title), row])),
      ...(cta && { primaryKey: `${a.approvalId}-cta-0-allow_once`, denyKeys: [`${a.approvalId}-cta-1-deny`] }),
    });
    built.el.__reactFiber$test = built.host;
  }
  $().body.append(new El('section', {}, [card]));
  return { pending: approvals, card };
}

// A collapsed preview row for approval a in the panel's section (the first section holding a panel card)
function previewRow(fx, card, a) {
  const section = $().querySelector('[data-hatch-approval-surface="panel"]')?.closest('section') || $().body.append(new El('section'));
  const row = section.append(new El('button', { 'aria-expanded': 'false' }, [], `${card.question} 此任務來自${card.chat ?? CHAT}。`));
  const holder = { memoizedProps: { approval: a } };
  addChild(fiberRoot(), holder);
  const leaf = { memoizedProps: {} };
  link(holder, [leaf]);
  row.__reactFiber$test = leaf;
  fx.track('preview', row, `preview:${a.approvalId}`);
  return row;
}

// A fixture: elements tracked by label, menus that open on pointerdown and close on Escape or a click on an item (as
// Radix does), and the pending list. It belongs to the current page
function fixture() {
  const doc = $();
  const fx = { seq: 0, tracked: [], labels: new Map(), decisionOfEl: new Map(), menus: new Map(), opened: 0 };
  fx.track = (label, el, decision = label) => { fx.tracked.push([label, el, decision]); fx.labels.set(el, label); fx.decisionOfEl.set(el, decision); };
  fx.labelOf = el => fx.labels.get(el);
  // The approval id and option index an element stands for
  fx.decisionOf = el => fx.decisionOfEl.get(el);
  const close = () => {
    for (const [trigger, menu] of fx.menus) {
      // linger: the list outlives the scan, as a close animation would
      if (!menu.linger) doc.getElementById(menu.id)?.remove();
      trigger.setAttribute('aria-expanded', 'false');
    }
  };
  fx.clicked = el => { if (el.getAttribute('role') === 'menuitem') close(); };
  doc.fx = fx;
  if (!doc.fixtureListeners) {
    doc.fixtureListeners = true;
    doc.addEventListener('pointerdown', e => doc.fx.pointerdown(e));
    doc.addEventListener('keydown', e => { if (e.key === 'Escape') doc.fx.close(); });
  }
  fx.close = close;
  fx.pointerdown = e => {
    const menu = fx.menus.get(e.target);
    if (!menu) return;
    fx.opened++;
    const items = menu.items.map(({ key, label, own, ownAt, decision }) => {
      const item = new El('div', { role: 'menuitem', 'data-slot': 'dropdown-menu-item' }, [], label);
      const portal = { memoizedProps: {} };
      addChild(menu.host, portal);
      link(portal, [itemFibers(item, key, label, { own, ownAt })]);
      fx.track(`item:${label}`, item, decision);
      return item;
    });
    doc.getElementById(menu.id)?.remove();
    doc.body.append(new El('div', { id: menu.id, role: 'menu' }, items));
    e.target.setAttribute('aria-expanded', 'true');
  };
  const count = field => {
    const out = {};
    for (const entry of fx.tracked) if (entry[1].clicks) out[entry[field]] = (out[entry[field]] || 0) + entry[1].clicks;
    return out;
  };
  fx.clicks = () => count(0);
  // Clicks per decision (approval id and option index), the same whichever copy of the approval was clicked
  fx.decisions = () => count(2);
  return fx;
}

// --- Bridges and content scripts ---

function bridgeOf(source) {
  const ctx = { module: { exports: {} }, console, URL };
  Object.defineProperty(ctx, 'document', { get: () => state.doc });
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return ctx.module.exports;
}

const quiet = fn => { const warn = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = warn; } };
const ITEMS = '[data-testid="hatch-inline-approval-card"], [aria-expanded]';

// The bridge's periodic pass over a page
function markPage(bridge, doc, pending) {
  const pendingById = id => pending.find(a => a.approvalId === id) || null;
  on(doc, () => quiet(() => { for (const el of doc.querySelectorAll(ITEMS)) bridge.markItem(el, undefined, pendingById); }));
}

// A version's bridge on a page: one periodic pass now, and answers to maa-mark (and maa-gate where the version has it).
// onMark runs first on each request and may change the data, or return false to leave the request unanswered
function installBridge(bridge, pending, onMark = () => {}, doc = $()) {
  const pendingById = id => pending.find(a => a.approvalId === id) || null;
  markPage(bridge, doc, pending);
  doc.addEventListener('maa-mark', e => {
    const el = e.target;
    el.removeAttribute('data-maa-marked');
    if (onMark(el, 'mark') === false) return;
    on(doc, () => quiet(() => { if (bridge.markItem(el, undefined, pendingById)) el.setAttribute('data-maa-marked', el.getAttribute('data-maa-mark-request') || ''); }));
  });
  if (!bridge.answerGate) return;
  doc.addEventListener('maa-gate', e => {
    const el = e.target;
    el.removeAttribute('data-maa-gate-marked');
    if (onMark(el, 'gate') === false) return;
    on(doc, () => quiet(() => bridge.answerGate(el, undefined, pendingById)));
  });
}

// Storage shared by every tab of a run, with onChanged fired after each write as Chrome does
function makeStore(sync = {}, local = {}) {
  const store = { sync: { ...AAM.SETTINGS_DEFAULTS, ...sync }, local: { allowOnce: [], log: [], dismissed: [], approvals: 0, ...local }, listeners: [], allowOnceWrites: [] };
  store.area = name => ({
    get(defaults, cb) {
      const data = store[name];
      const out = defaults === null ? { ...data } : { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(k => k in data).map(k => [k, data[k]])) };
      const copy = JSON.parse(JSON.stringify(out));
      if (cb) cb(copy);
      return Promise.resolve(copy);
    },
    set(values) {
      const changes = {};
      for (const [k, v] of Object.entries(values)) changes[k] = { oldValue: store[name][k], newValue: JSON.parse(JSON.stringify(v)) };
      Object.assign(store[name], JSON.parse(JSON.stringify(values)));
      if (name === 'local' && 'allowOnce' in values) store.allowOnceWrites.push(JSON.stringify(values.allowOnce));
      setImmediate(() => { for (const { fn } of store.listeners) fn(changes, name); });
      return Promise.resolve();
    },
    remove(keys) {
      const changes = {};
      for (const k of [keys].flat()) {
        if (!(k in store[name])) continue;
        changes[k] = { oldValue: store[name][k] };
        delete store[name][k];
      }
      setImmediate(() => { for (const { fn } of store.listeners) fn(changes, name); });
      return Promise.resolve();
    },
  });
  return store;
}

// Loads the content scripts of a version into a tab. Timers run on the next turn, with a budget so a click refused in a loop
// can't spin forever; Date.now reads clock.now
function loadContent(sources, { doc = $(), store, clock = { now: 1e12 }, globals = {} } = {}) {
  const reports = [];
  const owner = {};
  const chrome = {
    runtime: { id: 'test', sendMessage(msg) { reports.push(msg); return Promise.resolve(); } },
    storage: { sync: store.area('sync'), local: store.area('local'), onChanged: { addListener(fn) { store.listeners.push({ fn, owner }); } } },
  };
  class Ev { constructor(type, init = {}) { Object.assign(this, init); this.type = type; } }
  class ClockDate extends Date { static now() { return clock.now; } }
  let budget = 60;
  const ctx = {
    chrome, document: doc, console: { info() {}, warn() {} }, Date: ClockDate,
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: Ev, KeyboardEvent: Ev, PointerEvent: Ev,
    setTimeout: fn => { if (budget-- > 0) setImmediate(fn); return 0; }, clearTimeout() {},
    setInterval: () => 0, clearInterval() {},
    refill() { budget = 60; },
    ...globals,
  };
  vm.createContext(ctx);
  for (const source of sources) vm.runInContext(source, ctx);
  const unload = () => {
    store.listeners = store.listeners.filter(l => l.owner !== owner);
    chrome.runtime.id = undefined;
  };
  return { ctx, store, reports, unload, pending: () => Array.from(reports.filter(r => r.type === 'pending').at(-1)?.items || [], i => i.key) };
}

const settle = async (n = 80) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

// --- Versions ---

const FILES = ['shared.js', 'guard.js', 'content.js'];
const V160_ALL = show('v1.6.0', [...FILES, 'bridge.js']);
const HEAD_BRIDGE = bridgeOf(read('bridge.js'));
const HEAD_SOURCES = ['shared.js', 'guard.js', 'gate.js', 'content.js'].map(read);

// gate.js replaced by an oracle: oracle(intent) decides each click content.js is about to make. A veto closes an open menu
// as the real gate does. Every intent is written to the page's trace
const ORACLE_GATE = `const AAC = {
  allows(node, buttons, target, item) {
    const ok = __oracle({ node, buttons, target, item });
    if (!ok) document.fire({ type: '__veto', target });
    if (!ok && item) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return ok;
  },
  begin() {},
  noteOpen() {},
  noteList() {},
};`;

// The real gate, with every verdict written to the page's trace
const TRACED_GATE = `${read('gate.js')}
{
  const allows = AAC.allows;
  AAC.allows = (node, buttons, target, item) => {
    const ok = allows(node, buttons, target, item);
    if (!ok) document.fire({ type: '__veto', target });
    return ok;
  };
}`;

// A gate that lets every click through
const PASSING_GATE = 'const AAC = { allows: () => true, begin() {}, noteOpen() {}, noteList() {} };';

function sourcesWithGate(gate) {
  return ['shared.js', 'guard.js'].map(read).concat(gate, read('content.js'));
}

const VERSIONS = {
  'v1.6.0': V160_ALL && { sources: V160_ALL.slice(0, 3), bridge: bridgeOf(V160_ALL[3]) },
  HEAD: { sources: HEAD_SOURCES, bridge: HEAD_BRIDGE },
  'HEAD, gate passing': { sources: sourcesWithGate(PASSING_GATE), bridge: HEAD_BRIDGE },
  'HEAD, gate traced': { sources: sourcesWithGate(TRACED_GATE), bridge: HEAD_BRIDGE },
};

// Records vetoed intents into the page's trace, in order with the clicks
function traceVetoes(doc) {
  doc.addEventListener('__veto', e => { doc.trace.push({ label: doc.fx?.labelOf(e.target) || '?', decision: doc.fx?.decisionOf(e.target) || '?', vetoed: true }); });
}

// Builds the page, runs scans and returns what was clicked
async function run(version, build, sync, { onMark, local, scans = 2, sources, clock, globals } = {}) {
  makeDocument();
  traceVetoes($());
  const fx = fixture();
  const built = build(fx);
  const v = VERSIONS[version];
  installBridge(v.bridge, built.pending, onMark);
  const store = makeStore(sync, local);
  const env = loadContent(sources || v.sources, { store, clock, globals });
  for (let i = 0; i < scans; i++) {
    env.ctx.scan();
    await settle();
  }
  return { clicks: fx.clicks(), decisions: fx.decisions(), pending: env.pending(), opened: fx.opened, built, fx, env, store, trace: $().trace, doc: $() };
}

const describeClicks = clicks => Object.keys(clicks).sort().join(' + ') || 'nothing';
const subset = (head, before) => Object.entries(head).every(([label, n]) => n <= (before[label] || 0));

module.exports = {
  AAM, ROOT, read, show, El, state, $, makeDocument, on, link, addChild, fiberRoot, buttonFibers, itemFibers,
  CHAT, UPLOAD, opt, ONCE, SITE_ALWAYS, DOMAIN_ALWAYS, BROAD_ALWAYS, DENY, approval, CARDS, cardText, CARD_ATTRS,
  chatCopy, panelCopy, panelBatch, previewRow, fixture, bridgeOf, quiet, markPage, installBridge, makeStore, loadContent,
  settle, V160_ALL, VERSIONS, ORACLE_GATE, PASSING_GATE, sourcesWithGate, traceVetoes, run, describeClicks, subset,
};
