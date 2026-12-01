'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AAM = require('../shared.js');
const AAT = require('../trust.js');
const AAS = require('../settings.js');

// background.js logs refused changes; the tests check the replies instead
console.error = () => {};

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const EN_MESSAGES = JSON.parse(read('_locales/en/messages.json'));
const POLICY = 'connector.example.post.create';
const UPLOAD = 'connector.browser.page.upload';
// No muse website policy type is known yet; trust.test.js stands one in the same way
const SITE = 'connector.example.site.open';
if (!AAT.SITE_POLICIES.includes(SITE)) AAT.SITE_POLICIES.push(SITE);

const site = (host, extra = {}) => ({ id: `s-${host}`, host, sub: false, chats: [], on: true, ...extra });
const action = (title, extra = {}) => ({ id: `a-${title}`, title, chats: [], on: true, ...extra });
const chat = (name, extra = {}) => ({ id: `c-${name}`, name, on: true, ...extra });

// Settings as 1.5.0 stored them: every key, rules with and without subdomains, chat limits, policy and upload site
const STORED_150 = {
  enabled: true, mode: 'trusted', preferAlways: true, openBackground: false, includeActions: true, lang: 'zh_TW',
  sites: [
    site('a.example', { chats: ['Chat B'] }),
    site('c.example', { sub: true, chats: ['Chat B'], on: false }),
    site('www.d.example'),
    site('e.example', { sub: true }),
  ],
  chats: [chat('Chat A'), chat('Chat C', { on: false })],
  actions: [
    action('Post to Example', { policy: POLICY }),
    action('Send a message'),
    action('Upload a file', { policy: UPLOAD, site: 'jobs.example', sub: true, chats: ['Chat B'] }),
    action('Old title', { chats: ['Chat B'], on: false }),
  ],
};

// chrome.storage.sync stand-in. delay makes get and set take that many ms, so unqueued writers interleave
function fakeSync(initial = STORED_150, delay = 0) {
  const data = structuredClone(initial);
  const writes = [];
  const wait = () => (delay ? new Promise(resolve => setTimeout(resolve, delay)) : Promise.resolve());
  return {
    data,
    writes,
    async get(defaults) {
      const out = structuredClone(Object.fromEntries(Object.keys(defaults).map(k => [k, k in data ? data[k] : defaults[k]])));
      await wait();
      return out;
    },
    async set(values) {
      await wait();
      writes.push(Object.keys(values).sort());
      Object.assign(data, structuredClone(values));
    },
  };
}

// chrome.runtime as pages see it, delivering to background.js's handler for the given storage
function runtimeFor(storage, { delay = () => 0 } = {}) {
  const handle = AAS.handler(AAS.queue(storage));
  const sent = [];
  const send = msg => new Promise(resolve => {
    sent.push(msg);
    setTimeout(() => { if (!handle(structuredClone(msg), {}, resolve)) resolve(undefined); }, delay());
  });
  return { send, sent };
}

// Ids of rules the fixture didn't have are random; compare them as one placeholder
function maskNewIds(settings, start) {
  const known = new Set(['sites', 'chats', 'actions'].flatMap(k => start[k].map(r => r.id)));
  const out = structuredClone(settings);
  for (const key of ['sites', 'chats', 'actions']) out[key] = out[key].map(r => (known.has(r.id) ? r : { ...r, id: 'NEW' }));
  return out;
}

const siteEntry = (host, chatName) => {
  const e = { ts: 1, host, chat: chatName, title: `Access ${host}`, action: '', policy: SITE, approvalHost: host, approvalId: `appr-${host}`, mixed: false, site: '', result: 'handled' };
  return { ...e, key: AAM.cardKey(e) };
};

