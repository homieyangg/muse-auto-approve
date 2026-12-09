'use strict';

// The approvals panel copy and its "more allow options" menu behind the click gate. content.js decides as 1.6.0 does; the
// gate reads approval data right before the click and may only veto. HEAD must never click an element (or take a decision)
// v1.6.0 would not
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./harness/muse.js');

const {
  $, CHAT, UPLOAD, opt, ONCE, SITE_ALWAYS, DOMAIN_ALWAYS, BROAD_ALWAYS, DENY,
  approval, CARDS, chatCopy, panelCopy, panelBatch, previewRow, run, settle, describeClicks, subset, VERSIONS,
} = H;
const skip = { skip: !H.V160_ALL && 'v1.6.0 is not in this clone' };

const TRUSTING = { mode: 'all', includeActions: true };
const ALWAYS_ON = { ...TRUSTING, preferAlways: true };
const UPLOAD_CARD = CARDS['upload (recorded shape)'];
const KOREAN_CARD = CARDS['upload, labels 1.6.0 cannot read'];
const ID = 'appr-test-panel-2';
const OTHER = 'appr-test-panel-3';
const ONCE_KEY = `${UPLOAD}@tmpfiles.org|${CHAT}`;
const NONE = {};
const PRIMARY = { 'panel:primary': 1 };

// --- Steps after the first two scans: scan, advance the clock, drop a copy, or anything else on the run ---

async function runSteps(version, fixture, extra = {}) {
  const clock = { now: 1e12 };
  const r = await run(version, fx => fixture.build(fx, clock), fixture.sync, { ...fixture.opts, ...extra, clock });
  for (const step of fixture.steps || []) {
    r.env.ctx.refill();
    if (step === 'scan') r.env.ctx.scan();
    else if (step.advance) clock.now += step.advance;
    else if (step.do) step.do(r);
    await settle();
  }
  return { ...r, clicks: r.fx.clicks(), decisions: r.fx.decisions(), pending: r.env.pending(), opened: r.fx.opened };
}

