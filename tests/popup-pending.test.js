'use strict';

// The waiting list in popup.js: a scope the user picked stays picked when a storage change draws the list again
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AAM = require('../shared.js');
const AAT = require('../trust.js');

const POPUP = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const plain = value => JSON.parse(JSON.stringify(value));

function fakeElement(tag = 'div') {
  const parts = new Map();
  return {
    tag, children: [], listeners: {}, dataset: {}, hidden: false, checked: false, value: '', textContent: '', className: '', href: '',
    classList: { toggle() {}, remove() {}, add() {}, contains: () => false },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    fire(type, target = this) { return Promise.all((this.listeners[type] || []).map(fn => fn({ target, preventDefault() {}, stopPropagation() {} }))); },
    querySelector(sel) {
      if (sel === 'input[type=radio]:checked') return radios(this).find(r => r.checked);
      if (!parts.has(sel)) parts.set(sel, fakeElement());
      return parts.get(sel);
    },
    querySelectorAll: () => [],
    setAttribute() {},
  };
}

const radios = card => card.querySelector('.scopes').children.map(wrap => wrap.children[0]);

function popup(items, sync = {}) {
  const elements = new Map();
  const $ = sel => {
    if (!elements.has(sel)) elements.set(sel, fakeElement());
    return elements.get(sel);
  };
  $('#tpl-pending').content = { firstElementChild: { cloneNode: () => fakeElement() } };
  const store = { sync: { ...structuredClone(AAM.SETTINGS_DEFAULTS), ...sync }, local: structuredClone(AAM.LOCAL_DEFAULTS), session: { pendingByTab: { 1: items } } };
  const changed = [];
  const area = name => ({
    get: defaults => Promise.resolve(structuredClone({ ...defaults, ...store[name] })),
    async set(values) {
      Object.assign(store[name], structuredClone(values));
      setImmediate(() => changed.forEach(fn => fn({}, name)));
    },
  });
  vm.runInNewContext(POPUP, {
    AAM, AAT, URLSearchParams,
    I18N: { code: 'en', load: async () => {}, t: key => key, apply() {}, ago: () => '', clock: () => '' },
    document: { querySelector: $, querySelectorAll: () => [], createElement: fakeElement },
    window: { close() {} },
    chrome: {
      runtime: { getManifest: () => ({ version: '1.7.0' }) },
      tabs: { create() {} },
      storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: { addListener: fn => changed.push(fn) } },
    },
  });
  const cards = () => $('#pending-list').children;
  return {
    store, cards,
    checked: (i = 0) => radios(cards()[i]).filter(r => r.checked).map(r => r.value),
    // As in a browser: one radio of the group is checked, and the change event bubbles from it
    async pick(scope, i = 0) {
      const target = radios(cards()[i]).find(r => r.value === scope);
      radios(cards()[i]).forEach(r => { r.checked = r === target; });
      await cards()[i].querySelector('.scopes').fire('change', target);
    },
    async press(act, i = 0) { await cards()[i].querySelector(`[data-act=${act}]`).fire('click'); await flush(); },
    async setItems(next) { await area('session').set({ pendingByTab: { 1: next } }); await flush(); },
    async touch() { await area('local').set({ approvals: 1 }); await flush(); },
  };
}

const site = (over = {}) => ({ key: 'a.example|Chat', host: 'a.example', chat: 'Chat', title: '', action: '', policy: '', site: '', onceId: 'id-1', ts: 1, ...over });
const action = (over = {}) => ({ key: 'mail.send|Chat', host: '', chat: 'Chat', title: 'Send mail', action: 'Send mail', policy: 'mail.send', site: '', onceId: 'id-2', ts: 2, ...over });

for (const [name, item, first] of [['website', site(), 'site'], ['action', action(), 'action']]) {
  test(`"Just this once" stays picked when the list is drawn again, and Allow saves no rule (${name})`, async () => {
    const page = popup([item]);
    await flush();
    assert.deepEqual(page.checked(), [first]);
    await page.pick('once');
    const before = page.cards()[0];
    await page.touch();
    assert.notEqual(page.cards()[0], before, 'the list was not drawn again');
    assert.deepEqual(page.checked(), ['once']);
    await page.press('allow');
    assert.deepEqual(plain(page.store.local.allowOnce), [`id:${item.onceId}`]);
    assert.deepEqual(plain([page.store.sync.sites, page.store.sync.actions, page.store.sync.chats]), [[], [], []]);
  });
}

