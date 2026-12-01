'use strict';

// Settings changes sent by the popup, the options page and content scripts, applied by background.js one at a time to the
// stored value read right before each write. Pages send what changed, never a list built from their own copy, so two pages
// changing the same list can't drop each other's change. Every change is safe to apply twice: the page retries once
const AAS = (() => {
  const aam = typeof AAM !== 'undefined' ? AAM : require('./shared.js');
  const aat = () => (typeof AAT !== 'undefined' ? AAT : require('./trust.js'));

  // Fields a page may change on an existing rule, per list
  const RULE_FIELDS = { sites: ['host', 'sub', 'chats', 'on'], chats: ['on'], actions: ['site', 'sub', 'chats', 'on'] };
  const SCALARS = ['enabled', 'mode', 'preferAlways', 'openBackground', 'includeActions', 'lang'];

  function fail(message) {
    throw new Error(`settings change: ${message}`);
  }

  function listOf(change) {
    if (!Object.hasOwn(RULE_FIELDS, change.list)) fail(`unknown list ${change.list}`);
    return change.list;
  }

  function text(value, name) {
    if (typeof value !== 'string' || !value) fail(`${name} must be a non-empty string`);
    return value;
  }

  function pick(values, allowed) {
    if (!values || typeof values !== 'object') fail('values missing');
    const keys = Object.keys(values);
    const unknown = keys.find(k => !allowed.includes(k));
    if (unknown) fail(`field ${unknown} can't be set this way`);
    if (!keys.length) fail('nothing to set');
    return values;
  }

  // The options page's new-site form: replaces the rule for the same host (keeping its id and subdomains) or appends one
  function setSiteRule(sites, { id, host, sub, chats }) {
    const existing = sites.find(s => aam.hostMatches({ host: s.host, sub: false }, host));
    const rule = { id: existing ? existing.id : id || aam.newId(), host, sub: !!sub || !!existing?.sub, chats: Array.isArray(chats) ? chats : [], on: true };
    return { patch: { sites: existing ? sites.map(s => (s.id === existing.id ? rule : s)) : [...sites, rule] }, result: rule.id };
  }

  // Returns { patch, result } for one change against the stored settings; patch null means nothing to write
  function plan(settings, change) {
    switch (change?.op) {
      case 'set':
        return { patch: pick(change.values, SCALARS), result: null };
      case 'import':
        return { patch: aam.sanitizeSettings(change.settings), result: null };
      case 'addSiteRule':
        return { patch: { sites: aam.addSiteRule(settings.sites, text(change.host, 'host'), { sub: !!change.sub, chat: change.chat || '' }) }, result: null };
      case 'setSiteRule':
        return setSiteRule(settings.sites, { ...change, host: text(change.host, 'host') });
      case 'addActionRule': {
        const actions = aam.addActionRule(settings.actions, text(change.title, 'title'), { chat: change.chat || '', policy: change.policy || '', site: change.site || '' });
        return { patch: { actions }, result: null };
      }
      case 'addChatRule': {
        const name = text(change.name, 'name');
        const chats = aam.addChatRule(settings.chats, name);
        return { patch: { chats }, result: chats.find(c => c.name === name).id };
      }
      case 'update': {
        const list = listOf(change);
        const fields = pick(change.fields, RULE_FIELDS[list]);
        return { patch: { [list]: settings[list].map(r => (r.id === change.id ? { ...r, ...fields } : r)) }, result: null };
      }
      case 'remove': {
        const list = listOf(change);
        return { patch: { [list]: settings[list].filter(r => r.id !== change.id) }, result: null };
      }
      // Rules saved by older versions only have the title; content.js adds the permission type when it sees the card
      case 'linkActionPolicy': {
        const title = text(change.title, 'title');
        const policy = text(change.policy, 'policy');
        return { patch: { actions: settings.actions.map(a => (a.title === title && !a.policy ? { ...a, policy } : a)) }, result: null };
      }
      default:
        return fail(`unknown op ${change?.op}`);
    }
  }

  // storage is chrome.storage.sync. Trust and its undo keep their own read-then-write in trust.js
  async function apply(storage, change) {
    if (change?.op === 'trust') return aat().trust(storage, change.entry, change.scope);
    if (change?.op === 'undoTrust') return aat().undo(storage, change.change);
    const { patch, result } = plan(await storage.get(aam.SETTINGS_DEFAULTS), change);
    if (patch) await storage.set(patch);
    return result;
  }

  // Runs changes one after another; a failed change rejects only its own promise
  function queue(storage) {
    let tail = Promise.resolve();
    return change => {
      const run = tail.then(() => apply(storage, change));
      tail = run.catch(() => {});
      return run;
    };
  }

  // The chrome.runtime.onMessage handler for { type: 'settings', change }; replies { ok, result } or { ok: false, error }
  function handler(enqueue) {
    return (msg, _sender, sendResponse) => {
      if (msg?.type !== 'settings') return false;
      enqueue(msg.change).then(
        result => sendResponse({ ok: true, result: result ?? null }),
        e => {
          console.error('[MAA] settings change failed', e);
          sendResponse({ ok: false, error: String(e?.message || e) });
        },
      );
      return true;
    };
  }

  return { plan, apply, queue, handler };
})();

if (typeof module !== 'undefined') module.exports = AAS;
