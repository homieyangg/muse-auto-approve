'use strict';

// gate.js on its own: the table of what it lets through (kept honest by mutants of gate.js), source guards that keep the
// decision path at v1.6.0, and seeded scripts where an oracle stands in for the gate to show a veto never changes what
// content.js decides next
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const H = require('./harness/muse.js');

const {
  $, El, read, show, CHAT, UPLOAD, ONCE, SITE_ALWAYS, BROAD_ALWAYS, DENY, approval, CARDS, chatCopy, panelCopy, panelBatch,
  previewRow, installBridge, makeStore, loadContent, settle, VERSIONS, ORACLE_GATE, sourcesWithGate, traceVetoes,
} = H;
const skip = { skip: !H.V160_ALL && 'v1.6.0 is not in this clone' };

const ID = 'appr-test-gate-1';
const OTHER = 'appr-test-gate-2';
const UPLOAD_CARD = CARDS['upload (recorded shape)'];
const GATE = read('gate.js');
const MARKED = 'data-maa-gate-marked';

// --- The gate table ---

// A panel copy of one approval, the HEAD bridge answering, and gate.js (or a mutant) loaded on its own
function gateEnv(gateSource, { card = UPLOAD_CARD, options = [ONCE, SITE_ALWAYS, DENY], pending, batch = false } = {}) {
  H.makeDocument();
  const doc = $();
  const fx = H.fixture();
  const a = card === UPLOAD_CARD ? approval({ id: ID, options }) : card.approval(ID);
  const built = batch ? panelBatch(fx, { ids: [ID, OTHER] }) : panelCopy(fx, card, a);
  const env = { doc, fx, a, built, answering: true, tamper: null, escapes: 0, clock: { now: 1e12 } };
  installBridge(VERSIONS.HEAD.bridge, pending || (batch ? built.pending : [a]), (_el, kind) => (kind === 'gate' && !env.answering ? false : undefined), doc);
  // Runs after the bridge answered: a change here is what a later render or a racing read would leave
  doc.addEventListener('maa-gate', e => env.tamper?.(e.target));
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') env.escapes++; });
  env.store = makeStore();
  const { ctx } = loadContent([read('shared.js'), gateSource], { doc, store: env.store, clock: env.clock });
  env.AAC = vm.runInContext('AAC', ctx);
  env.source = gateSource;
  env.buttons = { approvalId: ID, menu: built.trigger || null, always: null };
  return env;
}

const once = (env, target = env.built.primary) => env.AAC.allows(env.built.el, env.buttons, target, null);
function openList(env) {
  const { trigger } = env.built;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.dispatchEvent({ type: 'pointerdown' });
  const list = env.doc.getElementById(trigger.getAttribute('aria-controls'));
  return { list, item: list.querySelector('[role="menuitem"]') };
}
// What content.js does for the always item: note the list when it shows, then ask about the item
function always(env) {
  const { list, item } = openList(env);
  env.AAC.noteList(env.built.trigger, list);
  return env.AAC.allows(env.built.el, env.buttons, item, item);
}
const closeMenu = env => env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
const firstItem = env => env.doc.querySelector('[role="menuitem"]');
const left = env => env.AAC.leftForUser().has(ID);
// A chat copy of approval a (this row's own by default), marked by 1.6.0's bridge pass; the returned call asks the gate
// about its primary as content.js would, with the id content.js read (a's own by default)
function chatPrimary(env, a = env.a, scanned = a.approvalId) {
  const el = chatCopy(env.fx, UPLOAD_CARD, a);
  H.markPage(VERSIONS.HEAD.bridge, env.doc, [a]);
  const ask = () => env.AAC.allows(el, { approvalId: scanned }, el.querySelector('[data-hatch-approval-primary-action]'), null);
  ask.el = el;
  return ask;
}
const setPending = (env, ids) => env.doc.documentElement.setAttribute('data-maa-pending', ids);
const unread = env => {
  env.answering = false;
  const answer = once(env);
  env.answering = true;
  return answer;
};
const removePanel = env => env.built.el.closest('section').remove();
const vetoed = env => env.AAC.vetoed().has(ID);
// Another approval asks the gate, which sweeps the vetoes first
const probe = env => chatPrimary(env, approval({ id: `${OTHER}-probe`, options: [ONCE, SITE_ALWAYS, DENY] }))();
// gate.js loaded again on the same storage, as after a reload or in another tab
function reloadGate(env) {
  const { ctx } = loadContent([read('shared.js'), env.source], { doc: env.doc, store: env.store, clock: env.clock });
  env.AAC = vm.runInContext('AAC', ctx);
}