// HEAD against v1.6.0 on one fixture: never an element or a decision v1.6.0 did not click, and exactly `expected`
async function versus(fixture, expected) {
  const before = await runSteps('v1.6.0', fixture);
  const after = await runSteps('HEAD', fixture);
  assert.ok(subset(after.clicks, before.clicks), `${fixture.name}: HEAD clicks more: ${describeClicks(after.clicks)} vs ${describeClicks(before.clicks)}`);
  assert.ok(subset(after.decisions, before.decisions), `${fixture.name}: HEAD decides more`);
  if (expected) assert.deepEqual(after.clicks, expected, `${fixture.name}: v1.6.0 ${describeClicks(before.clicks)}`);
  return { before, after };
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

function matrixFixtures() {
  const out = [];
  for (const [cardName, card] of Object.entries(CARDS)) {
    for (const [surface, place] of Object.entries(SURFACES)) {
      for (const [setupName, setup] of Object.entries(setups(card))) {
        for (const preferAlways of [true, false]) {
          out.push({
            name: `${cardName} | ${surface} | ${setupName} | preferAlways ${preferAlways ? 'on' : 'off'}`,
            build: fx => {
              const a = card.approval('appr-test-panel-1');
              place(fx, card, a);
              return { pending: [a] };
            },
            sync: { ...setup, preferAlways },
          });
        }
      }
    }
  }
  return out;
}

// Rows where HEAD clicks less than v1.6.0: the task-wide grant on a panel copy that has a menu trigger is not a whitelisted
// once and is not sent down the text rules (they need no menu). With the panel copy first, v1.6.0 clicks it and skips the
// chat copy for 5 s, so HEAD clicks neither
const GRANT_TRUSTED = ['action rule by policy', 'action rule by title', 'permission-type rule (activity Trust)', 'trusted chat', 'mode all, includeActions on'];
const grantRows = surface => GRANT_TRUSTED.flatMap(s => ['on', 'off'].map(p => `task-wide web access, panel copy with a menu trigger | ${surface} | ${s} | preferAlways ${p}`));
const EXPECTED_LESS = new Set([...grantRows('panel'), ...grantRows('panel + chat')]);

test('parity matrix: HEAD never clicks what v1.6.0 would not, on chat, panel and dropdown', skip, async t => {
  const rows = [];
  for (const fixture of matrixFixtures()) {
    const { before, after } = await versus(fixture);
    rows.push({ label: fixture.name, before: before.clicks, after: after.clicks });
  }
  const less = rows.filter(r => JSON.stringify(r.after) !== JSON.stringify(r.before));
  for (const row of less) t.diagnostic(`less: ${row.label}: v1.6.0 ${describeClicks(row.before)}, HEAD ${describeClicks(row.after)}`);
  assert.deepEqual(less.map(r => r.label).sort(), [...EXPECTED_LESS].sort());
  // The rows exercise the dropdown: the always item 1.6.0 clicks by text is let through on clean data
  const item = rows.find(r => r.label === 'upload (recorded shape) | panel | mode all, includeActions off | preferAlways on');
  assert.deepEqual([item.before, item.after], [{ 'item:一律允許上傳到此網站': 1 }, { 'item:一律允許上傳到此網站': 1 }]);
  // Where 1.6.0 cannot read the item label it clicks Allow once on the panel, and so does HEAD: no language coverage added
  const korean = rows.find(r => r.label === 'upload, labels 1.6.0 cannot read | panel | mode all, includeActions off | preferAlways on');
  assert.deepEqual([korean.before, korean.after], [PRIMARY, PRIMARY]);
  // PR #18: the task-wide card without a menu is clicked on the panel exactly as on v1.6.0
  const grant = rows.find(r => r.label === 'task-wide web access (PR #18) | panel | action rule by policy | preferAlways on');
  assert.deepEqual([grant.before, grant.after], [PRIMARY, PRIMARY]);
});

// --- Negative fixtures on the panel copy, for a trusting setup, with Prefer "Always allow" on and off ---

const panelOf = (options, spec = {}, pendingOptions = options) => fx => {
  const a = approval({ id: ID, options });
  const built = panelCopy(fx, UPLOAD_CARD, a, spec);
  return { pending: [pendingOptions === options ? a : approval({ id: ID, options: pendingOptions })], el: built.el };
};

async function compare(name, build, expected, sync = TRUSTING, opts = {}) {
  const out = {};
  for (const p of ['on', 'off']) out[p] = await versus({ name: `${name}, preferAlways ${p}`, build, sync: { ...sync, preferAlways: p === 'on' }, opts }, expected[p]);
  return out;
}

const gateState = r => r.built.el.getAttribute('data-maa-gate-state');

const NEGATIVES = {
  'control: the recorded upload card clicks the always item, or Allow once with Prefer "Always allow" off': [panelOf([ONCE, SITE_ALWAYS, DENY]), { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY }],
  'a broad always option in the dropdown': [panelOf([ONCE, BROAD_ALWAYS, DENY]), { on: NONE, off: PRIMARY }],
  'two always options of one kind with different marks': [panelOf([ONCE, SITE_ALWAYS, DOMAIN_ALWAYS, DENY]), { on: NONE, off: PRIMARY }],
  'two always options of one kind with the same mark': [panelOf([ONCE, SITE_ALWAYS, { ...SITE_ALWAYS, labelText: '一律允許上傳到此網站（2）' }, DENY]), { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY }],
  'an unknown option kind': [panelOf([ONCE, opt('allow_for_project', 'allow_for_project', '一律允許此專案'), SITE_ALWAYS, DENY]), { on: NONE, off: NONE }],
  'an unknown kind only in a menu item key': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${ID}-compact-allow-0-allow_forever`, label: '一律允許上傳到此網站' }] }), { on: NONE, off: PRIMARY }],
  'a menu item keyed to another id': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站' }] }), { on: NONE, off: PRIMARY }],
  'a card missing from pending still reads': [fx => { panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] })); return { pending: [] }; }, { on: { 'item:一律允許上傳到此網站': 1 }, off: PRIMARY }],
  'an always option first': [panelOf([SITE_ALWAYS, ONCE, DENY]), { on: NONE, off: NONE }],
  'two allow_once options': [panelOf([ONCE, opt('allow_once', 'allow_once', '允許此網域', 'destination_domain'), DENY]), { on: NONE, off: NONE }],
  'deny first': [panelOf([DENY, ONCE, SITE_ALWAYS]), { on: NONE, off: NONE }],
  'a primary carrying a key': [panelOf([ONCE, SITE_ALWAYS, DENY], { primaryKey: `${ID}-cta-0-allow_once` }), { on: NONE, off: NONE }],
  'the pending entry offers a broad always': [panelOf([ONCE, SITE_ALWAYS, DENY], {}, [ONCE, BROAD_ALWAYS, DENY]), { on: NONE, off: NONE }],
  'the pending entry offers another scope': [panelOf([ONCE, SITE_ALWAYS, DENY], {}, [ONCE, DOMAIN_ALWAYS, DENY]), { on: NONE, off: NONE }],
  'the pending entry has []': [panelOf([ONCE, SITE_ALWAYS, DENY], {}, []), { on: NONE, off: NONE }],
  'a menu item whose own approval is broad': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${ID}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站', own: approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] }) }] }), { on: NONE, off: PRIMARY }],
  'only the pending entry has data': [fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    panelCopy(fx, UPLOAD_CARD, a, { props: { approval: { ...a, serverPresentation: { ...a.serverPresentation, decisionOptions: null } } } });
    return { pending: [a] };
  }, { on: NONE, off: NONE }],
  'an open menu that lingers with a foreign item vetoes Allow once too': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '其他選項' }], linger: true }), { on: NONE, off: PRIMARY }],
  'a stale menu from another approval': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '一律允許上傳到此網站', own: approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] }), ownAt: 3 }] }), { on: NONE, off: PRIMARY }],
  'a deny key with the wrong index': [panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [`${ID}-compact-deny-1-deny`] }), { on: NONE, off: NONE }],
  'a deny key naming another approval': [panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [`${OTHER}-compact-deny-0-deny`] }), { on: NONE, off: NONE }],
  'a deny without its key': [panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: [null] }), { on: NONE, off: NONE }],
  'a purchase approval': [fx => {
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } });
    panelCopy(fx, UPLOAD_CARD, a);
    return { pending: [a] };
  }, { on: NONE, off: NONE }],
  'compact batch items on the panel are never clicked': [fx => panelBatch(fx), { on: NONE, off: NONE }],
  'cta batch items on the panel': [fx => panelBatch(fx, { cta: true }), { on: NONE, off: NONE }],
  'a primary with a key that is neither compact nor cta': [panelOf([ONCE, SITE_ALWAYS, DENY], { primaryKey: 'other-action' }), { on: NONE, off: NONE }],
  'a deny with a key that is neither compact nor cta': [panelOf([ONCE, SITE_ALWAYS, DENY], { denyKeys: ['deny-button'] }), { on: NONE, off: NONE }],
  'a dropdown item without a key': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: null, label: '其他選項' }] }), { on: NONE, off: PRIMARY }],
  'a clean item without 1.6.0\'s wording: Allow once as on 1.6.0': [panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${ID}-compact-allow-0-allow_always`, label: '其他選項' }] }), { on: PRIMARY, off: PRIMARY }],
};