// Each change as the pages now send it, next to what 1.5.0's page code wrote for it (copied from main's options.js, popup.js
// and content.js), starting from the same stored settings
const PARITY = {
  'popup Waiting list: new site': [{ op: 'addSiteRule', host: 'n.example', chat: '' }, s => ({ sites: AAM.addSiteRule(s.sites, 'n.example', { chat: '' }) })],
  'popup Waiting list: site limited to other chats gains this chat': [{ op: 'addSiteRule', host: 'a.example', chat: 'Chat A' }, s => ({ sites: AAM.addSiteRule(s.sites, 'a.example', { chat: 'Chat A' }) })],
  'popup Waiting list: disabled site rule comes back for any chat': [{ op: 'addSiteRule', host: 'c.example', chat: '' }, s => ({ sites: AAM.addSiteRule(s.sites, 'c.example', { chat: '' }) })],
  'popup Waiting list: www host merges into the bare rule': [{ op: 'addSiteRule', host: 'd.example', chat: 'Chat A' }, s => ({ sites: AAM.addSiteRule(s.sites, 'd.example', { chat: 'Chat A' }) })],
  'popup site form: subdomain rule': [{ op: 'addSiteRule', host: 'a.example', sub: true }, s => ({ sites: AAM.addSiteRule(s.sites, 'a.example', { sub: true }) })],
  'popup site form: new host without subdomains': [{ op: 'addSiteRule', host: 'f.example', sub: false }, s => ({ sites: AAM.addSiteRule(s.sites, 'f.example', { sub: false }) })],
  'popup Waiting list: new action with policy': [
    { op: 'addActionRule', title: 'Create a post', chat: 'Chat A', policy: 'connector.example.other', site: '' },
    s => ({ actions: AAM.addActionRule(s.actions, 'Create a post', { chat: 'Chat A', policy: 'connector.example.other', site: '' }) }),
  ],
  'popup Waiting list: action merges by policy': [
    { op: 'addActionRule', title: 'Post (batch)', chat: '', policy: POLICY, site: '' },
    s => ({ actions: AAM.addActionRule(s.actions, 'Post (batch)', { chat: '', policy: POLICY, site: '' }) }),
  ],
  'popup Waiting list: upload rule limited to other chats': [
    { op: 'addActionRule', title: 'Upload a file', chat: 'Chat A', policy: UPLOAD, site: 'jobs.example' },
    s => ({ actions: AAM.addActionRule(s.actions, 'Upload a file', { chat: 'Chat A', policy: UPLOAD, site: 'jobs.example' }) }),
  ],
  'popup Waiting list: disabled title-only action': [
    { op: 'addActionRule', title: 'Old title', chat: '', policy: '', site: '' },
    s => ({ actions: AAM.addActionRule(s.actions, 'Old title', { chat: '', policy: '', site: '' }) }),
  ],
  'chat rule: new': [{ op: 'addChatRule', name: 'Chat N' }, s => ({ chats: AAM.addChatRule(s.chats, 'Chat N') })],
  'chat rule: disabled one turned on': [{ op: 'addChatRule', name: 'Chat C' }, s => ({ chats: AAM.addChatRule(s.chats, 'Chat C') })],
  'options new-site form: new host': [
    { op: 'setSiteRule', id: 'picked-id', host: 'g.example', sub: true, chats: ['Chat A'] },
    s => ({ sites: [...s.sites, { id: 'picked-id', host: 'g.example', sub: true, chats: ['Chat A'], on: true }] }),
  ],
  'options new-site form: existing host keeps its id and subdomains': [
    { op: 'setSiteRule', id: 'picked-id', host: 'www.c.example', sub: false, chats: [] },
    s => {
      const existing = s.sites.find(x => AAM.hostMatches({ host: x.host, sub: false }, 'www.c.example'));
      const rule = { id: existing.id, host: 'www.c.example', sub: false || !!existing?.sub, chats: [], on: true };
      return { sites: s.sites.map(x => (x.id === existing.id ? rule : x)) };
    },
  ],
  'options site toggle': [{ op: 'update', list: 'sites', id: 's-a.example', fields: { on: false } }, s => ({ sites: s.sites.map(x => (x.id === 's-a.example' ? { ...x, on: false } : x)) })],
  'options site host edit': [{ op: 'update', list: 'sites', id: 's-e.example', fields: { host: 'h.example' } }, s => ({ sites: s.sites.map(x => (x.id === 's-e.example' ? { ...x, host: 'h.example' } : x)) })],
  'options site subdomains': [{ op: 'update', list: 'sites', id: 's-a.example', fields: { sub: true } }, s => ({ sites: s.sites.map(x => (x.id === 's-a.example' ? { ...x, sub: true } : x)) })],
  'options site chats': [{ op: 'update', list: 'sites', id: 's-c.example', fields: { chats: [] } }, s => ({ sites: s.sites.map(x => (x.id === 's-c.example' ? { ...x, chats: [] } : x)) })],
  'options chat toggle': [{ op: 'update', list: 'chats', id: 'c-Chat C', fields: { on: true } }, s => ({ chats: s.chats.map(c => (c.id === 'c-Chat C' ? { ...c, on: true } : c)) })],
  'options action toggle': [{ op: 'update', list: 'actions', id: 'a-Old title', fields: { on: true } }, s => ({ actions: s.actions.map(a => (a.id === 'a-Old title' ? { ...a, on: true } : a)) })],
  'options upload site and subdomains': [
    { op: 'update', list: 'actions', id: 'a-Upload a file', fields: { site: 'myjobs.example' } },
    s => ({ actions: s.actions.map(a => (a.id === 'a-Upload a file' ? { ...a, site: 'myjobs.example' } : a)) }),
  ],
  'options action chats': [{ op: 'update', list: 'actions', id: 'a-Send a message', fields: { chats: ['Chat A'] } }, s => ({ actions: s.actions.map(a => (a.id === 'a-Send a message' ? { ...a, chats: ['Chat A'] } : a)) })],
  'remove site': [{ op: 'remove', list: 'sites', id: 's-c.example' }, s => ({ sites: s.sites.filter(x => x.id !== 's-c.example') })],
  'remove chat': [{ op: 'remove', list: 'chats', id: 'c-Chat A' }, s => ({ chats: s.chats.filter(c => c.id !== 'c-Chat A') })],
  'remove action': [{ op: 'remove', list: 'actions', id: 'a-Post to Example' }, s => ({ actions: s.actions.filter(a => a.id !== 'a-Post to Example') })],
  'content.js policy link': [
    { op: 'linkActionPolicy', title: 'Old title', policy: 'connector.example.old' },
    s => ({ actions: s.actions.map(a => (a.title === 'Old title' && !a.policy ? { ...a, policy: 'connector.example.old' } : a)) }),
  ],
  'content.js policy link leaves a rule that has one': [
    { op: 'linkActionPolicy', title: 'Post to Example', policy: 'connector.example.other' },
    s => ({ actions: s.actions.map(a => (a.title === 'Post to Example' && !a.policy ? { ...a, policy: 'connector.example.other' } : a)) }),
  ],
  'mode and toggles': [{ op: 'set', values: { mode: 'all', includeActions: false } }, () => ({ mode: 'all', includeActions: false })],
  'language': [{ op: 'set', values: { lang: 'ja' } }, () => ({ lang: 'ja' })],
  'import replaces everything': [
    { op: 'import', settings: AAM.sanitizeSettings({ mode: 'all', sites: [{ id: 'i1', host: 'https://Import.example/x' }], actions: [{ title: 'T', policy: POLICY }] }) },
    () => AAM.sanitizeSettings({ mode: 'all', sites: [{ id: 'i1', host: 'https://Import.example/x' }], actions: [{ title: 'T', policy: POLICY }] }),
  ],
  'Trust on a recent-activity row': [
    { op: 'trust', entry: siteEntry('t.example', 'Chat Z'), scope: 'only' },
    s => AAT.planTrust(s, siteEntry('t.example', 'Chat Z'), 'only').patch,
  ],
};