// Each row: what the gate answers over a short sequence, against the expected answers
const TABLE = {
  // Let through
  'Allow once on clean data': [{}, env => [once(env), left(env)], [true, false]],
  'Allow once after a list read for another approval': [{}, env => {
    env.tamper = card => {
      if (!firstItem(env)) return;
      for (const el of [card, ...env.doc.querySelectorAll('[role="menuitem"]')]) el.setAttribute('data-maa-gate-id', OTHER);
    };
    env.AAC.noteList(env.built.trigger, openList(env).list);
    env.tamper = null;
    closeMenu(env);
    return [once(env)];
  }, [false]],
  'the always item on clean data': [{}, env => [always(env), env.escapes], [true, 0]],
  'Allow once after the menu opened and closed on clean data': [{}, env => {
    env.AAC.noteList(env.built.trigger, openList(env).list);
    closeMenu(env);
    return [once(env)];
  }, [true]],
  'Allow once 2 s after a clean list read': [{}, env => {
    env.AAC.noteList(env.built.trigger, openList(env).list);
    closeMenu(env);
    env.clock.now += 2000;
    return [once(env)];
  }, [true]],
  'a list left by an earlier attempt is not this attempt\'s': [{}, env => {
    env.tamper = () => firstItem(env)?.removeAttribute(MARKED);
    env.AAC.noteOpen(env.built.trigger);
    env.AAC.noteList(env.built.trigger, openList(env).list);
    env.tamper = null;
    closeMenu(env);
    env.AAC.begin(env.built.trigger);
    return [once(env)];
  }, [true]],
  'the task-wide card takes the text rules on the panel (PR #18)': [{ card: CARDS['task-wide web access (PR #18)'] }, env => [once(env)], [true]],
  'a chat copy is not read': [{}, env => {
    env.answering = false;
    return [chatPrimary(env)()];
  }, [true]],
  'a vetoed approval never holds back another one, even with the same card text': [{}, env => {
    const first = unread(env);
    return [first, chatPrimary(env, approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] }))()];
  }, [false, true]],
  // Vetoed
  'a list read more than 2 s before Allow once is unread (repro-27-r3)': [{}, env => {
    env.tamper = () => firstItem(env)?.removeAttribute(MARKED);
    env.AAC.noteList(env.built.trigger, openList(env).list);
    env.tamper = null;
    closeMenu(env);
    env.clock.now += 2001;
    return [once(env)];
  }, [false]],
  'a clean list read more than 2 s before Allow once is unread': [{}, env => {
    env.AAC.noteList(env.built.trigger, openList(env).list);
    closeMenu(env);
    env.clock.now += 2001;
    return [once(env)];
  }, [false]],
  'the menu opened but its list never showed: Allow once is unread': [{}, env => {
    env.AAC.begin(env.built.trigger);
    env.AAC.noteOpen(env.built.trigger);
    return [once(env)];
  }, [false]],
  'a list read without the bridge vetoes Allow once, then sticky': [{}, env => {
    env.answering = false;
    env.AAC.noteList(env.built.trigger, openList(env).list);
    env.answering = true;
    closeMenu(env);
    return [once(env), left(env), once(env), left(env)];
  }, [false, true, false, true]],
  'an unread card is vetoed, then sticky on every copy': [{}, env => [unread(env), once(env), chatPrimary(env)()], [false, false, false]],
  'sticky until the approval leaves the pending list and every surface': [{}, env => {
    setPending(env, ID);
    const out = [unread(env)];
    const chat = chatPrimary(env);
    out.push(chat());
    // Left the pending list, still shown
    setPending(env, '');
    out.push(chat(), probe(env), vetoed(env));
    // Left every surface too: the user decided it
    removePanel(env);
    chat.el.remove();
    out.push(probe(env), vetoed(env), chatPrimary(env)());
    return out;
  }, [false, false, false, true, true, true, false, true]],
  'sticky while pending, though no surface shows it': [{}, env => {
    setPending(env, ID);
    const first = unread(env);
    removePanel(env);
    return [first, probe(env), vetoed(env), chatPrimary(env)()];
  }, [false, true, true, false]],
  'never seen pending: stays sticky after leaving every surface': [{}, env => {
    setPending(env, '');
    const first = unread(env);
    removePanel(env);
    return [first, probe(env), vetoed(env)];
  }, [false, true, true]],
  'no pending list: stays sticky after leaving every surface': [{}, env => {
    setPending(env, ID);
    const first = unread(env);
    env.doc.documentElement.removeAttribute('data-maa-pending');
    removePanel(env);
    return [first, probe(env), vetoed(env)];
  }, [false, true, true]],
  'sticky when only the fresh mark names the approval': [{}, env => [unread(env), chatPrimary(env, env.a, '')()], [false, false]],
  'the approval read on the card is held too': [{}, env => {
    env.buttons.approvalId = OTHER;
    // Named only by the gate's read, not by 1.6.0's mark on the card
    env.built.el.removeAttribute('data-maa-approval-id');
    return [once(env), chatPrimary(env)(), env.AAC.vetoed().has(OTHER)];
  }, [false, false, true]],
  'vetoes survive a reload and reach another tab': [{}, env => {
    const first = unread(env);
    reloadGate(env);
    return [first, chatPrimary(env)(), once(env)];
  }, [false, false, false]],
  'no approval id from the scan': [{}, env => { env.buttons.approvalId = ''; return [once(env)]; }, [false]],
  'the card holds another approval': [{}, env => { env.buttons.approvalId = OTHER; return [once(env)]; }, [false]],
  'anomalous data, then sticky for every copy': [{ pending: [approval({ id: ID, options: {} })] }, env => {
    const chat = chatPrimary(env);
    return [once(env), chat()];
  }, [false, false]],
  'a batch item, then sticky for its chat copy (repro-27-r3)': [{ batch: true }, env => {
    const item = env.built.card.querySelector('[role="button"][aria-expanded]');
    const first = env.AAC.allows(item, { approvalId: ID }, item.querySelector('[data-hatch-approval-primary-action]'), null);
    return [first, chatPrimary(env, env.built.pending[0])()];
  }, [false, false]],
  'a batch item on the panel': [{ batch: true }, env => {
    const item = env.built.card.querySelector('[role="button"][aria-expanded]');
    return [env.AAC.allows(item, { approvalId: ID }, item.querySelector('[data-hatch-approval-primary-action]'), null)];
  }, [false]],
  'a broad always item: vetoed, its menu closed, then sticky': [{ options: [ONCE, BROAD_ALWAYS, DENY] }, env => [always(env), env.escapes, once(env)], [false, 1, false]],
  'the primary clicked as the always option': [{}, env => { env.buttons.always = env.built.primary; return [once(env)]; }, [false]],
  'a deny button clicked as Allow once': [{}, env => [once(env, env.built.el.querySelectorAll('button').at(-1))], [false]],
  'an item answered by an earlier read': [{}, env => {
    env.tamper = () => firstItem(env)?.setAttribute(MARKED, 'earlier');
    return [always(env)];
  }, [false]],
  'an item answered for another approval': [{}, env => {
    env.tamper = () => firstItem(env)?.setAttribute('data-maa-gate-id', OTHER);
    return [always(env)];
  }, [false]],
  'an item no longer in the open list': [{}, env => {
    const { list, item } = openList(env);
    env.AAC.noteList(env.built.trigger, list);
    item.remove();
    return [env.AAC.allows(env.built.el, env.buttons, item, item)];
  }, [false]],
  'Allow once while the open list has an unanswered item': [{}, env => {
    openList(env);
    env.tamper = () => firstItem(env)?.removeAttribute(MARKED);
    return [once(env)];
  }, [false]],
  'Allow once after a list that was not this approval\'s': [{}, env => {
    env.tamper = () => firstItem(env)?.removeAttribute(MARKED);
    env.AAC.noteList(env.built.trigger, openList(env).list);
    env.tamper = null;
    closeMenu(env);
    return [once(env), once(env)];
  }, [false, false]],
  'a target outside the card, even one marked as Allow once; then sticky': [{}, env => {
    const outside = env.doc.body.append(new El('button', { 'data-maa-gate-kind': 'allow_once', 'data-maa-gate-label-kind': 'allow_once' }, [], '允許'));
    return [once(env, outside), once(env)];
  }, [false, false]],
  'neither the scan nor the read has an approval id': [{}, env => {
    env.buttons.approvalId = '';
    env.tamper = card => card.removeAttribute('data-maa-gate-id');
    return [once(env)];
  }, [false]],
  'a read without a state is unread, then sticky': [{}, env => {
    env.tamper = card => card.removeAttribute('data-maa-gate-state');
    const first = once(env);
    env.tamper = null;
    return [first, once(env)];
  }, [false, false]],
  'a read marked anomalous with clean-looking marks': [{}, env => {
    env.tamper = card => card.setAttribute('data-maa-gate-state', 'anomalous');
    return [once(env)];
  }, [false]],
};

