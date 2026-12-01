'use strict';

// Rules without a title, saved by Trust on an action or upload activity row: they match by permission type only, merge
// without touching other rules, survive import and export, and get a label wherever action rules are listed
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const AAM = require('../shared.js');
const AAG = require('../guard.js');
const I18N = require('../i18n.js');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
// 1.5.0 main
const MAIN_COMMIT = 'c0b8149';
function mainAAM() {
  try {
    const source = execFileSync('git', ['show', `${MAIN_COMMIT}:shared.js`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const ctx = vm.createContext({ URL });
    vm.runInContext(`${source}\nthis.AAM = AAM;`, ctx);
    return ctx.AAM;
  } catch {
    return null;
  }
}
const MAIN = mainAAM();
const NO_MAIN = !MAIN && `${MAIN_COMMIT} is not in this clone`;

const POST = 'connector.example.post.create';
const SEND = 'connector.example.message.send';
const UPLOAD = AAM.UPLOAD_POLICY;
const plain = value => JSON.parse(JSON.stringify(value));
const settingsWith = patch => ({ ...structuredClone(AAM.SETTINGS_DEFAULTS), ...structuredClone(patch) });
const rule = (id, extra) => ({ id, title: '', chats: [], on: true, ...extra });
const actionCard = (action, policy, chat = 'Chat A', extra = {}) => ({ host: '', chat, title: action, action, policy, site: '', purchase: false, ...extra });
const uploadCard = (site, chat = 'Chat A') => actionCard('Upload a file', UPLOAD, chat, { site });

// Matching

test('a permission-type rule matches its policy whatever the title, and never by title', () => {
  const settings = settingsWith({ actions: [rule('p', { policy: POST })] });
  assert.equal(AAM.isTrusted(settings, actionCard('Post to Example', POST)), true);
  assert.equal(AAM.isTrusted(settings, actionCard('Anything else entirely', POST)), true);
  // Same title as a card it covers, another policy
  assert.equal(AAM.isTrusted(settings, actionCard('Post to Example', SEND)), false);
  // No policy on the card: a title-only card is never matched by a rule without a title
  assert.equal(AAM.isTrusted(settings, actionCard('Post to Example', '')), false);
  // A card with no action (empty title) is never matched, even with the same policy
  assert.equal(AAM.isTrusted(settings, actionCard('', POST)), false);
  assert.equal(AAM.isTrusted(settings, actionCard('', '')), false);
  // Website cards go by site rules only
  assert.equal(AAM.isTrusted(settings, { host: 'a.example', chat: 'Chat A', action: '', policy: POST, site: '' }), false);
  assert.equal(AAM.isTrusted(settingsWith({ actions: [rule('p', { policy: POST, on: false })] }), actionCard('Post', POST)), false);
});

test('a rule with neither title nor policy matches nothing', () => {
  const settings = settingsWith({ actions: [rule('x', {})] });
  for (const c of [actionCard('', ''), actionCard('', POST), actionCard('Post', ''), actionCard('Post', POST)]) assert.equal(AAM.isTrusted(settings, c), false);
});

// One leading www is the same site everywhere in the extension (bareHost), as for the Waiting list's rules and site rules
test('an upload permission-type rule matches the same policy at its site, with or without www, and nothing else', () => {
  const settings = settingsWith({ actions: [rule('u', { policy: UPLOAD, site: 'files.b.example' })] });
  assert.equal(AAM.isTrusted(settings, uploadCard('files.b.example')), true);
  assert.equal(AAM.isTrusted(settings, uploadCard('www.files.b.example')), true);
  assert.equal(AAM.isTrusted(settings, uploadCard('x.files.b.example')), false);
  assert.equal(AAM.isTrusted(settings, uploadCard('b.example')), false);
  assert.equal(AAM.isTrusted(settings, uploadCard('other.example')), false);
  assert.equal(AAM.isTrusted(settings, uploadCard('')), false);
  assert.equal(AAM.isTrusted(settings, actionCard('Upload a file', POST, 'Chat A', { site: 'files.b.example' })), false);
});

test('a permission-type rule keeps to its chats', () => {
  const only = settingsWith({ actions: [rule('p', { policy: POST, chats: ['Chat A'] })] });
  assert.equal(AAM.isTrusted(only, actionCard('Post', POST, 'Chat A')), true);
  assert.equal(AAM.isTrusted(only, actionCard('Post', POST, 'Chat B')), false);
  assert.equal(AAM.isTrusted(only, actionCard('Post', POST, '')), false);
  const any = settingsWith({ actions: [rule('p', { policy: POST })] });
  for (const chat of ['Chat A', 'Chat B', '']) assert.equal(AAM.isTrusted(any, actionCard('Post', POST, chat)), true, chat);
});

test('a permission-type rule never lets a purchase or an action card with no purchase answer through', () => {
  const settings = settingsWith({ actions: [rule('p', { policy: POST })] });
  assert.equal(AAG.canAutoApprove(settings, actionCard('Post', POST), false), true);
  assert.equal(AAG.canAutoApprove(settings, actionCard('Post', POST, 'Chat A', { purchase: true }), false), false);
  assert.equal(AAG.canAutoApprove(settings, actionCard('Post', POST, 'Chat A', { purchase: null }), false), false);
  assert.equal(AAG.canAutoApprove(settings, actionCard('Place an order', POST), false), false);
});

test('1.5.0 on another synced device matches a permission-type rule the same way: by policy, never by title', { skip: NO_MAIN }, () => {
  const lists = [
    [rule('p', { policy: POST })],
    [rule('p', { policy: POST, chats: ['Chat A'] })],
    [rule('u', { policy: UPLOAD, site: 'files.b.example' })],
    [rule('x', {})],
  ];
  const cards = [
    actionCard('Post to Example', POST), actionCard('Post to Example', SEND), actionCard('', POST), actionCard('', ''), actionCard('Post', POST, 'Chat B'),
    uploadCard('files.b.example'), uploadCard('x.files.b.example'), uploadCard(''),
  ];
  for (const actions of lists) {
    for (const c of cards) {
      const settings = settingsWith({ actions });
      assert.equal(AAM.isTrusted(settings, c), MAIN.isTrusted(plain(settings), plain(c)), `${JSON.stringify(actions)} ${JSON.stringify(c)}`);
    }
  }
});

// Merging

const START_LISTS = {
  none: [],
  titled: [rule('a1', { title: 'Post to Example', policy: POST, chats: ['Chat B'] })],
  titledOff: [rule('a1', { title: 'Post to Example', policy: POST, on: false })],
  legacy: [rule('a1', { title: 'Post to Example' })],
  otherPolicy: [rule('a1', { title: 'Send a message', policy: SEND }), rule('p2', { policy: SEND, chats: ['Chat B'] })],
  permission: [rule('p1', { policy: POST, chats: ['Chat B'] })],
  permissionOff: [rule('p1', { policy: POST, chats: ['Chat B'], on: false })],
  upload: [rule('a2', { title: 'Upload a file', policy: UPLOAD, site: 'files.b.example', chats: ['Chat B'] }), rule('u1', { policy: UPLOAD, site: 'files.b.example', sub: true, on: false })],
};
// New rules get a random id
const ids = list => plain(list).map(r => ({ ...r, id: /^[a-z]\d$/.test(r.id) ? r.id : 'NEW' }));

test('the Waiting list (always a title) merges exactly as on 1.5.0, into any list', { skip: NO_MAIN }, () => {
  let checked = 0;
  for (const [name, actions] of Object.entries(START_LISTS)) {
    for (const title of ['Post to Example', 'Send a message', 'Upload a file', 'Something new']) {
      for (const policy of ['', POST, SEND, UPLOAD]) {
        for (const site of policy === UPLOAD ? ['files.b.example', 'other.example'] : ['']) {
          for (const chat of ['', 'Chat A', 'Chat B']) {
            const head = AAM.addActionRule(structuredClone(actions), title, { chat, policy, site });
            const main = MAIN.addActionRule(structuredClone(actions), title, { chat, policy, site });
            assert.deepEqual(ids(head), ids(main), `${name} ${title} ${policy} ${site} ${chat}`);
            const item = { host: '', chat, action: title, policy, site };
            for (const scope of ['action', 'actionChat']) {
              assert.deepEqual(ids(AAM.ruleChange(settingsWith({ actions }), item, scope).actions), ids(MAIN.addActionRule(structuredClone(actions), title, { chat: scope === 'actionChat' ? chat : '', policy, site })));
            }
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked > 300);
});

test('an empty title never merges by title: on 1.5.0 it would overwrite another empty-title rule\'s policy', { skip: NO_MAIN }, () => {
  const actions = [rule('p2', { policy: SEND, chats: ['Chat B'] })];
  const head = AAM.addActionRule(actions, '', { policy: POST, chat: 'Chat A' });
  assert.deepEqual(ids(head), [actions[0], { id: 'NEW', title: '', policy: POST, chats: ['Chat A'], on: true }]);
  const main = MAIN.addActionRule(structuredClone(actions), '', { policy: POST, chat: 'Chat A' });
  assert.deepEqual(ids(main), [{ id: 'p2', title: '', policy: POST, chats: ['Chat B', 'Chat A'], on: true }]);
});

// What a permission-type save (title '') does to each starting list, for "Any chat" ('') and "Only Chat A"
const NEW = (extra = {}) => ({ id: 'NEW', title: '', policy: POST, chats: [], on: true, ...extra });
const EXPECTED = {
  none: { any: [NEW()], only: [NEW({ chats: ['Chat A'] })] },
  // Titled rules with the same policy, on or off, and title-only rules are never touched
  titled: { any: [...START_LISTS.titled, NEW()], only: [...START_LISTS.titled, NEW({ chats: ['Chat A'] })] },
  titledOff: { any: [...START_LISTS.titledOff, NEW()], only: [...START_LISTS.titledOff, NEW({ chats: ['Chat A'] })] },
  legacy: { any: [...START_LISTS.legacy, NEW()], only: [...START_LISTS.legacy, NEW({ chats: ['Chat A'] })] },
  otherPolicy: { any: [...START_LISTS.otherPolicy, NEW()], only: [...START_LISTS.otherPolicy, NEW({ chats: ['Chat A'] })] },
  // The same permission type: "Any" clears its chat limit, "Only" adds the chat
  permission: { any: [rule('p1', { policy: POST })], only: [rule('p1', { policy: POST, chats: ['Chat B', 'Chat A'] })] },
  // Off: back on with the picked chats only, not the ones it had
  permissionOff: { any: [rule('p1', { policy: POST })], only: [rule('p1', { policy: POST, chats: ['Chat A'] })] },
};

test('a permission-type save touches only a rule without a title for the same policy and site', () => {
  for (const [name, { any, only }] of Object.entries(EXPECTED)) {
    const actions = START_LISTS[name];
    assert.deepEqual(ids(AAM.addActionRule(structuredClone(actions), '', { policy: POST })), any, `${name} any`);
    assert.deepEqual(ids(AAM.addActionRule(structuredClone(actions), '', { policy: POST, chat: 'Chat A' })), only, `${name} only`);
  }
});

test('an upload permission-type save merges only into a rule without a title for the same site and no subdomains', () => {
  const actions = START_LISTS.upload;
  // The titled upload rule and the subdomain one stay; a new exact-site rule is added
  const added = AAM.addActionRule(structuredClone(actions), '', { policy: UPLOAD, site: 'files.b.example', chat: 'Chat A' });
  assert.deepEqual(ids(added), [...actions, { id: 'NEW', title: '', policy: UPLOAD, site: 'files.b.example', chats: ['Chat A'], on: true }]);
  const exact = [rule('u2', { policy: UPLOAD, site: 'files.b.example', chats: ['Chat B'] }), rule('u3', { policy: UPLOAD, site: 'other.example' })];
  assert.deepEqual(ids(AAM.addActionRule(structuredClone(exact), '', { policy: UPLOAD, site: 'files.b.example', chat: 'Chat A' })),
    [rule('u2', { policy: UPLOAD, site: 'files.b.example', chats: ['Chat B', 'Chat A'] }), exact[1]]);
});

test('after a permission-type save, nothing is trusted that was not before except that permission type in the picked chats', () => {
  const cards = [];
  for (const chat of ['Chat A', 'Chat B', 'Chat C', '']) {
    for (const [action, policy] of [['Post to Example', POST], ['Post to Example', SEND], ['Post to Example', ''], ['Other', POST], ['Send a message', SEND], ['', POST]]) cards.push(actionCard(action, policy, chat));
    for (const site of ['files.b.example', 'x.files.b.example', 'other.example']) cards.push(uploadCard(site, chat));
  }
  for (const [name, actions] of Object.entries(START_LISTS)) {
    for (const [policy, site] of [[POST, ''], [UPLOAD, 'files.b.example']]) {
      for (const chat of ['', 'Chat A']) {
        const before = settingsWith({ actions });
        const after = settingsWith({ actions: AAM.addActionRule(structuredClone(actions), '', { policy, site, chat }) });
        for (const c of cards) {
          if (AAM.isTrusted(before, c) || !AAM.isTrusted(after, c)) continue;
          const what = `${name} ${policy} "${chat}" -> ${JSON.stringify(c)}`;
          assert.equal(c.policy, policy, what);
          assert.ok(c.action, what);
          if (site) assert.equal(AAM.bareHost(c.site), site, what);
          if (chat) assert.equal(c.chat, chat, what);
        }
      }
    }
  }
});

// Import and export

test('a permission-type rule survives import and export; a rule with neither title nor policy is dropped', () => {
  const raw = {
    actions: [
      rule('p1', { policy: POST, chats: ['Chat A'] }),
      rule('u1', { policy: UPLOAD, site: 'files.b.example' }),
      rule('x1', {}),
      rule('x2', { policy: '' }),
      rule('x3', { policy: '  ' }),
      rule('x4', { policy: 'connector.a b' }),
      rule('x5', { policy: 'c'.repeat(201) }),
      rule('x6', { policy: UPLOAD }),
      rule('x7', { policy: UPLOAD, site: 'not a host' }),
      { id: 'x8', policy: POST, chats: [], on: true },
    ],
  };
  const once = AAM.sanitizeSettings(raw);
  assert.deepEqual(plain(once.actions), [
    { id: 'p1', title: '', policy: POST, on: true, chats: ['Chat A'] },
    { id: 'u1', title: '', policy: UPLOAD, site: 'files.b.example', on: true, chats: [] },
  ]);
  const twice = AAM.sanitizeSettings(JSON.parse(JSON.stringify(once)));
  assert.deepEqual(plain(twice), plain(once));
});

test('old exports import exactly as on 1.5.0, and 1.5.0 drops a permission-type rule on import', { skip: NO_MAIN }, () => {
  const old = {
    mode: 'trusted', includeActions: true,
    sites: [{ id: 's1', host: 'https://www.a.example/x', sub: true, chats: ['Chat A'], on: true }],
    chats: [{ id: 'c1', name: 'Chat A', on: false }],
    actions: [
      { id: 'a1', title: 'Post to Example', chats: [], on: true },
      { id: 'a2', title: 'Send a message', policy: SEND, chats: ['Chat B'], on: false },
      { id: 'a3', title: 'Upload a file', policy: UPLOAD, site: 'files.b.example', sub: true, chats: [] },
      { id: 'a4', title: 'x'.repeat(130), policy: 'p'.repeat(210), chats: [3, 'Chat A'] },
      { id: 'a5', title: '', chats: [] },
      { id: 'a6', title: 7 },
    ],
  };
  assert.deepEqual(plain(AAM.sanitizeSettings(old)), plain(MAIN.sanitizeSettings(old)));
  assert.deepEqual(plain(MAIN.sanitizeSettings({ actions: [rule('p1', { policy: POST })] }).actions), []);
});

// Labels

const LOCALES = I18N.LANGUAGES.map(l => l.code);
const messagesOf = locale => JSON.parse(read(`_locales/${locale}/messages.json`));
const translator = locale => {
  const messages = messagesOf(locale);
  return (key, ...subs) => {
    let text = messages[key].message;
    subs.forEach((sub, i) => { text = text.split(`$${i + 1}`).join(String(sub)); });
    return text;
  };
};

test('permission-type rules are named by their permission type in every locale; titled rules keep their name', () => {
  const expected = {
    en: ['Permission type: connector.example.post.create', 'Upload to files.b.example · Permission type: connector.browser.page.upload'],
    zh_TW: ['權限類型：connector.example.post.create', '上傳到 files.b.example・權限類型：connector.browser.page.upload'],
  };
  for (const locale of LOCALES) {
    const t = translator(locale);
    const action = AAM.actionLabel(rule('p1', { policy: POST }), t);
    const upload = AAM.actionLabel(rule('u1', { policy: UPLOAD, site: 'files.b.example' }), t);
    const uploadSub = AAM.actionLabel(rule('u1', { policy: UPLOAD, site: 'files.b.example', sub: true }), t);
    for (const label of [action, upload, uploadSub]) {
      assert.ok(label.trim(), locale);
      assert.doesNotMatch(label, /\$\d/, locale);
    }
    assert.ok(action.includes(POST), locale);
    assert.ok(upload.includes(UPLOAD) && upload.includes('files.b.example'), locale);
    assert.ok(uploadSub.includes(UPLOAD) && uploadSub !== upload, locale);
    if (expected[locale]) assert.deepEqual([action, upload], expected[locale], locale);
    assert.equal(AAM.actionLabel(rule('a1', { title: 'Post to Example', policy: POST }), t), 'Post to Example');
    assert.equal(AAM.actionLabel(rule('a2', { title: 'Upload a file', policy: UPLOAD, site: 'b.example' }), t), t('uploadTo', 'b.example'));
  }
});

test('the action note says Trust saves the permission type only', () => {
  assert.equal(messagesOf('zh_TW').trustActionNote.message, '只存權限類型：之後同一種權限的卡都會自動允許，不看標題。');
  assert.equal(messagesOf('en').trustActionNote.message, 'Saves the permission type only: later cards with the same permission type are approved, whatever their title.');
  // One leading www is the same site, so the upload note says so instead of promising the exact site
  for (const locale of LOCALES) assert.match(messagesOf(locale).trustUploadNote.message, /www/, locale);
});