for (const [name, [build, expected]] of Object.entries(NEGATIVES)) {
  test(`panel: ${name}`, skip, async () => {
    await compare(name, build, expected);
  });
}

test('decisionOptions null, {}, [] or not a list on the card\'s approval or a source: nothing is clicked', skip, async () => {
  for (const options of [null, {}, []]) {
    const build = fx => {
      const a = approval({ id: ID, options });
      panelCopy(fx, UPLOAD_CARD, { ...a, serverPresentation: { ...a.serverPresentation, decisionOptions: [ONCE, SITE_ALWAYS, DENY] } }, { props: { approval: a } });
      return { pending: [a] };
    };
    await compare(JSON.stringify(options), build, { on: NONE, off: NONE });
  }
  for (const options of [{}, 'allow_once', 0]) {
    const { on, off } = await compare(JSON.stringify(options), panelOf([ONCE, SITE_ALWAYS, DENY], {}, options), { on: NONE, off: NONE });
    assert.equal(gateState(on.after), 'anomalous');
    assert.equal(gateState(off.after), 'anomalous');
  }
});

test('a broad item is vetoed, the approval is not listed as waiting (as on v1.6.0), and the menu reopens only after 5 s', skip, async () => {
  const fixture = { name: 'broad', build: panelOf([ONCE, BROAD_ALWAYS, DENY]), sync: ALWAYS_ON, steps: [{ advance: 5100 }, 'scan'] };
  const { before, after } = await versus(fixture, NONE);
  assert.deepEqual(before.clicks, { 'item:一律允許所有動作': 2 });
  assert.deepEqual(after.pending, before.pending);
  assert.equal(after.opened, 2);
  // The veto is accounted as a click muse ignored, without an 'allowed' row or the counter
  assert.equal(before.store.local.approvals, 2);
  assert.equal(after.store.local.approvals, 0);
  assert.deepEqual(after.store.local.log.filter(e => e.result === 'allowed'), []);
});

test('preview rows are expanded as on v1.6.0 and no decision button is clicked through them', skip, async () => {
  const build = fx => {
    const untrusted = approval({ id: OTHER, policy: 'connector.example.other', host: 'example', preview: '', options: [ONCE, DENY] });
    panelCopy(fx, { question: '要傳送訊息嗎？', title: '要傳送訊息嗎', policy: 'connector.example.other' }, untrusted);
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    previewRow(fx, UPLOAD_CARD, a);
    return { pending: [untrusted, a] };
  };
  const sync = { actions: [{ id: 'a1', title: '', policy: UPLOAD, site: 'tmpfiles.org', chats: [], on: true }] };
  for (const preferAlways of [true, false]) {
    const { before, after } = await versus({ name: 'preview', build, sync: { ...sync, preferAlways } });
    assert.deepEqual(after.clicks, before.clicks, `preferAlways ${preferAlways}`);
    assert.deepEqual(after.clicks, { preview: 1 });
  }
});

// --- The gate's fresh read right before the click, including the asynchronous menu item ---

test('the menu item is re-checked on fresh data right before its click', skip, async () => {
  const cases = {
    'the option turns broad while the menu is open': (_el, a) => { if (doc().querySelector('[role="menu"]')) a.serverPresentation.decisionOptions[1] = BROAD_ALWAYS; },
    'bridge.js stops answering once the menu is open': (_el, _a, kind) => (kind === 'gate' && doc().querySelector('[role="menu"]') ? false : undefined),
    'the card now holds another approval': (_el, a) => { if (doc().querySelector('[role="menu"]')) a.approvalId = OTHER; },
  };
  for (const [name, change] of Object.entries(cases)) {
    let a = null;
    const build = fx => {
      a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
      panelCopy(fx, UPLOAD_CARD, a);
      return { pending: [] };
    };
    const result = await run('HEAD', build, ALWAYS_ON, { onMark: (el, kind) => change(el, a, kind) });
    assert.deepEqual(result.clicks, {}, name);
  }
});

const doc = () => $();

