'use strict';

// The approvals panel copy and its "more allow options" menu read from approval data. Each version's own bridge.js runs on
// fabricated React trees shaped as recorded live (step 0b): a keyless panel primary, `<id>-compact-deny-<i>-<kind>` two
// fibers above deny, the approval four fibers above both, and menu items drawn in a portal with
// `<id>-compact-allow-<n>-<kind>` twelve fibers up. HEAD must never click a button v1.6.0 would not click
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../shared.js');

const ROOT = path.join(__dirname, '..');
const FILES = ['shared.js', 'guard.js', 'content.js'];
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const show = (rev, files) => {
  try {
    return files.map(file => execFileSync('git', ['show', `${rev}:${file}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
};
const V160_ALL = show('v1.6.0', [...FILES, 'bridge.js']);
const skip = { skip: !V160_ALL && 'v1.6.0 is not in this clone' };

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
  get childNodes() { return this.children; }
  get disabled() { return this.attrs.has('disabled'); }
  getClientRects() { return [{}]; }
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

function bridgeOf(source) {
  const ctx = { module: { exports: {} }, console, URL };
  Object.defineProperty(ctx, 'document', { get: () => doc });
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return ctx.module.exports;
}

const VERSIONS = {
  'v1.6.0': V160_ALL && { sources: V160_ALL.slice(0, 3), bridge: bridgeOf(V160_ALL[3]) },
  HEAD: { sources: FILES.map(read), bridge: bridgeOf(read('bridge.js')) },
};

// Timers run on the next turn, with a budget so a click refused in a loop can't spin forever
function loadContent(sync, sources, local = {}) {
  const reports = [];
  const store = { sync: { ...AAM.SETTINGS_DEFAULTS, ...sync }, local: { allowOnce: [], log: [], dismissed: [], approvals: 0, ...local } };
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
    storage: { sync: area('sync'), local: area('local'), onChanged: { addListener() {} } },
  };
  class Ev { constructor(type, init = {}) { Object.assign(this, init); this.type = type; } }
  let budget = 60;
  const ctx = {
    chrome, document: doc, console: { info() {}, warn() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: Ev, KeyboardEvent: Ev, PointerEvent: Ev,
    setTimeout: fn => { if (budget-- > 0) setImmediate(fn); return 0; }, clearTimeout() {},
    setInterval: () => 0, clearInterval() {},
  };
  vm.createContext(ctx);
  for (const source of sources) vm.runInContext(source, ctx);
  return { ctx, store, pending: () => Array.from(reports.filter(r => r.type === 'pending').at(-1)?.items || [], i => i.key) };
}

const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(resolve => setImmediate(resolve)); };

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
  doc.body.append(el);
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
  if (!spec.wrap) doc.body.append(new El('section', {}, [el]));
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

// A fixture: elements tracked by label, menus that open on pointerdown and close on Escape, and the pending list
function fixture() {
  const fx = { seq: 0, tracked: [], menus: new Map(), opened: 0 };
  fx.track = (label, el, decision = label) => fx.tracked.push([label, el, decision]);
  doc.addEventListener('pointerdown', e => {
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
    doc.body.append(new El('div', { id: menu.id, role: 'menu' }, items));
    e.target.setAttribute('aria-expanded', 'true');
  });
  doc.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    for (const [trigger, menu] of fx.menus) {
      // linger: the list outlives the scan, as a close animation would
      if (!menu.linger) doc.getElementById(menu.id)?.remove();
      trigger.setAttribute('aria-expanded', 'false');
    }
  });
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

// Each version's bridge marks the page once, as its periodic pass would, and answers every maa-mark request. onMark runs
// first and may change the data, or return false to leave the request unanswered
function installBridge(bridge, pending, onMark = () => {}) {
  const pendingById = id => pending.find(a => a.approvalId === id) || null;
  const quiet = fn => { const warn = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = warn; } };
  quiet(() => { for (const el of doc.querySelectorAll('[data-testid="hatch-inline-approval-card"], [aria-expanded]')) bridge.markItem(el, undefined, pendingById); });
  doc.addEventListener('maa-mark', e => {
    const el = e.target;
    el.removeAttribute('data-maa-marked');
    if (onMark(el) === false) return;
    quiet(() => {
      if (bridge.answerMark) bridge.answerMark(el, undefined, pendingById);
      else if (bridge.markItem(el, undefined, pendingById)) el.setAttribute('data-maa-marked', el.getAttribute('data-maa-mark-request') || '');
    });
  });
}

// Builds the page, runs two scans and returns what was clicked
async function run(version, build, sync, { onMark, local } = {}) {
  makeDocument();
  const fx = fixture();
  const built = build(fx);
  const { sources, bridge } = VERSIONS[version];
  installBridge(bridge, built.pending, onMark);
  const env = loadContent(sync, sources, local);
  env.ctx.scan();
  await settle();
  env.ctx.scan();
  await settle();
  return { clicks: fx.clicks(), decisions: fx.decisions(), pending: env.pending(), opened: fx.opened, built, fx, env };
}

// --- The matrix ---

const SURFACES = {
  chat: (fx, card, a) => { chatCopy(fx, card, a); },
  panel: (fx, card, a) => { panelCopy(fx, card, a); },
  'chat + panel': (fx, card, a) => { chatCopy(fx, card, a); panelCopy(fx, card, a); },
  'panel + chat': (fx, card, a) => { panelCopy(fx, card, a); chatCopy(fx, card, a); },
};

function setups(card) {
  const rule = (extra = {}) => ({ id: 'r1', chats: [], on: true, ...extra });
  return {
    'site rule': { sites: [rule({ host: card.host || card.site || 'example.com', sub: true })] },
    'no rule': {},
    'action rule by policy': { actions: [rule({ title: 'Some other title', policy: card.policy })] },
    'action rule by title': { actions: [rule({ title: card.title })] },
    'permission-type rule (activity Trust)': { actions: [rule({ title: '', policy: card.policy, ...(card.site && { site: card.site }) })] },
    'trusted chat': { chats: [{ id: 'c1', name: CHAT, on: true }] },
    'mode all, includeActions off': { mode: 'all' },
    'mode all, includeActions on': { mode: 'all', includeActions: true },
  };
}

const describeClicks = clicks => Object.keys(clicks).sort().join(' + ') || 'nothing';
const subset = (head, before) => Object.entries(head).every(([label, n]) => n <= (before[label] || 0));

async function matrix() {
  const rows = [];
  for (const [cardName, card] of Object.entries(CARDS)) {
    for (const [surface, place] of Object.entries(SURFACES)) {
      for (const [setupName, setup] of Object.entries(setups(card))) {
        for (const preferAlways of [true, false]) {
          const build = fx => {
            const a = card.approval('appr-test-panel-1');
            place(fx, card, a);
            return { pending: [a] };
          };
          const sync = { ...setup, preferAlways };
          const before = await run('v1.6.0', build, sync);
          const after = await run('HEAD', build, sync);
          rows.push({ label: `${cardName} | ${surface} | ${setupName} | preferAlways ${preferAlways ? 'on' : 'off'}`, before: before.clicks, after: after.clicks, beforeDecisions: before.decisions, afterDecisions: after.decisions });
        }
      }
    }
  }
  return rows;
}

// Rows where HEAD clicks less than v1.6.0. Everything else must click exactly the same elements: the other copy of the same
// approval is a different target. With the panel copy first, v1.6.0 clicks it, so HEAD leaves the chat copy for the user too
const GRANT_TRUSTED = ['action rule by policy', 'action rule by title', 'permission-type rule (activity Trust)', 'trusted chat', 'mode all, includeActions on'];
const grantRows = surface => GRANT_TRUSTED.flatMap(s => ['on', 'off'].map(p => `task-wide web access, panel copy with a menu trigger | ${surface} | ${s} | preferAlways ${p}`));
const EXPECTED_LESS = new Set([...grantRows('panel'), ...grantRows('panel + chat')]);

test('parity matrix: HEAD never clicks what v1.6.0 would not, on chat, panel and dropdown', skip, async t => {
  const rows = await matrix();
  const less = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const row of rows) {
    assert.ok(subset(row.after, row.before), `HEAD clicks more: ${row.label}: ${describeClicks(row.after)} vs ${describeClicks(row.before)}`);
    assert.ok(subset(row.afterDecisions, row.beforeDecisions), `HEAD decides more: ${row.label}`);
    if (!same(row.after, row.before)) less.push(row);
  }
  for (const row of less) t.diagnostic(`less: ${row.label}: v1.6.0 ${describeClicks(row.before)}, HEAD ${describeClicks(row.after)}`);
  if (process.env.MAA_PRINT_PARITY) {
    for (const row of rows) console.log(`${row.label} | v1.6.0 ${describeClicks(row.before)} | HEAD ${describeClicks(row.after)}`);
  }
  assert.deepEqual(less.map(r => r.label).sort(), [...EXPECTED_LESS].sort());
  // The rows exercise the dropdown: the always item is clicked from data where 1.6.0 clicked it by text
  const item = rows.find(r => r.label === 'upload (recorded shape) | panel | mode all, includeActions off | preferAlways on');
  assert.deepEqual([item.before, item.after], [{ 'item:一律允許上傳到此網站': 1 }, { 'item:一律允許上傳到此網站': 1 }]);
  // Where 1.6.0 cannot read the item label it clicks Allow once on the panel, and so does HEAD
  const korean = rows.find(r => r.label === 'upload, labels 1.6.0 cannot read | panel | mode all, includeActions off | preferAlways on');
  assert.deepEqual([korean.before, korean.after], [{ 'panel:primary': 1 }, { 'panel:primary': 1 }]);
  // The chat and panel copies of one approval are clicked once
  for (const row of rows.filter(r => r.label.includes(' + '))) {
    assert.ok(Object.values(row.after).reduce((a, b) => a + b, 0) <= 1, row.label);
  }
});

// --- Negative fixtures: each on the panel copy, for a trusting setup, with Prefer "Always allow" on and off ---

const TRUSTING = { mode: 'all', includeActions: true };
const UPLOAD_CARD = CARDS['upload (recorded shape)'];
const ID = 'appr-test-panel-2';
const OTHER = 'appr-test-panel-3';

// build(fx) returns { pending }; expected maps 'on'/'off' to HEAD's clicks
async function compare(build, expected, sync = TRUSTING, opts = {}) {
  const out = {};
  for (const p of ['on', 'off']) {
    const s = { ...sync, preferAlways: p === 'on' };
    const before = await run('v1.6.0', build, s, opts);
    const after = await run('HEAD', build, s, opts);
    assert.ok(subset(after.clicks, before.clicks), `HEAD clicks more with preferAlways ${p}: ${describeClicks(after.clicks)} vs ${describeClicks(before.clicks)}`);
    assert.deepEqual(after.clicks, expected[p], `preferAlways ${p}: v1.6.0 ${describeClicks(before.clicks)}`);
    out[p] = { before, after };
  }
  return out;
}

const panelOf = (options, spec = {}, pendingOptions = options) => fx => {
  const a = approval({ id: ID, options });
  panelCopy(fx, UPLOAD_CARD, a, spec);
  return { pending: [pendingOptions === options ? a : approval({ id: ID, options: pendingOptions })] };
};
const NONE = {};
const PRIMARY = { 'panel:primary': 1 };

test('control: the recorded upload card clicks the always item, or Allow once with Prefer "Always allow" off', skip, async () => {
  const { on } = await compare(panelOf([ONCE, SITE_ALWAYS, DENY]), { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY });
  assert.equal(on.after.built.pending[0].approvalId, ID);
});

test('a broad always option in the dropdown is left for the user, and the menu is not reopened', skip, async () => {
  const { on } = await compare(panelOf([ONCE, BROAD_ALWAYS, DENY]), { on: NONE, off: PRIMARY });
  assert.deepEqual(on.before.clicks, { 'item:一律允許所有動作': 1 });
  assert.equal(on.after.opened, 1);
  assert.deepEqual(on.after.pending, [`${UPLOAD}@tmpfiles.org|${CHAT}`]);
});

test('two options sharing a kind: different marks are ambiguous, the same mark is read', skip, async () => {
  await compare(panelOf([ONCE, SITE_ALWAYS, DOMAIN_ALWAYS, DENY]), { on: NONE, off: PRIMARY });
  const twin = { ...SITE_ALWAYS, labelText: '一律允許上傳到此網站（2）' };
  await compare(panelOf([ONCE, SITE_ALWAYS, twin, DENY]), { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY });
});

test('an unknown option kind makes the panel copy unreadable', skip, async () => {
  await compare(panelOf([ONCE, opt('allow_for_project', 'allow_for_project', '一律允許此專案'), SITE_ALWAYS, DENY]), { on: NONE, off: NONE });
  // An unknown kind only in a menu item's key
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${ID}-compact-allow-0-allow_forever`, label: '一律允許上傳到此網站' }] }), { on: NONE, off: PRIMARY });
});