function runTable(gateSource) {
  const out = {};
  for (const [name, [opts, play]] of Object.entries(TABLE)) {
    try {
      out[name] = H.quiet(() => play(gateEnv(gateSource, opts)));
    } catch (e) {
      out[name] = `throws: ${e.message}`;
    }
  }
  return out;
}

test('gate table: what the gate lets through and what it vetoes', () => {
  const got = runTable(GATE);
  for (const [name, [, , expected]] of Object.entries(TABLE)) assert.deepEqual(got[name], expected, name);
});

// Each mutant drops or loosens one check of gate.js; the table must notice every one
const MUTANTS = {
  'any node': ["if (!node.matches(CARD_SELECTOR)) return", 'if (false) return'],
  'no id needed': ['if (!read || !id)', 'if (!read)'],
  'any approval': ['if (read.id !== id)', 'if (false)'],
  'any state': ["if (read.state !== 'clean')", 'if (false)'],
  'item anywhere': ['if (!open.includes(item) || !allOwned(open, read))', 'if (!allOwned(open, read))'],
  'item list not owned': ['if (!open.includes(item) || !allOwned(open, read))', 'if (!open.includes(item))'],
  'any item option': ["if (aam.optionRole(optionOf(item)) !== 'always')", 'if (false)'],
  'target anywhere': ['if (!node.contains(target))', 'if (false)'],
  'open list not owned': ['if (open.length && !allOwned(open, read))', 'if (false)'],
  'list ignored': ['const listed = listVerdict(attempt, id);', 'const listed = null;'],
  'list owned enough': ["list.read.state !== 'clean' || !list.owned)", "list.read.state !== 'clean')"],
  'list of any approval': ['if (list.read.id !== id ||', 'if ('],
  'a missing list passes': ['if (!list || !list.read || now() - list.at > SNAPSHOT_MS)', 'if (list && (!list.read || now() - list.at > SNAPSHOT_MS))'],
  'opening not needed': ['const list = attempt?.opened ? attempt.list : undefined;', 'const list = attempt?.list || undefined;'],
  'attempt not reset': ['function begin(menu) {\n    if (menu) attempts.delete(menu);', 'function begin(menu) {\n'],
  'any target option': ['if (!textRules && aam.optionRole(optionOf(target)) !== role)', 'if (false)'],
  'no text rules': ["const textRules = role === 'once' && textRulesCard(node, read);", 'const textRules = false;'],
  'every once takes text rules': ["const textRules = role === 'once' && textRulesCard(node, read);", "const textRules = role === 'once';"],
  'no sticky check': ['[...ids].some(i => sticky.has(i))', 'false'],
  'never sticky': ['for (const i of ids) stick(i, pending);', ''],
  'only the scanned id is sticky': ['for (const i of ids) stick(i, pending);', 'if (id) stick(id, pending);'],
  'fresh mark ignored': ["const ids = new Set([id, node.getAttribute(APPROVAL_ID_ATTR) || ''].filter(Boolean));", 'const ids = new Set([id].filter(Boolean));'],
  'read id not held': ['if (read?.id) ids.add(read.id);', ''],
  'lists never expire': ['now() - list.at > SNAPSHOT_MS', 'false'],
  'never cleared': ['      sticky.delete(id);\n      left.delete(id);\n      unstore(id);', ''],
  'cleared without being seen pending': ['      if (!entry.pending) continue;\n      shown ||=', '      shown ||='],
  'cleared while shown': ['if (shown.has(id)) continue;', ''],
  'cleared without a pending list': ['    if (!pending) return;\n    let shown', '    pending ||= new Set();\n    let shown'],
  'not stored': ['    store(id, entry);\n    if (sticky.size', '    if (sticky.size'],
  'stored vetoes ignored': ['if (key.startsWith(STICKY_PREFIX)) adopt(key, entry);', ''],
  'menu left open on veto': ['if (item) document.dispatchEvent', 'if (false) document.dispatchEvent'],
  'any token': ['i.getAttribute(MARKED_ATTR) === read.token', 'true'],
  'any item id': ['i.getAttribute(ID_ATTR) === read.id', 'true'],
};