for (const [name, [change, wrote150]] of Object.entries(PARITY)) {
  test(`parity: ${name}`, async () => {
    const storage = fakeSync();
    const { send } = runtimeFor(storage);
    await AAM.updateSettings(change, { send });
    const patch = wrote150(structuredClone(STORED_150));
    assert.deepEqual(maskNewIds(storage.data, STORED_150), maskNewIds({ ...structuredClone(STORED_150), ...patch }, STORED_150));
    // The same keys are written, so storage.onChanged fires for the same keys as before
    assert.deepEqual(storage.writes, [Object.keys(patch).sort()]);
  });
}

test('every change is safe to apply twice, as a retry may do', async () => {
  for (const [name, [change]] of Object.entries(PARITY)) {
    if (change.op === 'trust') continue;
    const storage = fakeSync();
    const { send } = runtimeFor(storage);
    await AAM.updateSettings(change, { send });
    const once = structuredClone(storage.data);
    await AAM.updateSettings(change, { send });
    assert.deepEqual(storage.data, once, name);
  }
});

test('replies carry the id the options page selects', async () => {
  const storage = fakeSync();
  const { send } = runtimeFor(storage);
  assert.equal(await AAM.updateSettings({ op: 'addChatRule', name: 'Chat C' }, { send }), 'c-Chat C');
  const id = await AAM.updateSettings({ op: 'addChatRule', name: 'Chat N' }, { send });
  assert.equal(storage.data.chats.find(c => c.name === 'Chat N').id, id);
  assert.equal(await AAM.updateSettings({ op: 'setSiteRule', id: 'picked', host: 'c.example', sub: false, chats: [] }, { send }), 's-c.example');
  assert.equal(await AAM.updateSettings({ op: 'setSiteRule', id: 'picked', host: 'z.example', sub: false, chats: [] }, { send }), 'picked');
});