test('a menu item answered by an earlier read, or for another approval, is vetoed', skip, async () => {
  const build = fx => {
    panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }));
    return { pending: [] };
  };
  const control = await run('HEAD', build, ALWAYS_ON);
  assert.deepEqual(control.clicks, { 'item:一律允許上傳到此網站': 1 }, 'control');
  // The card echoes this request, but its items keep the token of an earlier read
  const stale = await run('HEAD', build, ALWAYS_ON, {
    onMark: (el, kind) => {
      if (kind !== 'gate' || !doc().querySelector('[role="menuitem"]')) return undefined;
      const token = el.getAttribute('data-maa-gate-request');
      el.setAttribute('data-maa-gate-request', 'earlier');
      VERSIONS.HEAD.bridge.answerGate(el, undefined, () => null);
      el.setAttribute('data-maa-gate-marked', token);
      return false;
    },
  });
  assert.deepEqual(stale.clicks, {});
  const otherId = await run('HEAD', build, ALWAYS_ON, {
    onMark: (el, kind) => {
      const item = doc().querySelector('[role="menuitem"]');
      if (kind !== 'gate' || !item) return undefined;
      VERSIONS.HEAD.bridge.answerGate(el, undefined, () => null);
      item.setAttribute('data-maa-gate-id', OTHER);
      return false;
    },
  });
  assert.deepEqual(otherId.clicks, {});
});

test('the gate read of the recorded panel shape, and 1.6.0\'s attributes left as 1.6.0 writes them', () => {
  H.makeDocument();
  const fx = H.fixture();
  const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
  const { el, primary, trigger } = panelCopy(fx, UPLOAD_CARD, a);
  const { bridge } = VERSIONS.HEAD;
  bridge.markItem(el, undefined, () => a);
  assert.equal(el.getAttribute('data-maa-state'), null);
  assert.equal(primary.getAttribute('data-maa-option-kind'), null);
  trigger.dispatchEvent({ type: 'pointerdown' });
  el.setAttribute('data-maa-gate-request', 't1');
  assert.equal(bridge.answerGate(el, undefined, () => a), true);
  assert.deepEqual(['data-maa-gate-id', 'data-maa-gate-state', 'data-maa-gate-policy', 'data-maa-gate-marked'].map(n => el.getAttribute(n)), [ID, 'clean', UPLOAD, 't1']);
  assert.deepEqual([primary.getAttribute('data-maa-gate-kind'), primary.getAttribute('data-maa-gate-label-kind')], ['allow_once', 'allow_once']);
  assert.equal(trigger.getAttribute('data-maa-gate-kind'), null);
  const item = doc().querySelector('[role="menuitem"]');
  assert.deepEqual(['data-maa-gate-kind', 'data-maa-gate-label-kind', 'data-maa-gate-scope', 'data-maa-gate-id', 'data-maa-gate-marked'].map(n => item.getAttribute(n)),
    ['allow_always', 'allow_always_scoped', 'destination', ID, 't1']);
  for (const node of [el, primary, item]) assert.deepEqual([...node.attrs.keys()].filter(n => n.startsWith('data-maa-') && !n.startsWith('data-maa-gate-') && !['data-maa-approval-id', 'data-maa-policy', 'data-maa-site', 'data-maa-host'].includes(n)), []);
  // Without card-side data the item and the card carry nothing that may be clicked, and nothing from the earlier read
  a.serverPresentation.decisionOptions = null;
  el.setAttribute('data-maa-gate-request', 't2');
  bridge.answerGate(el, undefined, () => approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] }));
  assert.equal(el.getAttribute('data-maa-gate-state'), 'anomalous');
  assert.deepEqual([item.getAttribute('data-maa-gate-kind'), item.getAttribute('data-maa-gate-id'), item.getAttribute('data-maa-gate-marked')], [null, null, null]);
  // Off the panel nothing is read and nothing echoed
  el.setAttribute('data-hatch-approval-surface', 'chat');
  el.setAttribute('data-maa-gate-request', 't3');
  assert.equal(bridge.answerGate(el, undefined, () => a), false);
  assert.equal(el.getAttribute('data-maa-gate-marked'), null);
});

test('the gate read takes every approval prop on a fiber whatever their order, while 1.6.0\'s attributes keep its first-prop read', () => {
  for (const otherFirst of [false, true]) {
    H.makeDocument();
    const fx = H.fixture();
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    const b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY] });
    const { el } = panelCopy(fx, UPLOAD_CARD, a, { props: otherFirst ? { other: b, approval: a } : { approval: a, other: b } });
    const { bridge } = VERSIONS.HEAD;
    bridge.markItem(el, undefined, () => a);
    assert.equal(el.getAttribute('data-maa-approval-id'), otherFirst ? OTHER : ID);
    el.setAttribute('data-maa-gate-request', 't');
    assert.equal(bridge.answerGate(el, undefined, () => a), true);
    assert.deepEqual(['data-maa-gate-id', 'data-maa-gate-state', 'data-maa-gate-marked'].map(n => el.getAttribute(n)), [null, null, 't'], `other first: ${otherFirst}`);
  }
});

// --- Regression fixtures: the review rounds' repro scripts (repro-27, repro-27-r2) ---

const removePanel = r => r.doc.querySelector('[data-hatch-approval-surface="panel"]').closest('section').remove();