test('gate table: every mutant of gate.js changes at least one row', () => {
  const base = runTable(GATE);
  const survivors = [];
  for (const [name, [from, to]] of Object.entries(MUTANTS)) {
    assert.ok(GATE.includes(from), `${name}: "${from}" is not in gate.js`);
    const got = runTable(GATE.replace(from, to));
    if (JSON.stringify(got) === JSON.stringify(base)) survivors.push(name);
  }
  assert.deepEqual(survivors, []);
});

test('a veto reaches a tab already open, and the user\'s decision lifts it there too', async () => {
  const env = gateEnv(GATE);
  const other = vm.runInContext('AAC', loadContent([read('shared.js'), GATE], { doc: env.doc, store: env.store, clock: env.clock }).ctx);
  setPending(env, ID);
  assert.equal(unread(env), false);
  await settle();
  assert.equal(other.vetoed().has(ID), true);
  // Seen pending in the first tab, then decided: the first tab's sweep removes the key, and the other tab follows
  setPending(env, '');
  removePanel(env);
  assert.equal(probe(env), true);
  await settle();
  assert.equal(other.vetoed().has(ID), false);
  assert.deepEqual(Object.keys(env.store.local).filter(k => k.startsWith('gateVetoed:')), []);
});

test('until the stored vetoes are read, every click is vetoed', () => {
  H.makeDocument();
  const doc = $();
  const fx = H.fixture();
  const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
  const el = chatCopy(fx, UPLOAD_CARD, a);
  const store = makeStore();
  const area = store.area;
  // Storage that never answers
  store.area = name => ({ ...area(name), get: () => new Promise(() => {}) });
  const AAC = vm.runInContext('AAC', loadContent([read('shared.js'), GATE], { doc, store }).ctx);
  assert.equal(AAC.allows(el, { approvalId: ID }, el.querySelector('button'), null), false);
});