test('decisionOptions null, {} or [] on every source: nothing is clicked', skip, async () => {
  for (const options of [null, {}, []]) {
    const build = fx => {
      const a = approval({ id: ID, options });
      panelCopy(fx, UPLOAD_CARD, { ...a, serverPresentation: { ...a.serverPresentation, decisionOptions: [ONCE, SITE_ALWAYS, DENY] } }, { props: { approval: a } });
      return { pending: [a] };
    };
    await compare(build, { on: NONE, off: NONE });
  }
});

test('a menu item keyed to an id that is not the card\'s (and not pending) is refused; a card missing from pending still reads', skip, async () => {
  const foreign = [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站' }];
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { items: foreign }), { on: NONE, off: PRIMARY });
  const unlisted = fx => {
    panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }));
    return { pending: [] };
  };
  await compare(unlisted, { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY });
});

test('a panel primary that cannot be derived leaves the card for the user', skip, async () => {
  await compare(panelOf([SITE_ALWAYS, ONCE, DENY]), { on: NONE, off: NONE });
  await compare(panelOf([ONCE, opt('allow_once', 'allow_once', '允許此網域', 'destination_domain'), DENY]), { on: NONE, off: NONE });
  await compare(panelOf([DENY, ONCE, SITE_ALWAYS]), { on: NONE, off: NONE });
  // Two keyless primaries, or a primary carrying a key
  const two = fx => {
    const built = panelOf([ONCE, SITE_ALWAYS, DENY])(fx);
    const extra = new El('button', { 'data-hatch-approval-primary-action': 'true' }, [], '允許');
    const host = doc.querySelector('[data-hatch-approval-surface="panel"]').__reactFiber$test;
    doc.querySelector('[data-hatch-approval-surface="panel"]').children[2].append(extra);
    addChild(host, buttonFibers(extra, null));
    return built;
  };
  await compare(two, { on: NONE, off: NONE });
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { primaryKey: `${ID}-cta-0-allow_once` }), { on: NONE, off: NONE });
});