const REPROS = [
  // repro-27/review.js
  { name: 'mixed-copies', build: fx => { const a = KOREAN_CARD.approval(ID); panelCopy(fx, KOREAN_CARD, a, { denyKeys: [null] }); chatCopy(fx, KOREAN_CARD, a); return { pending: [a] }; }, sync: ALWAYS_ON },
  { name: 'dropdown-refused-chat-after', build: fx => { const a = approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] }); panelCopy(fx, UPLOAD_CARD, a); chatCopy(fx, UPLOAD_CARD, a); return { pending: [a] }; }, sync: ALWAYS_ON },
  { name: 'once-two-approvals', build: fx => { const a = UPLOAD_CARD.approval(ID), b = UPLOAD_CARD.approval(OTHER); panelCopy(fx, UPLOAD_CARD, a, { denyKeys: [null] }); panelCopy(fx, UPLOAD_CARD, b); return { pending: [a, b] }; }, sync: { preferAlways: false }, opts: { local: { allowOnce: [ONCE_KEY] } } },
  { name: 'malformed-source', build: fx => { panelCopy(fx, UPLOAD_CARD, UPLOAD_CARD.approval(ID)); return { pending: [approval({ id: ID, options: {} })] }; }, sync: ALWAYS_ON },
  { name: 'primary-other-key', build: fx => { const a = UPLOAD_CARD.approval(ID); panelCopy(fx, UPLOAD_CARD, a, { primaryKey: 'other-action' }); return { pending: [a] }; }, sync: { ...TRUSTING, preferAlways: false } },
  { name: 'trigger-source', build: fx => { const a = UPLOAD_CARD.approval(ID); const { trigger } = panelCopy(fx, UPLOAD_CARD, a); trigger.__reactFiber$test.return.memoizedProps = { approval: approval({ id: ID, options: [ONCE, BROAD_ALWAYS, DENY] }) }; return { pending: [a] }; }, sync: ALWAYS_ON },
  { name: 'immediate-close', build: panelOf([ONCE, SITE_ALWAYS, DENY], { items: [{ key: `${OTHER}-compact-allow-0-allow_always`, label: '其他選項' }] }), sync: ALWAYS_ON },
  // repro-27/extra.js, purchase.js (and their r2 copies)
  { name: 'same-kind-two-scopes', build: fx => { const a = approval({ id: ID, options: [ONCE, { ...SITE_ALWAYS, labelText: '這個網站' }, DOMAIN_ALWAYS, DENY] }); panelCopy(fx, UPLOAD_CARD, a); chatCopy(fx, UPLOAD_CARD, a); return { pending: [a] }; }, sync: ALWAYS_ON },
  { name: 'deny-first-localized', build: fx => { const a = KOREAN_CARD.approval(ID); const [once, always, deny] = a.serverPresentation.decisionOptions; a.serverPresentation.decisionOptions = [deny, once, always]; a.decisionOptions = [deny.kind, once.kind, always.kind]; panelCopy(fx, KOREAN_CARD, a); chatCopy(fx, KOREAN_CARD, a); return { pending: [a] }; }, sync: ALWAYS_ON },
  { name: 'once-two-surfaces', build: fx => { const a = approval({ id: ID, options: [DENY, ONCE, SITE_ALWAYS] }), b = UPLOAD_CARD.approval(OTHER); panelCopy(fx, UPLOAD_CARD, a); chatCopy(fx, UPLOAD_CARD, b); return { pending: [a, b] }; }, sync: { preferAlways: false }, opts: { local: { allowOnce: [ONCE_KEY] } } },
  { name: 'once-two-surfaces, purchase', build: fx => { const a = approval({ id: ID, options: [DENY, ONCE, SITE_ALWAYS] }), b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } }); panelCopy(fx, UPLOAD_CARD, a); chatCopy(fx, UPLOAD_CARD, b); return { pending: [a, b] }; }, sync: { preferAlways: false }, opts: { local: { allowOnce: [ONCE_KEY] } } },
  { name: 'depth12-foreign', build: fx => {
    const a = UPLOAD_CARD.approval(ID);
    const { trigger } = panelCopy(fx, UPLOAD_CARD, a);
    doc().addEventListener('pointerdown', e => {
      if (e.target !== trigger) return;
      let k = doc().querySelector('[role="menuitem"]').__reactFiber$test;
      while (!k.key) k = k.return;
      k.memoizedProps.approval = UPLOAD_CARD.approval(OTHER);
    });
    return { pending: [a] };
  }, sync: ALWAYS_ON },
  // repro-27/batch.js
  { name: 'preview-extra', build: fx => {
    const untrusted = approval({ id: OTHER, options: [DENY, ONCE] });
    panelCopy(fx, UPLOAD_CARD, untrusted);
    const a = approval({ id: ID, options: [ONCE, SITE_ALWAYS, DENY] });
    previewRow(fx, UPLOAD_CARD, a);
    return { pending: [untrusted, a] };
  }, sync: ALWAYS_ON },
  { name: 'batch-first-unreadable', build: fx => { const r = panelBatch(fx); doc().querySelector('[data-hatch-approval-primary-action]').__reactFiber$test.return.return.key = `${ID}-cta-0-allow_once`; return r; }, sync: ALWAYS_ON },
  { name: 'batch-first-unreadable, once', build: fx => { const r = panelBatch(fx); doc().querySelector('[data-hatch-approval-primary-action]').__reactFiber$test.return.return.key = `${ID}-cta-0-allow_once`; return r; }, sync: { ...TRUSTING, preferAlways: false } },
  // repro-27-r2/added.js (review differential checks)
  { name: 'duplicate row inside batch', build: fx => { panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, DENY] }), { denyKeys: [null] }); return panelBatch(fx); }, sync: { ...TRUSTING, preferAlways: false } },
  { name: 'panel closes with chat copy', build: fx => { const a = UPLOAD_CARD.approval(ID); panelCopy(fx, UPLOAD_CARD, a, { denyKeys: [null] }); chatCopy(fx, UPLOAD_CARD, a); return { pending: [a] }; }, sync: { ...TRUSTING, preferAlways: false }, steps: [{ do: removePanel }, 'scan', { advance: 5100 }, 'scan'] },
  { name: 'panel closes with another pending', build: fx => { const a = UPLOAD_CARD.approval(ID); panelCopy(fx, UPLOAD_CARD, a, { denyKeys: [null] }); const b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } }); chatCopy(fx, UPLOAD_CARD, b); return { pending: [a, b] }; }, sync: { preferAlways: false }, opts: { local: { allowOnce: [ONCE_KEY] } }, steps: [{ do: removePanel }, 'scan', { advance: 5100 }, 'scan'] },
  { name: 'panel with combined chat copy', build: fx => {
    panelCopy(fx, UPLOAD_CARD, approval({ id: ID, options: [ONCE, DENY] }), { denyKeys: [null] });
    const batch = panelBatch(fx, { cta: true });
    batch.card.setAttribute('data-hatch-approval-surface', 'chat');
    return batch;
  }, sync: { ...TRUSTING, preferAlways: false }, steps: [{ advance: 1100 }, 'scan', { advance: 5100 }, 'scan'] },
  { name: 'only portal item has options', build: fx => {
    const a = UPLOAD_CARD.approval(ID), itemSource = UPLOAD_CARD.approval(ID);
    const { trigger } = panelCopy(fx, UPLOAD_CARD, a, { items: [{ key: `${ID}-compact-allow-0-allow_always`, label: SITE_ALWAYS.labelText, own: itemSource, ownAt: 12, decision: `${ID}#1` }] });
    trigger.dispatchEvent({ type: 'pointerdown' });
    let keyFiber = doc().querySelector('[role="menuitem"]').__reactFiber$test;
    while (!keyFiber.key) keyFiber = keyFiber.return;
    keyFiber.memoizedProps.approval = itemSource;
    a.serverPresentation.decisionOptions = null;
    return { pending: [] };
  }, sync: ALWAYS_ON },
  ...[false, true].map(otherFirst => ({ name: `two approval props on item${otherFirst ? ', the other first' : ''}`, build: fx => {
    const a = UPLOAD_CARD.approval(ID), b = UPLOAD_CARD.approval(OTHER);
    const { trigger } = panelCopy(fx, UPLOAD_CARD, a);
    doc().addEventListener('pointerdown', e => {
      if (e.target !== trigger) return;
      let f = doc().querySelector('[role="menuitem"]').__reactFiber$test;
      while (!f.key) f = f.return;
      Object.assign(f.memoizedProps, otherFirst ? { otherApproval: b, approval: a } : { approval: a, otherApproval: b });
    });
    return { pending: [a, b] };
  }, sync: ALWAYS_ON })),
  { name: 'non-native menu trigger foreign source', build: fx => {
    const a = UPLOAD_CARD.approval(ID);
    const { trigger } = panelCopy(fx, UPLOAD_CARD, a);
    trigger.tag = 'div';
    trigger.setAttribute('role', 'button');
    trigger.__reactFiber$test.return.memoizedProps = { approval: UPLOAD_CARD.approval(OTHER) };
    return { pending: [a] };
  }, sync: { ...TRUSTING, preferAlways: false } },
];