test('every scope stays picked, and the last pick counts', async () => {
  const page = popup([site()]);
  await flush();
  for (const scope of ['once', 'chat', 'siteChat', 'site']) {
    await page.pick(scope);
    await page.touch();
    assert.deepEqual(page.checked(), [scope]);
  }
});

test('a pick belongs to its own card, also when the order changes', async () => {
  const page = popup([site(), action()]);
  await flush();
  assert.deepEqual([page.checked(0), page.checked(1)], [['action'], ['site']]);
  await page.pick('chat', 1);
  await page.setItems([site({ ts: 3 }), action()]);
  assert.deepEqual([page.checked(0), page.checked(1)], [['chat'], ['action']]);
});

test('a pick is back when its card was gone for one draw', async () => {
  const page = popup([site()]);
  await flush();
  await page.pick('siteChat');
  await page.setItems([]);
  await page.setItems([site()]);
  assert.deepEqual(page.checked(), ['siteChat']);
});

test('the pick follows the approval when its chat becomes known', async () => {
  const page = popup([site({ key: 'a.example|', chat: '' })]);
  await flush();
  await page.pick('once');
  await page.setItems([site()]);
  assert.deepEqual(page.checked(), ['once']);
});

test('a picked scope that is no longer offered becomes "Just this once", not the first scope', async () => {
  const page = popup([site()]);
  await flush();
  await page.pick('siteChat');
  await page.setItems([site({ key: 'a.example|', chat: '' })]);
  assert.deepEqual(page.checked(), ['once']);
});

test('cards without an approval id do not share a pick', async () => {
  const page = popup([site({ onceId: '' }), action({ onceId: '' })]);
  await flush();
  await page.pick('once', 1);
  await page.touch();
  assert.deepEqual([page.checked(0), page.checked(1)], [['action'], ['once']]);
});

test('an earlier pick on the same key does not replace the pick for this approval', async () => {
  const page = popup([site({ onceId: 'id-9', ts: 2 }), site({ key: 'a.example|', chat: '' })]);
  await flush();
  await page.pick('chat', 0);
  await page.setItems([site({ key: 'a.example|', chat: '' })]);
  await page.pick('once');
  await page.setItems([site()]);
  assert.deepEqual(page.checked(), ['once']);
  await page.press('allow');
  assert.deepEqual(plain([page.store.sync.sites, page.store.sync.chats, page.store.local.allowOnce]), [[], [], ['id:id-1']]);
});

for (const gap of [false, true]) {
  test(`another approval with the same key does not take over the pick${gap ? ', also after an empty list' : ''}`, async () => {
    const page = popup([action()]);
    await flush();
    await page.pick('chat');
    if (gap) await page.setItems([]);
    await page.setItems([action({ onceId: 'id-3', title: 'Send mail to all' })]);
    assert.deepEqual(page.checked(), ['once']);
  });
}

for (const [name, before, after] of [
  ['id and key appear together', action({ key: 'Send mail|Chat', policy: '', onceId: '' }), action()],
  ['id and chat appear together', site({ key: 'a.example|', chat: '', onceId: '' }), site()],
  ['id and key are lost together', action(), action({ key: 'Send mail|Chat', policy: '', onceId: '' })],
]) {
  test(`"Just this once" is not lost when ${name}`, async () => {
    const page = popup([before]);
    await flush();
    await page.pick('once');
    await page.setItems([after]);
    assert.deepEqual(page.checked(), ['once']);
  });
}

for (const act of ['allow', 'dismiss']) {
  test(`after ${act} on a picked card, the others still start on the first scope`, async () => {
    const page = popup([site(), action()]);
    await flush();
    await page.pick('siteChat', 1);
    await page.press(act, 1);
    assert.deepEqual(page.cards().length, 1);
    assert.deepEqual(page.checked(), ['action']);
  });
}