// --- Source guards ---

const V160 = file => show('v1.6.0', [file])?.[0];
const CONTENT_HUNKS = [
  "  if (kind === 'vetoed') return commitVeto(key, onceOnly, evidence, held, allReads);\n",
  '  AAC.begin(menu);\n',
  "  if (!AAC.allows(node, buttons, target, item)) return 'vetoed';\n",
  '  AAC.noteOpen(menu);\n',
  '    AAC.noteList(menu, list);\n',
];

test('source guard: content.js is v1.6.0 plus the gate calls and the veto accounting', skip, () => {
  let source = read('content.js');
  for (const hunk of CONTENT_HUNKS) {
    assert.equal(source.split(hunk).length, 2, hunk);
    source = source.replace(hunk, '');
  }
  const block = /\/\/ The gate vetoed the click \(gate\.js\)[^\n]*\n(\/\/[^\n]*\n)*function commitVeto\([^\n]*\n([^\n]+\n)*\}\n\n/;
  assert.match(source, block);
  source = source.replace(block, '');
  assert.equal(source, V160('content.js'));
  assert.equal((read('content.js').match(/\bAAC\b/g) || []).length, CONTENT_HUNKS.length - 1);
});

test('source guard: shared.js and guard.js are v1.6.0\'s', skip, () => {
  for (const file of ['shared.js', 'guard.js']) assert.equal(read(file), V160(file), file);
});