// What HEAD clicks on each repro: v1.6.0's clicks, minus the vetoed ones
const REPRO_EXPECTED = {
  'mixed-copies': NONE,
  'dropdown-refused-chat-after': NONE,
  'once-two-approvals': NONE,
  'malformed-source': NONE,
  'primary-other-key': NONE,
  'trigger-source': NONE,
  'immediate-close': NONE,
  'same-kind-two-scopes': NONE,
  'deny-first-localized': NONE,
  'once-two-surfaces': NONE,
  'once-two-surfaces, purchase': NONE,
  'depth12-foreign': NONE,
  'preview-extra': NONE,
  'batch-first-unreadable': NONE,
  'batch-first-unreadable, once': NONE,
  'duplicate row inside batch': NONE,
  'panel closes with chat copy': NONE,
  'panel closes with another pending': NONE,
  'panel with combined chat copy': null,
  // The item is this approval's own always option, as v1.6.0 reads it: same element, same decision
  'only portal item has options': { 'item:一律允許上傳到此網站': 1 },
  // repro-27-r3/controls.cjs: an item fiber holding two approvals is vetoed whatever the prop order
  'two approval props on item': NONE,
  'two approval props on item, the other first': NONE,
  'non-native menu trigger foreign source': NONE,
};

for (const fixture of REPROS) {
  test(`repro: ${fixture.name}`, skip, async () => {
    const { before } = await versus(fixture, REPRO_EXPECTED[fixture.name] ?? undefined);
    assert.ok(Object.keys(before.clicks).length, 'v1.6.0 clicks something here');
  });
}

test('a vetoed approval is not clicked through its other copy once 1.6.0\'s 5 s hold expires (sticky)', skip, async () => {
  const fixture = { name: 'sticky', build: REPROS.find(r => r.name === 'panel closes with chat copy').build, sync: { ...TRUSTING, preferAlways: false }, steps: [{ do: removePanel }, { advance: 5100 }, 'scan'] };
  const { before } = await versus(fixture, NONE);
  assert.deepEqual(before.clicks, { 'panel:primary': 1, 'chat:allow_once0': 1 });
  // A card left unread is sticky too
  const unread = { ...fixture, opts: { onMark: (_el, kind) => (kind === 'gate' ? false : undefined) }, build: fx => { const a = UPLOAD_CARD.approval(ID); panelCopy(fx, UPLOAD_CARD, a); chatCopy(fx, UPLOAD_CARD, a); return { pending: [a] }; } };
  const r = await versus(unread, NONE);
  assert.deepEqual(r.before.clicks, { 'panel:primary': 1, 'chat:allow_once0': 1 });
});