test('a page can not write a whole list or a field outside the rule shape', async () => {
  const storage = fakeSync();
  const { send } = runtimeFor(storage);
  const fast = { send, timeoutMs: 200, retryMs: 1 };
  await assert.rejects(AAM.updateSettings({ op: 'set', values: { sites: [] } }, fast), /sites can't be set/);
  await assert.rejects(AAM.updateSettings({ op: 'update', list: 'sites', id: 's-a.example', fields: { id: 'x' } }, fast), /id can't be set/);
  await assert.rejects(AAM.updateSettings({ op: 'update', list: 'log', id: 'x', fields: { on: true } }, fast), /unknown list/);
  await assert.rejects(AAM.updateSettings({ op: 'addSiteRule', host: '' }, fast), /host must be/);
  await assert.rejects(AAM.updateSettings({ op: 'whatever' }, fast), /unknown op/);
  assert.deepEqual(storage.writes, []);
  // A failed change doesn't block the ones queued after it
  await AAM.updateSettings({ op: 'set', values: { enabled: false } }, { send });
  assert.equal(storage.data.enabled, false);
});

test('without the queue, two overlapping writers of one list drop a change', async () => {
  const storage = fakeSync(STORED_150, 5);
  await Promise.all([
    AAS.apply(storage, { op: 'update', list: 'sites', id: 's-a.example', fields: { on: false } }),
    AAS.apply(storage, { op: 'update', list: 'sites', id: 's-e.example', fields: { on: false } }),
  ]);
  assert.equal(storage.data.sites.filter(s => !s.on).length, 2, 'only c.example and one of the two toggles');
});

test('two pages changing different rules of the same list at overlapping times both survive', async () => {
  const storage = fakeSync(STORED_150, 5);
  const { send } = runtimeFor(storage, { delay: () => Math.floor(Math.random() * 4) });
  const options = change => AAM.updateSettings(change, { send });
  const popup = change => AAM.updateSettings(change, { send });
  await Promise.all([
    options({ op: 'update', list: 'sites', id: 's-a.example', fields: { on: false } }),
    popup({ op: 'update', list: 'sites', id: 's-e.example', fields: { on: false } }),
    options({ op: 'update', list: 'actions', id: 'a-Send a message', fields: { chats: ['Chat A'] } }),
    popup({ op: 'remove', list: 'actions', id: 'a-Old title' }),
  ]);
  assert.deepEqual(storage.data.sites.map(s => [s.host, s.on]), [['a.example', false], ['c.example', false], ['www.d.example', true], ['e.example', false]]);
  assert.deepEqual(storage.data.actions.map(a => [a.title, a.chats]), [['Post to Example', []], ['Send a message', ['Chat A']], ['Upload a file', ['Chat B']]]);
});

test("one page's toggle and another page's add both survive, with content.js linking a policy meanwhile", async () => {
  const storage = fakeSync(STORED_150, 5);
  const { send } = runtimeFor(storage, { delay: () => Math.floor(Math.random() * 4) });
  await Promise.all([
    AAM.updateSettings({ op: 'update', list: 'sites', id: 's-a.example', fields: { on: false } }, { send }),
    AAM.updateSettings({ op: 'addSiteRule', host: 'n.example', chat: 'Chat A' }, { send }),
    AAM.updateSettings({ op: 'trust', entry: siteEntry('t.example', 'Chat Z'), scope: 'any' }, { send }),
    AAM.updateSettings({ op: 'update', list: 'actions', id: 'a-Old title', fields: { on: true } }, { send }),
    AAM.updateSettings({ op: 'linkActionPolicy', title: 'Send a message', policy: 'connector.example.send' }, { send }),
    AAM.updateSettings({ op: 'addChatRule', name: 'Chat N' }, { send }),
    AAM.updateSettings({ op: 'update', list: 'chats', id: 'c-Chat A', fields: { on: false } }, { send }),
  ]);
  const sites = Object.fromEntries(storage.data.sites.map(s => [s.host, s]));
  assert.equal(sites['a.example'].on, false);
  assert.deepEqual(sites['n.example'].chats, ['Chat A']);
  assert.equal(sites['t.example'].on, true);
  const actions = Object.fromEntries(storage.data.actions.map(a => [a.title, a]));
  assert.equal(actions['Old title'].on, true);
  assert.equal(actions['Send a message'].policy, 'connector.example.send');
  assert.deepEqual(storage.data.chats.map(c => [c.name, c.on]), [['Chat A', false], ['Chat C', false], ['Chat N', true]]);
});

test('no reply: one retry, then the change is rejected', async () => {
  let calls = 0;
  const send = () => { calls++; return new Promise(() => {}); };
  await assert.rejects(AAM.updateSettings({ op: 'set', values: { enabled: false } }, { send, timeoutMs: 20, retryMs: 5 }), /timed out/);
  assert.equal(calls, 2);
});

test('no receiver (worker restarting): one retry, then rejected', async () => {
  let calls = 0;
  const send = () => { calls++; throw new Error('Could not establish connection. Receiving end does not exist.'); };
  await assert.rejects(AAM.updateSettings({ op: 'set', values: { enabled: false } }, { send, timeoutMs: 20, retryMs: 5 }), /Receiving end/);
  assert.equal(calls, 2);
  let empty = 0;
  await assert.rejects(AAM.updateSettings({ op: 'set', values: { enabled: false } }, { send: async () => { empty++; }, timeoutMs: 20, retryMs: 5 }), /no reply/);
  assert.equal(empty, 2);
});

test('a reply to the retry succeeds, and a late first attempt applies the same change again harmlessly', async () => {
  const storage = fakeSync();
  const { send } = runtimeFor(storage);
  let calls = 0;
  let late = null;
  const flaky = msg => {
    calls++;
    if (calls === 1) {
      late = new Promise(resolve => setTimeout(() => resolve(send(msg)), 40));
      return new Promise(() => {});
    }
    return send(msg);
  };
  const result = await AAM.updateSettings({ op: 'addChatRule', name: 'Chat N' }, { send: flaky, timeoutMs: 20, retryMs: 5 });
  assert.equal(calls, 2);
  assert.equal(storage.data.chats.find(c => c.name === 'Chat N').id, result);
  await late;
  assert.equal(storage.data.chats.filter(c => c.name === 'Chat N').length, 1);
});

test('settings written by 1.5.0 read back identically and untouched rules keep their exact shape', async () => {
  const storage = fakeSync();
  assert.deepEqual(await storage.get(AAM.SETTINGS_DEFAULTS), STORED_150);
  const { send } = runtimeFor(storage);
  await AAM.updateSettings({ op: 'update', list: 'sites', id: 's-a.example', fields: { on: false } }, { send });
  await AAM.updateSettings({ op: 'set', values: { mode: 'all' } }, { send });
  const json = rules => rules.map(r => JSON.stringify(r));
  assert.deepEqual(json(storage.data.sites.slice(1)), json(STORED_150.sites.slice(1)));
  assert.equal(JSON.stringify(storage.data.sites[0]), JSON.stringify({ ...STORED_150.sites[0], on: false }));
  assert.deepEqual(json(storage.data.actions), json(STORED_150.actions));
  assert.deepEqual(Object.keys(storage.data).sort(), Object.keys(STORED_150).sort());
});

test('export then import through the queue round-trips the stored settings', async () => {
  // options.js exportSettings and importSettings
  const exported = JSON.stringify({ app: 'auto-approve-for-muse', version: '1.5.0', exportedAt: '2026-01-01T00:00:00.000Z', settings: structuredClone(STORED_150) }, null, 2);
  const target = fakeSync(AAM.SETTINGS_DEFAULTS);
  const toTarget = runtimeFor(target);
  const data = JSON.parse(exported);
  await AAM.updateSettings({ op: 'import', settings: AAM.sanitizeSettings(data.settings || data) }, { send: toTarget.send });
  assert.deepEqual(target.data, STORED_150);
});

// popup.js on a fake DOM, with shared.js and trust.js loaded in its context; sendMessage decides what the background does
function popupEnv(sendMessage) {
  const elements = new Map();
  const stub = id => {
    const listeners = {};
    return {
      id, hidden: false, checked: false, value: '', textContent: '', href: '', dataset: {}, classList: { toggle() {} },
      append() {}, replaceChildren() {}, querySelector: () => stub('inner'),
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      trigger(type, e = { preventDefault() {} }) { return Promise.all((listeners[type] || []).map(fn => fn(e))); },
    };
  };
  const getEl = sel => {
    if (!elements.has(sel)) elements.set(sel, stub(sel));
    return elements.get(sel);
  };
  const sync = fakeSync();
  let pageWrites = 0;
  const area = data => ({
    async get(defaults) { return structuredClone(Object.fromEntries(Object.keys(defaults).map(k => [k, k in data ? data[k] : defaults[k]]))); },
    async set() { pageWrites++; },
  });
  const I18N = { code: 'en', load: async () => {}, t: key => EN_MESSAGES[key]?.message ?? key, apply() {}, ago: () => '', clock: () => '' };
  const ctx = {
    I18N, URL, URLSearchParams, setTimeout, clearTimeout, console: { error() {}, info() {} },
    document: { querySelector: getEl, querySelectorAll: () => [], createElement: tag => stub(tag) },
    window: { close() {} },
    chrome: {
      runtime: { getManifest: () => ({ version: '0' }), openOptionsPage() {}, sendMessage: msg => sendMessage(msg, sync) },
      i18n: { getUILanguage: () => 'en' },
      tabs: { create() {} },
      storage: {
        sync: { get: d => sync.get(d), async set() { pageWrites++; } },
        local: area(structuredClone(AAM.LOCAL_DEFAULTS)),
        session: area({ pendingByTab: {} }),
        onChanged: { addListener() {} },
      },
    },
  };
  vm.createContext(ctx);
  for (const file of ['shared.js', 'trust.js', 'popup.js']) vm.runInContext(read(file), ctx);
  return { getEl, sync, pageWrites: () => pageWrites };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('popup: when the background never takes the change, the error shows, the page writes nothing and shows the stored state', async () => {
  let calls = 0;
  const env = popupEnv(() => { calls++; return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')); });
  await settle();
  env.getEl('#site-input').value = 'new.example';
  await env.getEl('#site-form').trigger('submit');
  assert.equal(calls, 2);
  assert.equal(env.getEl('#save-error').hidden, false);
  assert.equal(env.getEl('#site-input').value, 'new.example', 'the typed site stays for another try');
  assert.equal(env.pageWrites(), 0);
  assert.deepEqual(env.sync.data, STORED_150);
  // The switch the user flipped goes back to the stored value
  env.getEl('#enabled').checked = false;
  await env.getEl('#enabled').trigger('change', { target: env.getEl('#enabled') });
  assert.equal(env.getEl('#enabled').checked, true);
  assert.equal(env.sync.data.enabled, true);
});

test('popup: a change that succeeds on the retry is saved by the background and clears the error', async () => {
  let calls = 0;
  let handle = null;
  const env = popupEnv((msg, sync) => {
    calls++;
    // Both tries of the first submit and the first try of the second fail
    if (calls <= 3) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    handle ||= AAS.handler(AAS.queue(sync));
    return new Promise(resolve => handle(structuredClone(msg), {}, resolve));
  });
  await settle();
  env.getEl('#site-input').value = 'fail.example';
  await env.getEl('#site-form').trigger('submit');
  assert.equal(env.getEl('#save-error').hidden, false);
  env.getEl('#site-input').value = 'https://New.example/path';
  await env.getEl('#site-form').trigger('submit');
  assert.equal(calls, 4);
  assert.equal(env.getEl('#save-error').hidden, true);
  assert.equal(env.getEl('#site-input').value, '');
  assert.ok(env.sync.data.sites.some(s => s.host === 'new.example' && s.on));
  assert.ok(!env.sync.data.sites.some(s => s.host === 'fail.example'));
  assert.equal(env.pageWrites(), 0);
});