test('the approval prop disagreeing with the pending entry vetoes the card', skip, async () => {
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], {}, [ONCE, BROAD_ALWAYS, DENY]), { on: NONE, off: NONE });
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], {}, [ONCE, DOMAIN_ALWAYS, DENY]), { on: NONE, off: NONE });
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], {}, []), { on: NONE, off: NONE });
  // A menu item's own approval, when reachable, is a source too
  const items = [{ key: `${ID}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站', own: approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] }) }];
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { items }), { on: NONE, off: PRIMARY });
  // The cache alone never authorises: no approval prop on the card, the pending entry has data
  const cacheOnly = fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    panelCopy(fx, UPLOAD_CARD, a, { props: { approval: { ...a, serverPresentation: { ...a.serverPresentation, decisionOptions: null } } } });
    return { pending: [a] };
  };
  await compare(cacheOnly, { on: NONE, off: NONE });
});

test('an open menu item that does not read vetoes the whole card, Allow once included', skip, async () => {
  // No item matches 1.6.0's always wording, so 1.6.0 falls back to the primary while the closing menu still holds the bad item
  const items = [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '其他選項' }];
  const { on } = await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { items, linger: true }), { on: NONE, off: PRIMARY });
  assert.deepEqual(on.before.clicks, PRIMARY);
});

test('a stale menu from another approval is refused', skip, async () => {
  const other = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] });
  const items = [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站', own: other, ownAt: 3 }];
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { items }), { on: NONE, off: PRIMARY });
});

test('a deny key that does not map, or names another approval, makes the card anomalous', skip, async () => {
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [`${ID}-compact-deny-1-deny`] }), { on: NONE, off: NONE });
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [`${OTHER}-compact-deny-0-deny`] }), { on: NONE, off: NONE });
  await compare(panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [null] }), { on: NONE, off: NONE });
});

test('a purchase approval on the panel is never clicked', skip, async () => {
  const build = fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } });
    panelCopy(fx, UPLOAD_CARD, a);
    return { pending: [a] };
  };
  await compare(build, { on: NONE, off: NONE });
});

// A combined panel card holding two approvals, each item drawn in the compact layout or with chat cta keys
function panelBatch(fx, { cta = false } = {}) {
  const approvals = [ID, OTHER].map(id => approval({ id, options: [ONCE, DENY] }));
  const cardComp = { memoizedProps: { approvals } };
  const cardHost = { memoizedProps: {} };
  addChild(fiberRoot(), cardComp);
  link(cardComp, [cardHost]);
  const card = new El('div', { 'data-testid': 'hatch-inline-approval-card', 'data-hatch-approval-surface': 'panel' }, cardText(UPLOAD_CARD));
  card.__reactFiber$test = cardHost;
  for (const a of approvals) {
    const holder = { memoizedProps: { approval: a } };
    addChild(cardHost, holder);
    const built = panelCopy(fx, UPLOAD_CARD, a, {
      parent: holder,
      wrap: row => card.append(new El('div', { role: 'button', 'aria-expanded': 'true' }, [new El('span', { title: UPLOAD_CARD.title }, [], UPLOAD_CARD.title), row])),
      ...(cta && { primaryKey: `${a.approvalId}-cta-0-allow_once`, denyKeys: [`${a.approvalId}-cta-1-deny`] }),
    });
    built.el.__reactFiber$test = built.host;
  }
  doc.body.append(new El('section', {}, [card]));
  return { pending: approvals };
}

test('batch cards on the panel: compact items click only what v1.6.0 clicks; other layouts are left for the user', skip, async () => {
  const { on } = await compare(fx => panelBatch(fx), { on: { 'panel:primary': 1 }, off: { 'panel:primary': 1 } });
  assert.deepEqual(on.before.clicks, { 'panel:primary': 1 });
  await compare(fx => panelBatch(fx, { cta: true }), { on: NONE, off: NONE });
});

test('preview rows are expanded as on v1.6.0 and no decision button is clicked through them', skip, async () => {
  const build = fx => {
    const untrusted = approval({ id: OTHER, policy: 'connector.example.other', host: 'example', preview: '', options: [ONCE, DENY] });
    const card = { question: '要傳送訊息嗎？', title: '要傳送訊息嗎', policy: 'connector.example.other' };
    panelCopy(fx, card, untrusted);
    const section = doc.querySelector('section');
    const preview = section.append(new El('button', { 'aria-expanded': 'false' }, [], `${UPLOAD_CARD.question} 此任務來自${CHAT}。`));
    const holder = { memoizedProps: { approval: approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }) } };
    addChild(fiberRoot(), holder);
    const leaf = { memoizedProps: {} };
    link(holder, [leaf]);
    preview.__reactFiber$test = leaf;
    fx.track('preview', preview);
    return { pending: [untrusted, holder.memoizedProps.approval] };
  };
  const sync = { actions: [{ id: 'a1', title: '', policy: UPLOAD, site: 'tmpfiles.org', chats: [], on: true }] };
  for (const preferAlways of [true, false]) {
    const before = await run('v1.6.0', build, { ...sync, preferAlways });
    const after = await run('HEAD', build, { ...sync, preferAlways });
    assert.deepEqual(after.clicks, before.clicks, `preferAlways ${preferAlways}`);
    assert.deepEqual(after.clicks, { preview: 1 });
  }
});

// --- The fresh re-check before every click, including the asynchronous menu item ---

test('the menu item is re-checked on fresh data right before its click', skip, async () => {
  const cases = {
    'the option turns broad while the menu is open': (el, a) => { if (el.getAttribute('aria-expanded') === null && doc.querySelector('[role="menu"]')) a.serverPresentation.decisionOptions[1] = BROAD_ALWAYS; },
    'bridge.js stops answering once the menu is open': () => (doc.querySelector('[role="menu"]') ? false : undefined),
    'the card now holds another approval': (el, a) => { if (doc.querySelector('[role="menu"]')) a.approvalId = OTHER; },
  };
  for (const [name, change] of Object.entries(cases)) {
    let a = null;
    const build = fx => {
      a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
      panelCopy(fx, UPLOAD_CARD, a);
      return { pending: [] };
    };
    const result = await run('HEAD', build, { ...TRUSTING, preferAlways: true }, { onMark: el => change(el, a) });
    assert.deepEqual(result.clicks, {}, name);
  }
});

test('a menu item marked by an earlier read, not this one, is refused', skip, async () => {
  const build = fx => {
    panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }));
    return { pending: [] };
  };
  const control = await run('HEAD', build, { ...TRUSTING, preferAlways: true });
  assert.deepEqual(control.clicks, { 'item:一律允許上傳到此網站': 1 }, 'control');
  // Once the menu is open, the card is answered by markItem alone: the item keeps the option but not this request's token
  const forged = await run('HEAD', build, { ...TRUSTING, preferAlways: true }, {
    onMark: el => {
      if (!doc.querySelector('[role="menuitem"]')) return undefined;
      VERSIONS.HEAD.bridge.markItem(el, undefined, () => null);
      el.setAttribute('data-maa-marked', el.getAttribute('data-maa-mark-request'));
      return false;
    },
  });
  assert.deepEqual(forged.clicks, {});
  // The item answered for this request but holds another approval's id
  const otherId = await run('HEAD', build, { ...TRUSTING, preferAlways: true }, {
    onMark: el => {
      const item = doc.querySelector('[role="menuitem"]');
      if (!item) return undefined;
      VERSIONS.HEAD.bridge.answerMark(el, undefined, () => null);
      item.setAttribute('data-maa-approval-id', OTHER);
      return false;
    },
  });
  assert.deepEqual(otherId.clicks, {});
});

test('the card state written by bridge.js for the recorded panel shape', () => {
  makeDocument();
  const fx = fixture();
  const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
  const { el, primary, trigger } = panelCopy(fx, UPLOAD_CARD, a);
  const { bridge } = VERSIONS.HEAD;
  bridge.markItem(el, undefined, () => a);
  assert.equal(el.getAttribute('data-maa-state'), 'clean');
  assert.deepEqual([primary.getAttribute('data-maa-option-kind'), primary.getAttribute('data-maa-label-kind')], ['allow_once', 'allow_once']);
  assert.equal(trigger.getAttribute('data-maa-option-kind'), null);
  trigger.dispatchEvent({ type: 'pointerdown' });
  el.setAttribute('data-maa-mark-request', 't1');
  assert.equal(bridge.answerMark(el, undefined, () => a), true);
  const item = doc.querySelector('[role="menuitem"]');
  assert.deepEqual(['data-maa-option-kind', 'data-maa-label-kind', 'data-maa-scope', 'data-maa-approval-id', 'data-maa-marked'].map(n => item.getAttribute(n)),
    ['allow_always', 'allow_always_scoped', 'destination', ID, 't1']);
  // Without card-side data the item and the card carry nothing that may be clicked
  bridge.markItem(el, undefined, () => null);
  a.serverPresentation.decisionOptions = null;
  el.setAttribute('data-maa-mark-request', 't2');
  bridge.answerMark(el, undefined, () => approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }));
  assert.equal(el.getAttribute('data-maa-state'), 'anomalous');
  assert.deepEqual([item.getAttribute('data-maa-option-kind'), item.getAttribute('data-maa-approval-id'), item.getAttribute('data-maa-marked')], [null, null, null]);
});

// --- Review round 1: one approval, its copies, and the cards around it ---

const KOREAN_CARD = CARDS['upload, labels 1.6.0 cannot read'];
const ONCE_KEY = `${UPLOAD}@tmpfiles.org|${CHAT}`;

// v1.6.0 must click something on the page (so the case is live) and HEAD exactly `expected`, among v1.6.0's elements
async function versus(build, sync, expected, opts = {}) {
  const before = await run('v1.6.0', build, sync, opts);
  const after = await run('HEAD', build, sync, opts);
  assert.ok(Object.keys(before.clicks).length, 'v1.6.0 clicks nothing here');
  assert.ok(subset(after.clicks, before.clicks), `HEAD clicks more: ${describeClicks(after.clicks)} vs ${describeClicks(before.clicks)}`);
  assert.deepEqual(after.clicks, expected, `v1.6.0 ${describeClicks(before.clicks)}`);
  return { before, after };
}
const ALWAYS_ON = { ...TRUSTING, preferAlways: true };

test('the chat copy is never clicked in place of a panel copy v1.6.0 would click first', skip, async () => {
  // Deny first: the panel copy is not derivable, v1.6.0 clicks its primary (Allow once); the chat copy would give Always
  const denyFirst = fx => {
    const a = KOREAN_CARD.approval(ID);
    const [once, always, deny] = a.serverPresentation.decisionOptions;
    a.serverPresentation.decisionOptions = [deny, once, always];
    panelCopy(fx, KOREAN_CARD, a);
    chatCopy(fx, KOREAN_CARD, a);
    return { pending: [a] };
  };
  const { before } = await versus(denyFirst, ALWAYS_ON, {});
  assert.deepEqual(before.clicks, PRIMARY);
  // The panel copy reads anomalous (a deny without its key)
  await versus(fx => {
    const a = KOREAN_CARD.approval(ID);
    panelCopy(fx, KOREAN_CARD, a, { denyKeys: [null] });
    chatCopy(fx, KOREAN_CARD, a);
    return { pending: [a] };
  }, ALWAYS_ON, {});
  // A broad item refused in the dropdown: the chat copy's Allow once is not clicked in its place, on this scan or the next
  const broad = await versus(fx => {
    const a = approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] });
    panelCopy(fx, UPLOAD_CARD, a);
    chatCopy(fx, UPLOAD_CARD, a);
    return { pending: [a] };
  }, ALWAYS_ON, {});
  assert.deepEqual(broad.before.clicks, { 'item:一律允許所有動作': 1 });
  // Two always options of one kind: 1.6.0 clicks the item its wording matches, HEAD neither that nor the chat copy's
  await versus(fx => {
    const a = approval({ id: ID, options: [ONCE, { ...SITE_ALWAYS, labelText: '這個網站' }, DOMAIN_ALWAYS, DENY] });
    panelCopy(fx, UPLOAD_CARD, a);
    chatCopy(fx, UPLOAD_CARD, a);
    return { pending: [a] };
  }, ALWAYS_ON, {});
});

test('a "just this once" grant left on a refused card is not spent on another approval with the same key', skip, async () => {
  const local = { local: { allowOnce: [ONCE_KEY] } };
  // The other approval is a purchase on the chat surface
  const purchase = fx => {
    const a = approval({ id: ID, options: [DENY, ONCE, SITE_ALWAYS] });
    const b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } });
    panelCopy(fx, UPLOAD_CARD, a);
    chatCopy(fx, UPLOAD_CARD, b);
    return { pending: [a, b] };
  };
  const { before } = await versus(purchase, { preferAlways: false }, {}, local);
  assert.deepEqual(before.clicks, PRIMARY);
  // Two panel copies of different approvals
  await versus(fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    const b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] });
    panelCopy(fx, UPLOAD_CARD, a, { denyKeys: [null] });
    panelCopy(fx, UPLOAD_CARD, b);
    return { pending: [a, b] };
  }, { preferAlways: false }, {}, local);
});

test('a batch row or preview row is not clicked when v1.6.0 would click another card first', skip, async () => {
  // The batch's first row reads anomalous (a cta key on its primary): 1.6.0 clicks it and leaves the second for the next pass
  const batch = fx => {
    const built = panelBatch(fx);
    doc.querySelector('[data-hatch-approval-primary-action]').__reactFiber$test.return.return.key = `${ID}-cta-0-allow_once`;
    return built;
  };
  for (const preferAlways of [true, false]) await versus(batch, { ...TRUSTING, preferAlways }, {});
  // A trusted preview row: 1.6.0 clicks the expanded card (left for the user here) and so never expands the preview
  const preview = fx => {
    const untrusted = approval({ id: OTHER, options: [DENY, ONCE] });
    panelCopy(fx, UPLOAD_CARD, untrusted);
    const row = doc.querySelector('section').append(new El('button', { 'aria-expanded': 'false' }, [], `${UPLOAD_CARD.question} 此任務來自${CHAT}。`));
    const holder = { memoizedProps: { approval: approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }) } };
    addChild(fiberRoot(), holder);
    const leaf = { memoizedProps: {} };
    link(holder, [leaf]);
    row.__reactFiber$test = leaf;
    fx.track('preview', row);
    return { pending: [untrusted, holder.memoizedProps.approval] };
  };
  const { before } = await versus(preview, ALWAYS_ON, {});
  assert.deepEqual(before.clicks, PRIMARY);
});

test('a foreign approval anywhere on the way to a menu item\'s key vetoes the card', skip, async () => {
  const build = fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    const { el, trigger } = panelCopy(fx, UPLOAD_CARD, a);
    doc.addEventListener('pointerdown', e => {
      if (e.target !== trigger) return;
      let f = doc.querySelector('[role="menuitem"]').__reactFiber$test;
      while (!f.key) f = f.return;
      f.memoizedProps.approval = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] });
    });
    return { pending: [a], el, trigger };
  };
  await versus(build, ALWAYS_ON, {});
  // The bridge's read with that menu open
  makeDocument();
  const fx = fixture();
  const { el, trigger } = build(fx);
  trigger.dispatchEvent({ type: 'pointerdown' });
  VERSIONS.HEAD.bridge.markItem(el, undefined, () => null);
  assert.equal(el.getAttribute('data-maa-state'), 'anomalous');
  assert.equal(doc.querySelector('[role="menuitem"]').getAttribute('data-maa-approval-id'), null);
});

test('a menu trigger with another reading of the approval, or with a key, vetoes the card', skip, async () => {
  const withTrigger = change => fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    const { el, trigger } = panelCopy(fx, UPLOAD_CARD, a);
    change(trigger);
    return { pending: [a], el };
  };
  const broad = withTrigger(t => { t.__reactFiber$test.return.memoizedProps = { approval: approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] }) }; });
  const { after } = await versus(broad, ALWAYS_ON, {});
  assert.equal(after.built.el.getAttribute('data-maa-state'), 'anomalous');
  const foreign = withTrigger(t => { t.__reactFiber$test.return.memoizedProps = { approval: approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] }) }; });
  await versus(foreign, { ...TRUSTING, preferAlways: false }, {});
  const keyed = withTrigger(t => { t.__reactFiber$test.return.return.key = 'allow-options'; });
  await versus(keyed, { ...TRUSTING, preferAlways: false }, {});
});

test('decisionOptions present but not a list, on any source, vetoes the card', skip, async () => {
  for (const options of [{}, 'allow_once', 0]) {
    const build = fx => {
      const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
      const { el } = panelCopy(fx, UPLOAD_CARD, a);
      return { pending: [approval({ id: ID, options })], el };
    };
    for (const preferAlways of [true, false]) {
      const { after } = await versus(build, { ...TRUSTING, preferAlways }, {});
      assert.equal(after.built.el.getAttribute('data-maa-state'), 'anomalous', JSON.stringify(options));
    }
  }
});

test('a key that is neither compact nor cta on a panel button vetoes the card', skip, async () => {
  for (const spec of [{ primaryKey: 'other-action' }, { denyKeys: ['deny-button'] }, { primaryKey: '0' }]) {
    const build = fx => {
      const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
      const { el } = panelCopy(fx, UPLOAD_CARD, a, spec);
      return { pending: [a], el };
    };
    const { after } = await versus(build, { ...TRUSTING, preferAlways: false }, {});
    assert.equal(after.built.el.getAttribute('data-maa-state'), 'anomalous', JSON.stringify(spec));
  }
});

test('a dropdown item that is foreign or unread leaves the approval for the user, even when the menu closes at once', skip, async () => {
  const items = [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '其他選項' }];
  const { before, after } = await versus(panelOf([ONCE, SITE_ALWAYS, DENY], { items }), ALWAYS_ON, {});
  assert.deepEqual(before.clicks, PRIMARY);
  assert.equal(after.opened, 1, 'the menu is not reopened');
  assert.deepEqual(after.pending, [ONCE_KEY]);
  // An item without a key
  await versus(panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: null, label: '其他選項' }] }), ALWAYS_ON, {});
  // Control: a clean item without 1.6.0's wording closes the menu and Allow once is clicked, as on 1.6.0
  const clean = [{ key: `${ID}-compact-allow-0-allow_always`, label: '其他選項' }];
  await versus(panelOf([ONCE, SITE_ALWAYS, DENY], { items: clean }), ALWAYS_ON, PRIMARY);
});
