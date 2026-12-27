'use strict';

// Trust on activity rows saves exactly what the Waiting list saves for the same card and scope. popup.js and options.js
// run in a vm against a small fake DOM, so both the Waiting list and the row buttons are driven through the page code
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../shared.js');
const AAG = require('../guard.js');
const AAT = require('../trust.js');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const EN = JSON.parse(read('_locales/en/messages.json'));
// 1.5.0 main, for the Waiting list and isTrusted as they were before this change
const MAIN_COMMIT = 'c0b8149';
function mainFile(file) {
  try {
    return execFileSync('git', ['show', `${MAIN_COMMIT}:${file}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}
const NO_MAIN = !mainFile('popup.js') && `${MAIN_COMMIT} is not in this clone`;

const POST = 'connector.example.post.create';
const UPLOAD = 'connector.browser.page.upload';
const SITE = 'connector.example.site.open';
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const plain = value => JSON.parse(JSON.stringify(value));

// The Waiting-list input content.js freezes on a card's waiting row (ruleInput in content.js)
const inputOf = c => ({ key: AAM.cardKey(c), host: c.host || '', chat: c.chat || '', action: c.action || '', policy: c.policy || '', site: c.site || '' });

// A card as content.js reads it, and the two records it leaves: the Waiting-list item (pendingItem) and the log row
// (recordWaitingChanges) with its frozen input. muse's policy is kept on the row for website cards too, where parseCard
// drops it
function card(kind, chat, extra = {}) {
  const from = chat ? ` This task is from ${chat}.` : '';
  const [text, policy, site] = {
    website: [`Access shop.a.example?${from}`, SITE, ''],
    action: [`Post to Example?${from}`, POST, ''],
    upload: [`Upload a file to files.b.example?${from}`, UPLOAD, 'files.b.example'],
  }[kind];
  const c = { ...AAM.parseCard(text, '', policy, site), approvalId: `appr-test-${kind}`, approvalPolicy: policy, approvalHost: '', purchase: false, mixed: false };
  const key = AAM.cardKey(c);
  const item = { key, host: c.host, chat: c.chat, title: c.title, action: c.action, policy: c.policy, site: c.site, approvalId: c.approvalId, approvalPolicy: policy, approvalHost: '', purchase: false, mixed: false, ts: 1000 };
  const row = { ts: 1000, key, host: c.host, chat: c.chat, title: c.title, action: c.action, approvalId: c.approvalId, policy, approvalHost: '', purchase: false, mixed: false, site: c.site, result: 'handled', waitingInput: inputOf(item), ...extra };
  return { item, row };
}

const KINDS = ['website', 'action', 'upload'];
const CHATS = ['Chat A', ''];
const rule = (id, extra) => ({ id, chats: [], on: true, ...extra });
// Starting settings none of which covers Chat A or an unknown chat
const START = {
  none: {},
  disabled: {
    sites: [rule('s1', { host: 'shop.a.example', sub: false, on: false })],
    actions: [rule('a1', { title: 'Post to Example', policy: POST, on: false }), rule('a2', { title: 'Upload a file to files.b.example', policy: UPLOAD, site: 'files.b.example', on: false })],
  },
  otherChats: {
    sites: [rule('s1', { host: 'shop.a.example', sub: false, chats: ['Chat B'] })],
    actions: [rule('a1', { title: 'Post to Example', policy: POST, chats: ['Chat B'] }), rule('a2', { title: 'Upload a file to files.b.example', policy: UPLOAD, site: 'files.b.example', chats: ['Chat B'] })],
  },
  subdomain: {
    sites: [rule('s1', { host: 'a.example', sub: true, chats: ['Chat B'] }), rule('s2', { host: 'www.shop.a.example', sub: true, on: false })],
    actions: [rule('a2', { title: 'Upload', policy: UPLOAD, site: 'b.example', sub: true, chats: ['Chat B'] })],
  },
  policyRule: {
    sites: [rule('s1', { host: 'b.example', sub: false })],
    actions: [rule('a1', { title: 'Old post title', policy: POST, chats: ['Chat B'] }), rule('a2', { title: 'Old upload title', policy: UPLOAD, site: 'files.b.example', chats: ['Chat B'] }), rule('a3', { title: 'Post to Example', chats: [], on: false })],
  },
};
const settingsWith = (patch = {}) => ({ ...structuredClone(AAM.SETTINGS_DEFAULTS), ...structuredClone(patch) });
const waitingScope = (row, pick) => (row.host ? (pick === 'only' ? 'siteChat' : 'site') : (pick === 'only' ? 'actionChat' : 'action'));

// What Trust on an action or upload row saves: a rule with no title, for the row's permission type (and upload site) in
// the picked chats. With none of these to merge into, every START fixture just gains it
const permissionRule = (row, pick, id = 'NEW') => ({
  id, title: '', policy: row.waitingInput.policy, ...(row.waitingInput.site && { site: row.waitingInput.site }),
  chats: pick === 'only' ? [row.chat] : [], on: true,
});

// Rule ids made by the click are random; any id not in the starting settings reads as NEW
function normalize(patch, start) {
  const known = new Set([...(start.sites || []), ...(start.actions || []), ...(start.chats || [])].map(r => r.id));
  const out = plain(patch);
  for (const list of ['sites', 'actions', 'chats']) for (const r of out[list] || []) if (!known.has(r.id)) r.id = 'NEW';
  return out;
}

// A DOM element with children, listeners and click(); anything popup.js or options.js reads that the tests don't care about
// is a no-op
function fakeElement(tag = 'div') {
  const el = {
    tag, children: [], listeners: {}, dataset: {}, style: {}, hidden: false, checked: false, value: '', textContent: '', className: '', title: '', href: '', innerHTML: '',
    classList: { toggle() {}, remove() {}, add() {}, contains: () => false },
    append(...nodes) { this.children.push(...nodes.filter(n => n !== null && n !== undefined)); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { return Promise.all((this.listeners.click || []).map(fn => fn({ preventDefault() {}, stopPropagation() {}, target: this }))); },
    contains: () => false,
    querySelector: () => fakeElement(),
    querySelectorAll: () => [],
    closest: () => null,
    setAttribute() {},
    getAttribute: () => null,
  };
  return el;
}
const walk = el => [el, ...(el.children || []).flatMap(c => (typeof c === 'object' ? walk(c) : []))];
const buttonsIn = (el, text) => walk(el).filter(e => e.tag === 'button' && e.textContent === text);

// Loads a page (popup.js or options.js) with the given sources; sync.set calls are recorded and fire onChanged, as Chrome does
function pageEnv({ page = 'popup.js', sources = null, sync = {}, log = [], local = {}, messages = EN } = {}) {
  const elements = new Map();
  const $ = sel => {
    if (!elements.has(sel)) elements.set(sel, fakeElement());
    return elements.get(sel);
  };
  const store = { sync: { ...structuredClone(AAM.SETTINGS_DEFAULTS), ...structuredClone(sync) }, local: { ...structuredClone(AAM.LOCAL_DEFAULTS), ...structuredClone(local), log: structuredClone(log) }, session: { pendingByTab: {} } };
  const writes = [];
  const changed = [];
  const area = name => ({
    get(defaults) {
      if (defaults === null) return Promise.resolve(structuredClone(store[name]));
      return Promise.resolve(structuredClone({ ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(k => k in store[name]).map(k => [k, store[name][k]])) }));
    },
    set(values) {
      if (name === 'sync') writes.push(plain(values));
      Object.assign(store[name], structuredClone(values));
      setImmediate(() => changed.forEach(fn => fn({}, name)));
      return Promise.resolve();
    },
  });
  const I18N = {
    code: 'en', LANGUAGES: [{ code: 'en', label: 'English' }],
    load: () => Promise.resolve(),
    t(key, ...subs) {
      let text = messages[key]?.message ?? key;
      subs.forEach((sub, i) => { text = text.split(`$${i + 1}`).join(String(sub)); });
      return text;
    },
    apply() {}, ago: () => 'just now', clock: () => '12:00',
  };
  const document = {
    querySelector: $, querySelectorAll: () => [], createElement: tag => fakeElement(tag), addEventListener() {}, activeElement: null,
  };
  const ctx = {
    I18N, document, URLSearchParams, URL, Blob: class {}, confirm: () => true, setTimeout, clearTimeout,
    location: { hash: '#log', reload() {} },
    window: { close() {}, addEventListener() {} },
    chrome: {
      runtime: { getManifest: () => ({ version: '1.5.0' }), openOptionsPage() {} },
      i18n: { getUILanguage: () => 'en-US' },
      tabs: { create() {} },
      storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: { addListener: fn => changed.push(fn) } },
    },
  };
  vm.createContext(ctx);
  const files = sources || [read('shared.js'), read('trust.js'), read(page)];
  for (const source of files) vm.runInContext(source, ctx);
  const logList = page === 'popup.js' ? '#log-list' : '#log-rows';
  return {
    ctx, store, writes, $,
    run: code => vm.runInContext(code, ctx),
    settings: () => plain(vm.runInContext('settings', ctx)),
    rows: () => $(logList),
  };
}

const HEAD_POPUP = () => [read('shared.js'), read('trust.js'), read('popup.js')];
const MAIN_POPUP = () => [mainFile('shared.js'), mainFile('trust.js'), mainFile('popup.js')];

// The patch the Waiting list writes for item and scope
async function waitingPatch(start, item, scope, sources = HEAD_POPUP()) {
  const env = pageEnv({ sources, sync: start });
  await flush();
  await env.run('allowPending')(structuredClone(item), scope);
  await flush();
  return { writes: env.writes, local: plain(env.store.local) };
}

// The patch Trust on the row writes: click Trust, then the scope button, on the page's own rendered rows
async function activityClick(env, row, pick) {
  const [trust] = buttonsIn(env.rows(), 'Trust');
  assert.ok(trust, `no Trust button for ${row.key}`);
  await trust.click();
  const label = pick === 'only' ? `Only ${row.chat}` : 'Any chat';
  const [scope] = buttonsIn(env.rows(), label);
  assert.ok(scope, `no ${label} button for ${row.key}`);
  await scope.click();
  await flush();
}

async function activityPatch(start, row, pick, page = 'popup.js') {
  const env = pageEnv({ page, sync: start, log: [row] });
  await flush();
  await activityClick(env, row, pick);
  return env.writes;
}

test('the patch from Trust on a website row equals the Waiting list\'s for the same card and scope, in the popup and Settings', async () => {
  let compared = 0;
  for (const kind of ['website']) {
    for (const chat of CHATS) {
      for (const [name, start] of Object.entries(START)) {
        const { item, row } = card(kind, chat);
        assert.ok(AAT.offers(settingsWith(start), [row]).has(row), `${kind} ${chat} ${name} offers Trust`);
        for (const pick of AAT.picks(row)) {
          const what = `${kind} "${chat}" ${name} ${pick}`;
          const waiting = (await waitingPatch(start, item, waitingScope(row, pick))).writes;
          assert.equal(waiting.length, 1, what);
          for (const page of ['popup.js', 'options.js']) {
            const activity = await activityPatch(start, row, pick, page);
            assert.equal(activity.length, 1, `${what} ${page}`);
            assert.deepEqual(normalize(activity[0], start), normalize(waiting[0], start), `${what} ${page}`);
          }
          compared++;
        }
      }
    }
  }
  assert.equal(compared, Object.keys(START).length * 3);
});

test('Trust on an action or upload row saves the permission-type rule and leaves every other rule as it was, in the popup and Settings', async () => {
  let compared = 0;
  for (const kind of ['action', 'upload']) {
    for (const chat of CHATS) {
      for (const [name, start] of Object.entries(START)) {
        const { row } = card(kind, chat);
        assert.ok(AAT.offers(settingsWith(start), [row]).has(row), `${kind} ${chat} ${name} offers Trust`);
        for (const pick of AAT.picks(row)) {
          const what = `${kind} "${chat}" ${name} ${pick}`;
          const expected = { actions: [...(start.actions || []), permissionRule(row, pick)] };
          for (const page of ['popup.js', 'options.js']) {
            const activity = await activityPatch(start, row, pick, page);
            assert.equal(activity.length, 1, `${what} ${page}`);
            assert.deepEqual(normalize(activity[0], start), expected, `${what} ${page}`);
          }
          compared++;
        }
      }
    }
  }
  assert.equal(compared, 2 * Object.keys(START).length * 3);
});

test('the pure plan matches what the pages write', () => {
  for (const kind of KINDS) {
    for (const [name, start] of Object.entries(START)) {
      const { item, row } = card(kind, 'Chat A');
      for (const pick of ['any', 'only']) {
        const plan = AAT.trustPlan(settingsWith(start), row, pick);
        const expected = kind === 'website'
          ? AAM.ruleChange(settingsWith(start), item, waitingScope(row, pick))
          : { actions: AAM.addActionRule(start.actions || [], '', { chat: pick === 'only' ? 'Chat A' : '', policy: item.policy, site: item.site }) };
        assert.deepEqual(normalize(plan.patch, start), normalize(expected, start), `${kind} ${name} ${pick}`);
      }
    }
  }
});

test('"Just this once" saves the approval id, or the key without one, and keeps only the newest entries', async () => {
  const { item } = card('website', 'Chat A');
  const save = async (allowOnce, patch) => {
    const env = pageEnv({ sources: HEAD_POPUP(), local: { allowOnce } });
    await flush();
    await env.run('allowPending')({ ...item, ...patch }, 'once');
    return plain(env.store.local.allowOnce);
  };
  assert.deepEqual(await save([], { onceId: 'appr-a' }), ['id:appr-a']);
  assert.deepEqual(await save([], { onceId: '' }), [item.key]);
  assert.deepEqual(await save(['id:appr-a', 'old.example|'], { onceId: 'appr-a' }), ['old.example|', 'id:appr-a']);
  const many = Array.from({ length: AAM.ONCE_LIMIT }, (_, i) => `id:x${i}`);
  assert.deepEqual(await save(many, { onceId: 'appr-a' }), [...many.slice(1), 'id:appr-a']);
});

test('the Waiting list writes what it wrote on main, for every scope', { skip: NO_MAIN }, async () => {
  for (const kind of KINDS) {
    for (const chat of CHATS) {
      for (const [name, start] of Object.entries(START)) {
        const { item } = card(kind, chat);
        const scopes = ['once', ...(chat ? ['chat'] : []), ...(item.host ? ['site', ...(chat ? ['siteChat'] : [])] : ['action', ...(chat ? ['actionChat'] : [])])];
        for (const scope of scopes) {
          const head = await waitingPatch(start, item, scope);
          const main = await waitingPatch(start, item, scope, MAIN_POPUP());
          const what = `${kind} "${chat}" ${name} ${scope}`;
          assert.deepEqual(head.writes.map(w => normalize(w, start)), main.writes.map(w => normalize(w, start)), what);
          assert.deepEqual(head.local.allowOnce, main.local.allowOnce, what);
        }
      }
    }
  }
});

test('the popup\'s Waiting list and Trust both write through saveSettings: the page copy updates with the same patch', async () => {
  const { item, row } = card('action', 'Chat A');
  const env = pageEnv({ log: [row] });
  await flush();
  await activityClick(env, row, 'only');
  assert.deepEqual(env.settings().actions, env.store.sync.actions);
  assert.deepEqual(Object.keys(env.writes[0]), ['actions']);
  const waiting = pageEnv();
  await flush();
  await waiting.run('allowPending')(structuredClone(item), 'actionChat');
  assert.deepEqual(Object.keys(waiting.writes[0]), ['actions']);
});

test('trust.js never writes storage or messages the background itself', () => {
  const source = read('trust.js');
  assert.doesNotMatch(source, /chrome\./);
  assert.doesNotMatch(source, /storage/);
});

// Offer rule

const offered = (settings, log) => log.map(e => AAT.offers(settingsWith(settings), log).has(e));

test('rows of every result offer Trust while the card would still ask', () => {
  for (const kind of KINDS) {
    for (const result of ['pending', 'handled', 'skipped', 'allowed']) {
      assert.deepEqual(offered({}, [card(kind, 'Chat A', { result }).row]), [true], `${kind} ${result}`);
    }
  }
});

test('only rows muse\'s data read as no purchase offer Trust: not rows before 1.5.0, nor an unknown purchase state', () => {
  for (const kind of KINDS) {
    const { row } = card(kind, 'Chat A');
    const { purchase, ...old } = row;
    assert.deepEqual(offered({}, [old]), [false], kind);
    assert.deepEqual(offered({}, [{ ...row, purchase: null }]), [false], kind);
    assert.deepEqual(offered({}, [{ ...row, purchase: undefined }]), [false], kind);
    assert.deepEqual(offered({}, [row]), [true], kind);
  }
});

test('purchase rows offer nothing, by muse\'s flag or by wording', () => {
  for (const kind of KINDS) assert.deepEqual(offered({}, [card(kind, 'Chat A', { purchase: true }).row]), [false], kind);
  const checkout = { ...card('action', 'Chat A').row, title: 'Place an order on Example', action: 'Place an order on Example' };
  checkout.key = AAM.cardKey(checkout);
  assert.deepEqual(offered({}, [checkout]), [false]);
});

test('Allow everything covers website and upload rows, and action rows only with includeActions', () => {
  const rows = KINDS.map(kind => card(kind, 'Chat A').row);
  assert.deepEqual(offered({ mode: 'all' }, rows), [false, true, false]);
  assert.deepEqual(offered({ mode: 'all', includeActions: true }, rows), [false, false, false]);
  assert.deepEqual(offered({ mode: 'trusted', includeActions: true }, rows), [true, true, true]);
});

test('rows a rule already covers offer nothing', () => {
  const [website, action, upload] = KINDS.map(kind => card(kind, 'Chat A').row);
  assert.deepEqual(offered({ sites: [rule('s', { host: 'a.example', sub: true })] }, [website]), [false]);
  assert.deepEqual(offered({ sites: [rule('s', { host: 'shop.a.example', chats: ['Chat A'] })] }, [website]), [false]);
  assert.deepEqual(offered({ actions: [rule('a', { title: 'Other title', policy: POST })] }, [action]), [false]);
  assert.deepEqual(offered({ actions: [rule('a', { title: 'Other', policy: UPLOAD, site: 'b.example', sub: true })] }, [upload]), [false]);
  assert.deepEqual(offered({ chats: [{ id: 'c', name: 'Chat A', on: true }] }, [website, action, upload]), [false, false, false]);
});

test('only the newest row of a card offers Trust', () => {
  const { row } = card('website', 'Chat A');
  const older = { ...row, ts: 500, result: 'pending' };
  assert.deepEqual(offered({}, [row, older]), [true, false]);
  // A newest row that offers nothing leaves the older ones without the button too
  assert.deepEqual(offered({}, [{ ...row, purchase: true }, older]), [false, false]);
  const other = card('website', 'Chat B').row;
  assert.deepEqual(offered({}, [row, other, older]), [true, true, false]);
});

test('rows without what the Waiting list needs offer nothing', () => {
  const { row } = card('action', 'Chat A');
  assert.deepEqual(offered({}, [{ ...row, waitingInput: { ...row.waitingInput, action: '' } }]), [false]);
});

test('rows with no frozen Waiting-list input, a changed one, or another card\'s offer nothing', () => {
  for (const kind of KINDS) {
    const { row } = card(kind, 'Chat A');
    const { waitingInput, ...never } = row;
    assert.deepEqual(offered({}, [never]), [false], `${kind} never waiting`);
    assert.deepEqual(offered({}, [{ ...row, waitingInput: null }]), [false], kind);
    assert.deepEqual(offered({}, [{ ...row, inputChanged: true }]), [false], `${kind} changed`);
    assert.deepEqual(offered({}, [{ ...row, waitingInput: { ...waitingInput, chat: 'Chat B' } }]), [false], `${kind} other key`);
    assert.deepEqual(offered({}, [{ ...row, waitingInput: { ...waitingInput, key: 'x|Chat A' } }]), [false], `${kind} bad key`);
  }
});

test('the rule comes from the frozen input, not from what the row logged later', () => {
  // The row's logged title (the read at the click) differs from what Waiting showed; the rule has no title either way
  const { row } = card('action', 'Chat A');
  const later = { ...row, title: 'Share document', action: 'Share document' };
  for (const pick of ['any', 'only']) {
    const plan = AAT.trustPlan(settingsWith(), later, pick);
    assert.deepEqual(normalize(plan.patch, {}), { actions: [permissionRule(row, pick)] }, pick);
  }
  // A logged policy that is not the input's offers nothing
  assert.deepEqual(offered({}, [{ ...row, policy: 'connector.example.publish' }]), [false]);
  // A website row's logged policy never reaches the rule; the input has none
  const site = card('website', 'Chat A').row;
  const plan = AAT.trustPlan(settingsWith(), { ...site, policy: 'connector.example.publish' }, 'any');
  assert.deepEqual(Object.keys(plan.patch), ['sites']);
});

test('an upload row without a site offers nothing and saves no site-less rule', () => {
  const c = AAM.parseCard('Upload a file? This task is from Chat A.', '', UPLOAD, '');
  assert.deepEqual([c.host, c.site, c.policy], ['', '', UPLOAD]);
  const key = AAM.cardKey(c);
  const row = { ts: 1, key, host: '', chat: 'Chat A', title: c.title, action: c.action, policy: UPLOAD, site: '', purchase: false, mixed: false, result: 'handled', waitingInput: inputOf(c) };
  assert.deepEqual(offered({}, [row]), [false]);
  assert.equal(AAT.trustPlan(settingsWith(), row, 'any'), null);
  assert.equal(AAT.trustPlan(settingsWith(), row, 'only'), null);
  // With its site it offers Trust, and the rule keeps the site
  const withSite = card('upload', 'Chat A').row;
  assert.equal(AAT.trustPlan(settingsWith(), withSite, 'any').change.after.site, 'files.b.example');
});

test('a list with duplicate rule ids (an imported file) gets no button on rows that would change it', () => {
  const [website, action] = ['website', 'action'].map(kind => card(kind, 'Chat A').row);
  const dupSites = { sites: [rule('d', { host: 'x.example' }), rule('d', { host: 'shop.a.example', on: false })] };
  assert.deepEqual(offered(dupSites, [website, action]), [false, true]);
  assert.equal(AAT.trustPlan(settingsWith(dupSites), website, 'any'), null);
  const dupActions = { actions: [rule('d', { title: 'Other' }), rule('d', { title: 'Post to Example', policy: POST, on: false })] };
  assert.deepEqual(offered(dupActions, [website, action]), [true, false]);
});

test('the popup shows no Trust button on a row whose list has duplicate ids', async () => {
  const { row } = card('website', 'Chat A');
  const env = pageEnv({ sync: { sites: [rule('d', { host: 'x.example' }), rule('d', { host: 'y.example' })] }, log: [row] });
  await flush();
  assert.equal(buttonsIn(env.rows(), 'Trust').length, 0);
});

test('a row from an unknown chat offers Any chat only; known chats get both', () => {
  for (const kind of KINDS) {
    assert.deepEqual(AAT.picks(card(kind, '').row), ['any']);
    assert.deepEqual(AAT.picks(card(kind, 'Chat A').row), ['any', 'only']);
    assert.equal(AAT.trustPlan(settingsWith(), card(kind, '').row, 'only'), null);
  }
  assert.equal(AAT.trustPlan(settingsWith(), card('website', 'Chat A').row, 'chat'), null);
  assert.equal(AAT.trustPlan(settingsWith(), card('website', 'Chat A').row, 'once'), null);
});

test('the popup shows the scope buttons, the action note on action rows, the upload note on upload rows, and Cancel', async () => {
  for (const kind of KINDS) {
    const { row } = card(kind, 'Chat A');
    const env = pageEnv({ log: [row] });
    await flush();
    await buttonsIn(env.rows(), 'Trust')[0].click();
    const all = walk(env.rows());
    assert.equal(buttonsIn(env.rows(), 'Any chat').length, 1);
    assert.equal(buttonsIn(env.rows(), 'Only Chat A').length, 1);
    assert.equal(all.some(e => e.textContent === EN.trustActionNote.message), kind === 'action', kind);
    assert.equal(all.some(e => e.textContent === EN.trustUploadNote.message), kind === 'upload', kind);
    await buttonsIn(env.rows(), 'Cancel')[0].click();
    assert.equal(buttonsIn(env.rows(), 'Any chat').length, 0);
    assert.equal(env.writes.length, 0);
  }
});

// One rule per click, and Undo

// Rules at the same position that differ; a click only edits in place or appends
const changedRules = (before, after) => after.filter((r, i) => JSON.stringify(r) !== JSON.stringify(before[i]));

test('each click changes exactly one rule and Undo puts back exactly that rule', async () => {
  for (const kind of KINDS) {
    for (const [name, start] of Object.entries(START)) {
      for (const pick of ['any', 'only']) {
        const { row } = card(kind, 'Chat A');
        const list = row.host ? 'sites' : 'actions';
        const env = pageEnv({ sync: start, log: [row] });
        await flush();
        const before = env.settings();
        await activityClick(env, row, pick);
        const after = env.settings();
        const what = `${kind} ${name} ${pick}`;
        assert.equal(changedRules(before[list], after[list]).length, 1, what);
        assert.ok(after[list].length - before[list].length <= 1, what);
        for (const other of ['sites', 'actions', 'chats'].filter(l => l !== list)) assert.deepEqual(after[other], before[other], what);
        const text = walk(env.rows()).map(e => e.textContent);
        assert.ok(text.includes('Trusted'), what);
        const [undo] = buttonsIn(env.rows(), 'Undo');
        assert.ok(undo, what);
        await undo.click();
        await flush();
        assert.deepEqual(env.store.sync[list], before[list], what);
        assert.deepEqual(env.settings(), before, what);
        assert.equal(env.writes.length, 2, what);
        assert.deepEqual(Object.keys(env.writes[1]), [list], what);
        assert.equal(buttonsIn(env.rows(), 'Trust').length, 1, what);
      }
    }
  }
});

test('Undo does nothing once that rule changed elsewhere, and the row keeps Trusted without Undo', async () => {
  const { row } = card('website', 'Chat A');
  const env = pageEnv({ sync: START.otherChats, log: [row] });
  await flush();
  await activityClick(env, row, 'only');
  const [undo] = buttonsIn(env.rows(), 'Undo');
  // Another page widens the same rule to every chat; this page's onChanged reloads it
  const sites = env.store.sync.sites.map(s => (s.id === 's1' ? { ...s, chats: [] } : s));
  await env.run('chrome').storage.sync.set({ sites });
  await flush();
  assert.equal(buttonsIn(env.rows(), 'Undo').length, 0);
  assert.ok(walk(env.rows()).some(e => e.textContent === 'Trusted'));
  const writes = env.writes.length;
  await undo.click();
  await flush();
  assert.equal(env.writes.length, writes);
  assert.deepEqual(env.store.sync.sites, sites);
});

test('Undo of a rule the click added removes it, and leaves rules added elsewhere since', async () => {
  const { row } = card('action', 'Chat A');
  const env = pageEnv({ log: [row] });
  await flush();
  await activityClick(env, row, 'any');
  const added = env.store.sync.actions[0];
  const elsewhere = rule('x1', { title: 'Something else', policy: 'connector.example.other' });
  await env.run('chrome').storage.sync.set({ actions: [...env.store.sync.actions, elsewhere] });
  await flush();
  await buttonsIn(env.rows(), 'Undo')[0].click();
  await flush();
  assert.deepEqual(env.store.sync.actions, [elsewhere]);
  assert.ok(added.id);
});

test('Undo lasts until the next Trust click on the page', async () => {
  const first = card('website', 'Chat A').row;
  const second = { ...card('action', 'Chat A').row, ts: 2000 };
  const env = pageEnv({ log: [second, first] });
  await flush();
  const [, trustFirst] = buttonsIn(env.rows(), 'Trust');
  await trustFirst.click();
  await buttonsIn(env.rows(), 'Any chat')[0].click();
  await flush();
  assert.equal(buttonsIn(env.rows(), 'Undo').length, 1);
  await buttonsIn(env.rows(), 'Trust')[0].click();
  await buttonsIn(env.rows(), 'Any chat')[0].click();
  await flush();
  assert.equal(buttonsIn(env.rows(), 'Undo').length, 1);
  assert.equal(env.store.sync.sites.length, 1);
  await buttonsIn(env.rows(), 'Undo')[0].click();
  await flush();
  assert.equal(env.store.sync.actions.length, 0);
  assert.equal(env.store.sync.sites.length, 1);
});

test('after Trust every row of that card shows Trusted, Undo on the first; purchase rows of the key never do', () => {
  const { row } = card('website', 'Chat A');
  const older = { ...row, ts: 500 };
  const bought = { ...row, ts: 400, purchase: true };
  const settings = settingsWith();
  const plan = AAT.trustPlan(settings, row, 'any');
  const after = { ...settings, ...plan.patch };
  const log = [row, older, bought];
  const states = AAT.rowStates(after, log, log, { last: plan.change });
  assert.deepEqual(log.map(e => states.get(e)), [{ state: 'trusted', undo: true }, { state: 'trusted', undo: false }, { state: '' }]);
});

// Click decisions

test('isTrusted and canAutoApprove give main\'s answers for cards and settings with no Activity-created rule', { skip: NO_MAIN }, () => {
  const ctx = vm.createContext({});
  vm.runInContext(`${mainFile('shared.js')}\n${mainFile('guard.js')}\nthis.MAIN = { AAM, AAG };`, ctx);
  const { AAM: mainAAM, AAG: mainAAG } = ctx.MAIN;
  const cards = KINDS.flatMap(kind => CHATS.flatMap(chat => [card(kind, chat).item, { ...card(kind, chat).item, purchase: null }, { ...card(kind, chat).item, purchase: true }]));
  cards.push({ ...card('website', 'Chat A').item, host: 'www.shop.a.example' }, { ...card('upload', 'Chat A').item, site: 'b.example' });
  const settingsList = [
    ...Object.values(START),
    { mode: 'all' }, { mode: 'all', includeActions: true },
    { chats: [{ id: 'c', name: 'Chat A', on: true }] },
    { sites: [rule('s', { host: 'a.example', sub: true })], actions: [rule('a', { title: 'Post to Example' }), rule('u', { title: 'x', policy: UPLOAD, site: 'b.example', sub: true })] },
  ].map(settingsWith);
  let checked = 0;
  for (const settings of settingsList) {
    for (const c of cards) {
      assert.equal(AAM.isTrusted(settings, c), mainAAM.isTrusted(settings, c));
      for (const once of [false, true]) assert.equal(AAG.canAutoApprove(settings, c, once), mainAAG.canAutoApprove(settings, c, once));
      checked++;
    }
  }
  assert.ok(checked > 100);
});

// Action and upload rows: the permission-type rule (item 330)

const offersRow = (settings, row) => AAT.offers(settingsWith(settings), [row]).has(row);
const without = (obj, field) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== field));

test('an action or upload row offers Trust only with its policy, approval id and an untouched read', () => {
  for (const kind of ['action', 'upload']) {
    const { row } = card(kind, 'Chat A');
    assert.equal(offersRow({}, row), true, kind);
    const input = row.waitingInput;
    const noPolicyKey = AAM.cardKey({ ...input, policy: '' });
    const cases = {
      'no policy on the row': { ...row, policy: '' },
      'no policy in the input': { ...row, key: noPolicyKey, waitingInput: { ...input, policy: '', key: noPolicyKey } },
      'another policy on the row': { ...row, policy: 'connector.example.other' },
      'no approval id': { ...row, approvalId: '' },
      'no approval id field': without(row, 'approvalId'),
      mixed: { ...row, mixed: true },
      inputChanged: { ...row, inputChanged: true },
      'purchase true': { ...row, purchase: true },
      'purchase unknown': { ...row, purchase: null },
      'purchase wording': { ...row, title: 'Place an order', action: 'Place an order', waitingInput: { ...input, action: 'Place an order' } },
      'no action title in the input': { ...row, waitingInput: { ...input, action: '' } },
    };
    for (const [what, entry] of Object.entries(cases)) {
      assert.equal(offersRow({}, entry), false, `${kind} ${what}`);
      for (const pick of ['any', 'only']) assert.equal(AAT.trustPlan(settingsWith(), entry, pick), null, `${kind} ${what} ${pick}`);
    }
  }
  // An upload's site must be the row's own
  const { row } = card('upload', 'Chat A');
  assert.equal(offersRow({}, { ...row, site: 'other.example' }), false);
});

test('a website row needs muse\'s no-purchase answer and an untouched read; its rule is still the Waiting list\'s', () => {
  const { item, row } = card('website', 'Chat A');
  assert.equal(offersRow({}, row), true);
  for (const entry of [{ ...row, purchase: null }, { ...row, purchase: true }, { ...row, mixed: true }, { ...row, inputChanged: true }]) assert.equal(offersRow({}, entry), false);
  // No approval id or policy is needed for websites
  assert.equal(offersRow({}, { ...row, approvalId: '', policy: '' }), true);
  const plan = AAT.trustPlan(settingsWith(), row, 'only');
  assert.deepEqual(normalize(plan.patch, {}), normalize(AAM.ruleChange(settingsWith(), item, 'siteChat'), {}));
});

test('an action or upload row offers nothing once its permission type is trusted, or Allow everything covers it', () => {
  const [action, upload] = ['action', 'upload'].map(kind => card(kind, 'Chat A').row);
  assert.equal(offersRow({ actions: [rule('p', { title: '', policy: POST })] }, action), false);
  assert.equal(offersRow({ actions: [rule('p', { title: '', policy: POST, chats: ['Chat A'] })] }, action), false);
  assert.equal(offersRow({ actions: [rule('p', { title: '', policy: POST, chats: ['Chat B'] })] }, action), true);
  assert.equal(offersRow({ actions: [rule('p', { title: '', policy: POST, on: false })] }, action), true);
  assert.equal(offersRow({ actions: [rule('u', { title: '', policy: UPLOAD, site: 'files.b.example' })] }, upload), false);
  assert.equal(offersRow({ actions: [rule('u', { title: '', policy: UPLOAD, site: 'other.example' })] }, upload), true);
  // A titled rule covering the card by title covers it too
  assert.equal(offersRow({ actions: [rule('a', { title: 'Post to Example' })] }, action), false);
  assert.equal(offersRow({ mode: 'all' }, upload), false);
  assert.equal(offersRow({ mode: 'all' }, action), true);
  assert.equal(offersRow({ mode: 'all', includeActions: true }, action), false);
});

test('the saved rule covers the row\'s own permission type (and upload site) in the picked chats, never a title', () => {
  for (const kind of ['action', 'upload']) {
    const { row, item } = card(kind, 'Chat A');
    for (const pick of ['any', 'only']) {
      const plan = AAT.trustPlan(settingsWith(), row, pick);
      const after = settingsWith(plan.patch);
      assert.deepEqual(normalize(plan.patch, {}), { actions: [permissionRule(row, pick)] }, `${kind} ${pick}`);
      assert.equal(AAM.isTrusted(after, item), true);
      // Same title, another policy: not covered
      assert.equal(AAM.isTrusted(after, { ...item, policy: 'connector.example.other' }), false);
      // Same policy, another title: covered
      assert.equal(AAM.isTrusted(after, { ...item, action: 'Something else', title: 'Something else' }), true);
      assert.equal(AAM.isTrusted(after, { ...item, chat: 'Chat B' }), pick === 'any');
      if (kind === 'upload') assert.equal(AAM.isTrusted(after, { ...item, site: 'x.files.b.example' }), false);
    }
  }
});

test('Undo of a permission-type click puts back exactly the rule it changed', async () => {
  const start = { actions: [rule('p1', { title: '', policy: POST, chats: ['Chat B'], on: false }), rule('a1', { title: 'Post to Example', policy: POST, chats: ['Chat B'] })] };
  const { row } = card('action', 'Chat A');
  const env = pageEnv({ sync: start, log: [row] });
  await flush();
  await activityClick(env, row, 'only');
  assert.deepEqual(env.store.sync.actions, [rule('p1', { title: '', policy: POST, chats: ['Chat A'] }), start.actions[1]]);
  await buttonsIn(env.rows(), 'Undo')[0].click();
  await flush();
  assert.deepEqual(env.store.sync.actions, start.actions);
});

const LOCALE_MESSAGES = Object.fromEntries(['en', 'zh_TW', 'zh_CN', 'ja'].map(l => [l, JSON.parse(read(`_locales/${l}/messages.json`))]));
const PERMISSION_RULES = [
  rule('p1', { title: '', policy: POST }),
  rule('u1', { title: '', policy: UPLOAD, site: 'files.b.example', chats: ['Chat A'] }),
  rule('a1', { title: 'Post to Example', policy: POST, on: false }),
];
const label = (messages, key, ...subs) => subs.reduce((text, sub, i) => text.split(`$${i + 1}`).join(sub), messages[key].message);
const expectedLabels = messages => [label(messages, 'permissionType', POST), label(messages, 'permissionTypeUpload', 'files.b.example', UPLOAD), 'Post to Example'];

test('permission-type rules are labelled in the popup\'s action list in every locale, with no blank row', async () => {
  for (const [locale, messages] of Object.entries(LOCALE_MESSAGES)) {
    const env = pageEnv({ sync: { actions: PERMISSION_RULES }, messages });
    await flush();
    const rows = env.$('#action-list').children;
    assert.deepEqual(rows.map(r => r.children[0].textContent), expectedLabels(messages), locale);
    assert.equal(env.$('#actions-n').textContent, 3, locale);
  }
});

test('permission-type rules are labelled in the Settings actions list and detail in every locale', async () => {
  for (const [locale, messages] of Object.entries(LOCALE_MESSAGES)) {
    const env = pageEnv({ page: 'options.js', sync: { actions: PERMISSION_RULES }, messages });
    await flush();
    const names = env.$('#action-items').children.map(e => walk(e).find(n => n.tag === 'b').textContent);
    assert.deepEqual(names, expectedLabels(messages), locale);
    const heading = walk(env.$('#action-detail')).find(n => n.tag === 'b');
    assert.equal(heading.textContent, names[0], locale);
  }
});

test('the note under the scope buttons is the permission-type note (the upload one on upload rows) in every locale', async () => {
  for (const [locale, messages] of Object.entries(LOCALE_MESSAGES)) {
    for (const [kind, key] of [['action', 'trustActionNote'], ['upload', 'trustUploadNote']]) {
      const { row } = card(kind, 'Chat A');
      const env = pageEnv({ log: [row], messages });
      await flush();
      await buttonsIn(env.rows(), messages.trust.message)[0].click();
      assert.ok(walk(env.rows()).some(e => e.textContent === messages[key].message), `${locale} ${kind}`);
    }
  }
});

test('Skip in the popup applies the per-approval conflict check to the log it writes', async () => {
  const { row } = card('action', 'Chat A');
  const other = { ...row, key: 'Post to Example|Chat A', policy: '', result: 'handled', ts: 500 };
  const env = pageEnv({ log: [{ ...row, result: 'pending' }, other] });
  await flush();
  await env.run('dismissPending')({ key: row.key });
  await flush();
  assert.deepEqual(env.store.local.log.map(e => [e.result, e.inputChanged]), [['skipped', true], ['handled', true]]);
  assert.equal(AAT.offers(settingsWith(), env.store.local.log).size, 0);
});

// Permission types ever seen on a purchase card (one local key each, written by content.js) never offer Trust
const marks = list => Object.fromEntries(list.map(p => [AAM.purchaseKey(p), 1]));

test('a row whose permission type is marked as a purchase offers nothing, for every kind, by the row\'s or its input\'s policy', () => {
  for (const kind of KINDS) {
    const { row } = card(kind, 'Chat A');
    const settings = settingsWith();
    assert.equal(AAT.offers(settings, [row], []).has(row), true, kind);
    assert.equal(AAT.offers(settings, [row], [row.policy]).has(row), false, kind);
    assert.equal(AAT.trustPlan(settings, row, 'any', [row.policy]), null, kind);
    assert.equal(AAT.trustPlan(settings, row, 'only', [row.policy]), null, kind);
    if (kind !== 'website') {
      // The frozen input's policy alone is enough (a row whose logged policy differs offers nothing anyway)
      assert.equal(AAT.boughtType({ ...row, policy: 'connector.example.other' }, [row.waitingInput.policy]), true, kind);
    }
  }
  // A website row's input has no policy; its logged one is checked, and a row without one is never filtered
  const { row: site } = card('website', 'Chat A');
  assert.equal(site.waitingInput.policy, '');
  assert.equal(AAT.offers(settingsWith(), [{ ...site, policy: '' }], [SITE, '']).size, 1);
});

test('a row whose permission type was never seen on a purchase offers and saves exactly what it did without the list', () => {
  for (const kind of KINDS) {
    for (const [name, start] of Object.entries(START)) {
      const { row } = card(kind, 'Chat A');
      const settings = settingsWith(start);
      const others = ['connector.example.other', 'connector.gmail.users.messages.send'];
      assert.equal(AAT.offers(settings, [row], others).has(row), AAT.offers(settings, [row]).has(row), `${kind} ${name}`);
      for (const pick of ['any', 'only']) {
        const plan = AAT.trustPlan(settings, row, pick, others);
        const before = AAT.trustPlan(settings, row, pick);
        assert.deepEqual(plan && normalize(plan.patch, start), before && normalize(before.patch, start), `${kind} ${name} ${pick}`);
      }
    }
  }
});

test('the popup and Settings show no Trust button for a purchase permission type, and react when the list changes', async () => {
  for (const page of ['popup.js', 'options.js']) {
    for (const kind of KINDS) {
      const { row } = card(kind, 'Chat A');
      const listed = pageEnv({ page, log: [row], local: marks(['connector.example.other', row.policy]) });
      await flush();
      assert.equal(buttonsIn(listed.rows(), 'Trust').length, 0, `${page} ${kind}`);

      const env = pageEnv({ page, log: [row], local: marks(['connector.example.other']) });
      await flush();
      await buttonsIn(env.rows(), 'Trust')[0].click();
      assert.equal(buttonsIn(env.rows(), 'Any chat').length, 1, `${page} ${kind}`);
      // A tab sees a purchase of this type while the scope buttons are open: the row's buttons go, and a click on a
      // scope button still held from before writes nothing
      const [any] = buttonsIn(env.rows(), 'Any chat');
      await env.ctx.chrome.storage.local.set(marks([row.policy]));
      await flush();
      assert.equal(buttonsIn(env.rows(), 'Trust').length, 0, `${page} ${kind}`);
      assert.equal(buttonsIn(env.rows(), 'Any chat').length, 0, `${page} ${kind}`);
      await any.click();
      await flush();
      assert.equal(env.writes.length, 0, `${page} ${kind}`);
    }
  }
});

// Codex scoped review on 1ad6eb7: the list gains the row's type in storage while the scope buttons are open and the page
// has not heard of it yet. The scope click reads the stored list first, saves nothing and redraws without the button
test('a scope click checks the stored purchase list first, in the popup and Settings, before the page\'s copy catches up', async () => {
  for (const page of ['popup.js', 'options.js']) {
    for (const kind of KINDS) {
      for (const pick of ['any', 'only']) {
        const { row } = card(kind, 'Chat A');
        const env = pageEnv({ page, log: [row], local: marks(['connector.example.other']) });
        await flush();
        await buttonsIn(env.rows(), 'Trust')[0].click();
        const [scope] = buttonsIn(env.rows(), pick === 'only' ? 'Only Chat A' : 'Any chat');
        assert.ok(scope, `${page} ${kind} ${pick}`);
        // Written by another tab; no onChanged reaches the page before the click
        env.store.local[AAM.purchaseKey(row.policy)] = 1;
        await scope.click();
        await flush();
        assert.equal(env.writes.length, 0, `${page} ${kind} ${pick}`);
        assert.equal(buttonsIn(env.rows(), 'Trust').length, 0, `${page} ${kind} ${pick}`);
        assert.equal(buttonsIn(env.rows(), 'Undo').length, 0, `${page} ${kind} ${pick}`);
      }
    }
  }
});

// Codex round 3 on 4271621: another tab stores the row's purchase type after the page's local read but before its
// session read returns. The page heard the change while loading and loads once more, so no Trust is shown
test('a purchase type stored while the page is still loading hides Trust once it loads, in the popup and Settings', async () => {
  for (const page of ['popup.js', 'options.js']) {
    for (const kind of KINDS) {
      const { row } = card(kind, 'Chat A');
      const env = pageEnv({ page, log: [row], local: marks(['connector.example.other']) });
      let open;
      const gate = new Promise(resolve => { open = resolve; });
      let sessionReads = 0;
      const { get } = env.ctx.chrome.storage.session;
      env.ctx.chrome.storage.session.get = defaults => (sessionReads++ ? get(defaults) : gate.then(() => get(defaults)));
      await flush();
      assert.equal(sessionReads, 1, `${page} ${kind}`);
      await env.ctx.chrome.storage.local.set(marks([row.policy]));
      await flush();
      open();
      await flush();
      assert.equal(sessionReads, 2, `${page} ${kind}`);
      assert.equal(buttonsIn(env.rows(), 'Trust').length, 0, `${page} ${kind}`);
    }
  }
});

test('a scope click on a type missing from the stored list saves as before, in the popup and Settings', async () => {
  for (const page of ['popup.js', 'options.js']) {
    for (const pick of ['any', 'only']) {
      const { row } = card('action', 'Chat A');
      const env = pageEnv({ page, log: [row], local: marks(['connector.example.other']) });
      await flush();
      await activityClick(env, row, pick);
      assert.equal(env.writes.length, 1, `${page} ${pick}`);
      assert.deepEqual(Object.keys(env.writes[0]), ['actions'], `${page} ${pick}`);
    }
  }
});

test('Undo after a Trust click still works when the permission type turns up on a purchase card afterwards', async () => {
  const { row } = card('action', 'Chat A');
  const env = pageEnv({ log: [row] });
  await flush();
  await activityClick(env, row, 'any');
  assert.equal(env.writes.length, 1);
  await env.ctx.chrome.storage.local.set(marks([row.policy]));
  await flush();
  const [undo] = buttonsIn(env.rows(), 'Undo');
  assert.ok(undo);
  await undo.click();
  await flush();
  assert.deepEqual(env.settings().actions, []);
});

test('purchase type keys round-trip any policy string, skip foreign or unmarked keys, and replace the old array key', () => {
  const odd = ['connector.example.checkout', 'a:b/c?d=e&f', '100%', '購入.policy', ' spaced '];
  const stored = { ...marks(odd), log: [], purchasePolicy: 1, 'purchasePolicy:%E0%A4%A': 1, [AAM.purchaseKey('unset')]: 0 };
  assert.deepEqual(AAM.purchasePoliciesIn(stored).sort(), [...odd].sort());
  for (const p of odd) assert.match(AAM.purchaseKey(p), /^purchasePolicy:[A-Za-z0-9\-_.!~*'()%]+$/);
  assert.deepEqual(AAM.purchasePoliciesIn(null), []);
  assert.equal('purchasePolicies' in AAM.LOCAL_DEFAULTS, false);
  assert.equal(AAM.addPurchasePolicies, undefined);
  assert.equal(AAM.PURCHASE_POLICY_LIMIT, undefined);
});

// Codex round 2 on 5a391f7: the fresh read before saving fails. Nothing is saved, nothing falls back to the page's copy,
// and the row redraws without its button
test('a scope click whose fresh read of the purchase types fails saves nothing, in the popup and Settings', async () => {
  for (const page of ['popup.js', 'options.js']) {
    for (const kind of KINDS) {
      for (const pick of ['any', 'only']) {
        const { row } = card(kind, 'Chat A');
        assert.ok(row.policy, `${kind} has a policy`);
        const env = pageEnv({ page, log: [row], local: marks(['connector.example.other']) });
        await flush();
        await buttonsIn(env.rows(), 'Trust')[0].click();
        const [scope] = buttonsIn(env.rows(), pick === 'only' ? 'Only Chat A' : 'Any chat');
        assert.ok(scope, `${page} ${kind} ${pick}`);
        const { get } = env.ctx.chrome.storage.local;
        env.ctx.chrome.storage.local.get = defaults => (defaults === null ? Promise.reject(new Error('read failed')) : get(defaults));
        await scope.click();
        await flush();
        assert.equal(env.writes.length, 0, `${page} ${kind} ${pick}`);
        assert.deepEqual(env.settings().sites, AAM.SETTINGS_DEFAULTS.sites, `${page} ${kind} ${pick}`);
        assert.deepEqual(env.settings().actions, AAM.SETTINGS_DEFAULTS.actions, `${page} ${kind} ${pick}`);
        assert.equal(buttonsIn(env.rows(), 'Trust').length, 0, `${page} ${kind} ${pick}`);
        assert.equal(buttonsIn(env.rows(), 'Undo').length, 0, `${page} ${kind} ${pick}`);
      }
    }
  }
});

test('clearing the log keeps the purchase type keys, in the popup and Settings', async () => {
  for (const page of ['popup.js', 'options.js']) {
    const { row } = card('action', 'Chat A');
    const env = pageEnv({ page, log: [row], local: marks([POST]) });
    await flush();
    await env.$('#clear-log').click();
    await flush();
    assert.deepEqual(env.store.local.log, [], page);
    assert.deepEqual(AAM.purchasePoliciesIn(env.store.local), [POST], page);
  }
});