test('source guard: bridge.js keeps every v1.6.0 line in order and adds only gate attributes', skip, () => {
  const exportsLine = l => l.includes('module.exports');
  const before = V160('bridge.js').split('\n').filter(l => !exportsLine(l));
  const after = read('bridge.js').split('\n');
  const added = [];
  let i = 0;
  for (const line of after) {
    if (i < before.length && line === before[i]) i++;
    else if (!exportsLine(line)) added.push(line);
  }
  assert.equal(i, before.length, `v1.6.0 line not found in order: ${before[i]}`);
  const attrs = added.join('\n').match(/'data-maa-[a-z-]+'/g) || [];
  assert.ok(attrs.length);
  assert.deepEqual(attrs.filter(a => !a.startsWith("'data-maa-gate-")), []);
  const v160Exports = V160('bridge.js').split('\n').find(exportsLine).trim();
  const headExports = after.find(exportsLine).trim();
  assert.ok(headExports.startsWith(v160Exports.replace(' };', ',')), headExports);
});

test('source guard: gate.js reads no decision state, writes only its own vetoes to storage and clicks nothing', () => {
  for (const name of ['handledAt', 'handledKeys', 'handledIds', 'usedOnce', 'settleUntil', 'busyCards', 'waitingState', 'heldRows', 'approving', 'blockedBanner', 'updateLocal', 'allowOnce', '.click(', 'setTimeout']) {
    assert.ok(!GATE.includes(name), name);
  }
  // Storage: its own keys only, one per vetoed approval id
  assert.deepEqual(GATE.match(/local\.(set|remove)\([^)]*\)/g), ['local.set({ [STICKY_PREFIX + id]: entry })', 'local.remove(STICKY_PREFIX + id)']);
  assert.ok(!/AAM\.(SETTINGS_DEFAULTS|LOCAL_DEFAULTS)/.test(GATE));
  // The one attribute it writes is its own request token
  assert.deepEqual(GATE.match(/setAttribute\([^,]+/g), ['setAttribute(REQUEST_ATTR']);
});

test('source guard: gate.js loads between guard.js and content.js and ships in the package', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const scripts = manifest.content_scripts.find(c => c.js.includes('content.js')).js;
  assert.deepEqual(scripts.slice(scripts.indexOf('guard.js'), scripts.indexOf('content.js') + 1), ['guard.js', 'gate.js', 'content.js']);
  assert.match(read('scripts/pack.sh'), /\bgate\.js\b/);
});

// --- Seeded non-interference: an oracle vetoes at random, and content.js decides as v1.6.0 regardless ---

// mulberry32: small seeds still give well-spread first draws
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];

const CARD_NAMES = Object.keys(CARDS);
const ONCE_KEY = `${UPLOAD}@tmpfiles.org|${CHAT}`;
const SETUPS = [
  {},
  { mode: 'all' },
  { mode: 'all', includeActions: true },
  { sites: [{ id: 'r1', host: 'tmpfiles.org', sub: true, chats: [], on: true }] },
  { chats: [{ id: 'c1', name: CHAT, on: true }] },
  { actions: [{ id: 'a1', title: '', policy: UPLOAD, site: 'tmpfiles.org', chats: [], on: true }] },
];
const SURFACES = ['chat', 'panel', 'chat+panel', 'panel+chat'];
const STEPS = ['scan', 'scan', 'advance 1100', 'advance 5100', 'remove panel', 'reload', 'other tab'];

// One tab's page: copies of approvals (some sharing a card, so one key under two ids), batches, previews, purchases
function pageSpec(r, tab) {
  const parts = [];
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const roll = r();
    const id = `appr-seed-${tab}-${i}`;
    if (roll < 0.12) parts.push({ kind: 'batch', ids: [id, `${id}-b`], cta: r() < 0.5 });
    else if (roll < 0.22) parts.push({ kind: 'preview', card: pick(r, CARD_NAMES), id });
    else parts.push({ kind: 'copy', card: pick(r, CARD_NAMES), id, surfaces: pick(r, SURFACES), purchase: r() < 0.1 });
  }
  return parts;
}

function buildPage(fx, parts) {
  const pending = [];
  for (const part of parts) {
    if (part.kind === 'batch') {
      pending.push(...panelBatch(fx, { ids: part.ids, cta: part.cta }).pending);
      continue;
    }
    const card = CARDS[part.card];
    const a = part.purchase ? approval({ id: part.id, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } }) : card.approval(part.id);
    pending.push(a);
    if (part.kind === 'preview') previewRow(fx, card, a);
    else for (const surface of part.surfaces.split('+')) (surface === 'chat' ? chatCopy : panelCopy)(fx, card, a);
  }
  return { pending };
}