// --- Regression fixtures: repro-27-r3/review.cjs ---

// A panel batch [A, B] (vetoed: a batch item), or a single panel card the gate cannot read, plus a chat copy of A. When the
// page accepts a click on the panel, as muse would, A leaves the pending list and its chat copy goes. The panel then closes
// and 1.6.0's 5 s hold on A runs out
function lifecycle(batch, accept) {
  return {
    name: `lifecycle, ${batch ? 'batch [A, B]' : 'unread single card'}, page ${accept ? 'accepts' : 'ignores'} the panel click`,
    build: fx => {
      const a = UPLOAD_CARD.approval(ID);
      const panel = batch ? panelBatch(fx, { ids: [ID, OTHER] }) : panelCopy(fx, UPLOAD_CARD, a);
      const pending = batch ? panel.pending : [a];
      const chat = chatCopy(fx, UPLOAD_CARD, pending[0]);
      const section = (panel.card || panel.el).closest('section');
      const clicked = fx.clicked;
      fx.clicked = el => {
        clicked(el);
        if (!accept || !section.contains(el)) return;
        chat.remove();
        pending.splice(0, 1);
        if (batch) el.closest('[role="button"]').remove();
        else section.remove();
      };
      return { pending, section };
    },
    sync: { mode: 'all', includeActions: true, preferAlways: false },
    opts: batch ? {} : { onMark: (_el, kind) => (kind === 'gate' ? false : undefined) },
    steps: [{ do: r => r.built.section.remove() }, { advance: 4999 }, 'scan', { advance: 2 }, 'scan'],
  };
}

test('repro-27-r3: a vetoed approval is not clicked on another surface after the panel closes and 5 s pass', skip, async () => {
  for (const batch of [true, false]) {
    for (const accept of [true, false]) {
      const { before } = await versus(lifecycle(batch, accept), NONE);
      assert.deepEqual(before.decisions, accept ? { [`${ID}#0`]: 1 } : { [`${ID}#0`]: 2 });
    }
  }
});

test('repro-27-r3: Allow once after a foreign list is vetoed however long the menu took to close', skip, async () => {
  for (const pause of [0, 2000, 2001, 10000]) {
    const fixture = {
      name: `snapshot, ${pause} ms`,
      build: (fx, clock) => {
        const a = UPLOAD_CARD.approval(ID);
        panelCopy(fx, UPLOAD_CARD, a, { items: [{ key: `${OTHER}-compact-allow-0-allow_always`, label: 'Other option' }] });
        $().addEventListener('keydown', e => { if (e.key === 'Escape') clock.now += pause; });
        return { pending: [a] };
      },
      sync: ALWAYS_ON,
    };
    const { before } = await versus(fixture, NONE);
    // Past 5 s of menu time 1.6.0's next scan clicks again
    assert.deepEqual(Object.keys(before.clicks), ['panel:primary']);
  }
});

// --- Regression fixtures: repro-27-r3/controls.cjs, and the hold across a reload and another tab ---

test('repro-27-r3: one key, A on the panel and a purchase B on chat, reload: the grant is spent and B never decided', skip, async () => {
  const out = {};
  for (const version of ['v1.6.0', 'HEAD']) {
    const clock = { now: 1e12 };
    const r = await run(version, fx => {
      const a = UPLOAD_CARD.approval(ID);
      const b = approval({ id: OTHER, options: [ONCE, SITE_ALWAYS, DENY], extra: { paymentProvider: 'stripe' } });
      const panel = panelCopy(fx, UPLOAD_CARD, a, { denyKeys: [null] });
      return { pending: [a, b], panel, b };
    }, { preferAlways: false }, { clock, local: { allowOnce: [ONCE_KEY] } });
    r.built.panel.el.closest('section').remove();
    chatCopy(r.fx, UPLOAD_CARD, r.built.b);
    H.markPage(VERSIONS[version].bridge, r.doc, r.built.pending);
    clock.now += 5100;
    r.env.unload();
    const env = H.loadContent(VERSIONS[version].sources, { doc: r.doc, store: r.store, clock });
    for (let i = 0; i < 2; i++) { env.ctx.scan(); await settle(); }
    assert.deepEqual(r.store.local.allowOnce, [], version);
    assert.ok(!Object.keys(r.fx.decisions()).some(d => d.startsWith(`${OTHER}#`)), version);
    out[version] = r.fx.decisions();
  }
  assert.deepEqual(out, { 'v1.6.0': { [`${ID}#0`]: 1 }, HEAD: {} });
});

// The lifecycle batch (the page ignoring clicks), the tab reloaded, then 1.6.0's 5 s hold runs out
async function afterReload(version) {
  const clock = { now: 1e12 };
  const fixture = lifecycle(true, false);
  const r = await run(version, fx => fixture.build(fx, clock), fixture.sync, { clock });
  r.env.unload();
  const env = H.loadContent(VERSIONS[version].sources, { doc: r.doc, store: r.store, clock });
  clock.now += 5100;
  env.ctx.scan();
  await settle();
  return { decisions: r.fx.decisions(), store: r.store };
}