function scriptOf(seed) {
  const r = rng(seed);
  const tabs = r() < 0.25 ? 2 : 1;
  return {
    seed,
    sync: { ...pick(r, SETUPS), preferAlways: r() < 0.5 },
    local: r() < 0.3 ? { allowOnce: [ONCE_KEY] } : {},
    pages: Array.from({ length: tabs }, (_, t) => pageSpec(r, t)),
    steps: Array.from({ length: 2 + Math.floor(r() * 7) }, () => pick(r, STEPS)),
    vetoSeed: Math.floor(r() * 2 ** 31),
  };
}

async function play(version, s) {
  const v = VERSIONS[version];
  const sources = version === 'v1.6.0' ? v.sources : sourcesWithGate(ORACLE_GATE);
  const clock = { now: 1e12 };
  const store = makeStore(s.sync, s.local);
  const decide = rng(s.vetoSeed);
  const tabs = s.pages.map(parts => {
    H.makeDocument();
    const doc = $();
    traceVetoes(doc);
    const fx = H.fixture();
    const { pending } = buildPage(fx, parts);
    installBridge(v.bridge, pending, undefined, doc);
    const tab = { doc, fx, passed: [] };
    tab.globals = { __oracle: ({ target }) => { const ok = decide() < 0.6; if (ok) tab.passed.push([fx.labelOf(target) || '?', fx.decisionOf(target) || '?']); return ok; } };
    tab.env = loadContent(sources, { doc, store, clock, globals: tab.globals });
    return tab;
  });
  const scan = async tab => { tab.env.ctx.refill(); tab.env.ctx.scan(); await settle(); };
  for (const tab of tabs) { await scan(tab); await scan(tab); }
  let at = 0;
  for (const step of s.steps) {
    const tab = tabs[at];
    if (step === 'scan') await scan(tab);
    else if (step.startsWith('advance')) clock.now += Number(step.split(' ')[1]);
    else if (step === 'remove panel') for (const el of tab.doc.querySelectorAll('[data-hatch-approval-surface="panel"]')) el.closest('section')?.remove();
    else if (step === 'reload') {
      tab.env.unload();
      tab.env = loadContent(sources, { doc: tab.doc, store, clock, globals: tab.globals });
      await scan(tab);
    } else if (step === 'other tab') at = (at + 1) % tabs.length;
  }
  for (const tab of tabs) await scan(tab);
  return { tabs, store };
}

test('seeded non-interference: whatever the gate vetoes, content.js intends exactly v1.6.0\'s clicks', skip, async t => {
  const totals = { scripts: 0, intents: 0, vetoed: 0, items: 0, tabs2: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const s = scriptOf(seed);
    const before = await play('v1.6.0', s);
    const after = await play('HEAD', s);
    const where = `seed ${seed}: ${JSON.stringify(s)}`;
    after.tabs.forEach((tab, t) => {
      const v160 = before.tabs[t].doc.trace;
      // The same element and the same approval and option, in the same order
      const intent = e => [e.label, e.decision];
      assert.deepEqual(tab.doc.trace.map(intent), v160.map(intent), where);
      // Preview rows are expanded, not decided, and never reach the gate
      assert.deepEqual(tab.doc.trace.filter(e => !e.vetoed && e.label !== 'preview').map(intent), tab.passed, where);
      assert.deepEqual(tab.env.pending(), before.tabs[t].env.pending(), where);
      totals.intents += v160.length;
      totals.vetoed += tab.doc.trace.filter(e => e.vetoed).length;
      totals.items += v160.filter(e => e.label.startsWith('item:')).length;
    });
    assert.deepEqual(after.store.allowOnceWrites, before.store.allowOnceWrites, where);
    totals.scripts++;
    if (s.pages.length > 1) totals.tabs2++;
  }
  t.diagnostic(JSON.stringify(totals));
  // The scripts reach what they are meant to: clicks, vetoes, dropdown items and two tabs
  assert.ok(totals.intents > 200 && totals.vetoed > 50 && totals.items > 10 && totals.tabs2 > 30, JSON.stringify(totals));
});