test('a vetoed approval stays held after a reload', skip, async () => {
  const before = await afterReload('v1.6.0');
  const after = await afterReload('HEAD');
  assert.deepEqual(before.decisions, { [`${ID}#0`]: 2 });
  assert.deepEqual(after.decisions, {});
  // One storage key per vetoed approval id: B, waiting behind A in the batch, was never vetoed
  assert.deepEqual(Object.keys(after.store.local).filter(k => k.startsWith('gateVetoed:')), [`gateVetoed:${ID}`]);
});

test('a vetoed approval is held in another tab on the same storage, and only that approval', skip, async () => {
  const clock = { now: 1e12 };
  const fixture = lifecycle(true, false);
  const first = await run('HEAD', fx => fixture.build(fx, clock), fixture.sync, { clock });
  assert.deepEqual(first.fx.decisions(), {});
  // A second tab showing chat copies of A and of C, another approval with the same card
  H.makeDocument();
  const fx = H.fixture();
  const a = first.built.pending[0];
  const c = UPLOAD_CARD.approval('appr-test-panel-4');
  chatCopy(fx, UPLOAD_CARD, a);
  chatCopy(fx, UPLOAD_CARD, c);
  H.installBridge(VERSIONS.HEAD.bridge, [a, c]);
  const env = H.loadContent(VERSIONS.HEAD.sources, { store: first.store, clock });
  for (let i = 0; i < 2; i++) { env.ctx.scan(); await settle(); }
  assert.deepEqual(fx.decisions(), { 'appr-test-panel-4#0': 1 });
});

// --- Gate-off identity: with the gate let through, HEAD is v1.6.0 ---

const ALL_FIXTURES = () => [
  ...matrixFixtures(),
  ...Object.entries(NEGATIVES).flatMap(([name, [build]]) => ['on', 'off'].map(p => ({ name: `${name}, ${p}`, build, sync: { ...TRUSTING, preferAlways: p === 'on' } }))),
  ...REPROS,
];

test('gate-off identity: with the gate passing, HEAD\'s click trace and allowOnce writes equal v1.6.0\'s on every fixture', skip, async () => {
  for (const fixture of ALL_FIXTURES()) {
    const before = await runSteps('v1.6.0', fixture);
    const after = await runSteps('HEAD, gate passing', fixture);
    assert.deepEqual(after.trace, before.trace, fixture.name);
    assert.deepEqual(after.store.allowOnceWrites, before.store.allowOnceWrites, fixture.name);
    assert.deepEqual(after.store.local.log.map(e => e.result), before.store.local.log.map(e => e.result), fixture.name);
  }
});

test('the real gate never changes what content.js decides: its intents are v1.6.0\'s clicks on every fixture', skip, async () => {
  for (const fixture of ALL_FIXTURES()) {
    const before = await runSteps('v1.6.0', fixture);
    const after = await runSteps('HEAD, gate traced', fixture);
    const intent = t => [t.label, t.decision];
    assert.deepEqual(after.trace.map(intent), before.trace.map(intent), fixture.name);
    assert.deepEqual(after.store.allowOnceWrites, before.store.allowOnceWrites, fixture.name);
  }
});

// --- Bridge parity: 1.6.0's attributes are the same on every fixture, whatever the gate reads ---

const isLegacyAttr = name => name.startsWith('data-maa-') && !name.startsWith('data-maa-gate-');
function legacyAttrs(d) {
  return d.documentElement.descendants().map(el => [...el.attrs].filter(([n]) => isLegacyAttr(n)).sort());
}

async function bridgeSnapshot(version, fixture) {
  H.makeDocument();
  const d = $();
  const fx = H.fixture();
  const built = fixture.build(fx);
  const { bridge } = VERSIONS[version];
  const pendingById = id => built.pending.find(a => a.approvalId === id) || null;
  const snaps = [];
  const pass = () => { H.markPage(bridge, d, built.pending); snaps.push(legacyAttrs(d)); };
  const ask = () => {
    for (const card of d.querySelectorAll('[data-testid="hatch-inline-approval-card"], [role="button"][aria-expanded]')) {
      card.setAttribute('data-maa-mark-request', 'm');
      H.quiet(() => { if (bridge.markItem(card, undefined, pendingById)) card.setAttribute('data-maa-marked', 'm'); });
      if (bridge.answerGate) {
        card.setAttribute('data-maa-gate-request', 'g');
        H.quiet(() => bridge.answerGate(card, undefined, pendingById));
      }
    }
    snaps.push(legacyAttrs(d));
  };
  pass();
  ask();
  for (const trigger of d.querySelectorAll('[aria-haspopup="menu"]')) trigger.dispatchEvent({ type: 'pointerdown' });
  ask();
  pass();
  ask();
  return snaps;
}

test('bridge parity: the attributes 1.6.0 reads are identical between the two bridges on every fixture', skip, async () => {
  for (const fixture of ALL_FIXTURES()) {
    assert.deepEqual(await bridgeSnapshot('HEAD', fixture), await bridgeSnapshot('v1.6.0', fixture), fixture.name);
  }
});

module.exports = { REPROS, NEGATIVES, ALL_FIXTURES, runSteps };
