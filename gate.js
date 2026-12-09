'use strict';

// The click gate. content.js decides every click exactly as 1.6.0 does; right before the click this file reads muse's
// approval data fresh and may veto it, nothing more. It never picks a button and never reads or writes content.js's decision
// state. A veto is accounted in content.js like a click muse ignored
const AAC = (() => {
  const aam = typeof AAM !== 'undefined' ? AAM : require('./shared.js');
  const CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]';
  const PANEL_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="panel"]:not([data-hatch-background-approval-surface="true"])`;
  const BUTTON_SELECTOR = 'button, [role="button"]';
  const MENU_SELECTOR = '[aria-haspopup="menu"]';
  const MENU_ITEM_SELECTOR = '[role="menuitem"]';
  // Written by bridge.js only when asked through this event, under names 1.6.0 never reads
  const EVENT = 'maa-gate';
  const REQUEST_ATTR = 'data-maa-gate-request';
  const MARKED_ATTR = 'data-maa-gate-marked';
  const ID_ATTR = 'data-maa-gate-id';
  const POLICY_ATTR = 'data-maa-gate-policy';
  const STATE_ATTR = 'data-maa-gate-state';
  const KIND_ATTR = 'data-maa-gate-kind';
  const LABEL_KIND_ATTR = 'data-maa-gate-label-kind';
  const SCOPE_ATTR = 'data-maa-gate-scope';
  // 1.6.0's own marks, read only: which approval a node holds, and every approval muse still waits on
  const APPROVAL_ID_ATTR = 'data-maa-approval-id';
  const PENDING_ATTR = 'data-maa-pending';
  // One chrome.storage.local key per vetoed approval id, so a reload or another tab holds the same approvals back
  const STICKY_PREFIX = 'gateVetoed:';
  // content.js waits at most 1 s for the list; a list read longer ago than this before the click is not this click's
  const SNAPSHOT_MS = 2000;
  const STICKY_LIMIT = 500;
  const LEFT_LIMIT = 50;

  // Approval id -> { at, pending }: vetoed once, so no copy of it is clicked again on any surface until it has been in
  // muse's pending list (pending) and then left that list and every surface
  const sticky = new Map();
  let loaded = false;
  // What the gate left for the user, for display only: approval id (or '') -> { reason, at }
  const left = new Map();
  // Menu trigger -> this click attempt's menu: whether content.js opened it, and what the fresh read saw in its list
  const attempts = new WeakMap();

  const now = () => Date.now();
  const optionOf = el => ({ kind: el.getAttribute(KIND_ATTR) || '', labelKind: el.getAttribute(LABEL_KIND_ATTR) || '', scope: el.getAttribute(SCOPE_ATTR) || '' });
  const storage = () => (typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.storage : null);

  function store(id, entry) {
    try {
      storage()?.local.set({ [STICKY_PREFIX + id]: entry }).catch(() => {});
    } catch {}
  }

  function unstore(id) {
    try {
      storage()?.local.remove(STICKY_PREFIX + id).catch(() => {});
    } catch {}
  }

  function adopt(key, entry) {
    const id = key.slice(STICKY_PREFIX.length);
    if (!entry || typeof entry !== 'object') sticky.delete(id);
    else sticky.set(id, { at: Number(entry.at) || 0, pending: entry.pending === true || !!sticky.get(id)?.pending });
  }

  if (storage()) {
    storage().local.get(null, stored => {
      for (const [key, entry] of Object.entries(stored || {})) if (key.startsWith(STICKY_PREFIX)) adopt(key, entry);
      loaded = true;
    });
    storage().onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const [key, change] of Object.entries(changes)) if (key.startsWith(STICKY_PREFIX)) adopt(key, change.newValue);
    });
  } else {
    loaded = true;
  }

  // The ids muse still waits on, or null when bridge.js has not found the list
  function pendingIds() {
    const all = document.documentElement.getAttribute(PENDING_ATTR);
    return all === null ? null : new Set(all.split(' ').filter(Boolean));
  }

  // Every approval id a card, batch item or preview row on the page holds, as 1.6.0's marks or the gate's reads saw it
  function shownIds() {
    const ids = new Set();
    for (const el of document.querySelectorAll(`[${APPROVAL_ID_ATTR}], [${ID_ATTR}]`)) {
      for (const name of [APPROVAL_ID_ATTR, ID_ATTR]) if (el.getAttribute(name)) ids.add(el.getAttribute(name));
    }
    return ids;
  }

  function stick(id, pending) {
    if (sticky.has(id)) return;
    const entry = { at: now(), pending: !!pending?.has(id) };
    sticky.set(id, entry);
    store(id, entry);
    if (sticky.size <= STICKY_LIMIT) return;
    const oldest = sticky.keys().next().value;
    sticky.delete(oldest);
    unstore(oldest);
  }

  // The user decided a vetoed approval once it has been seen pending and is now in neither the pending list nor any surface
  function sweep(pending) {
    if (!pending) return;
    let shown = null;
    for (const [id, entry] of [...sticky]) {
      if (pending.has(id)) {
        if (!entry.pending) store(id, Object.assign(entry, { pending: true }));
        continue;
      }
      if (!entry.pending) continue;
      shown ||= shownIds();
      if (shown.has(id)) continue;
      sticky.delete(id);
      left.delete(id);
      unstore(id);
    }
  }

  // Asks bridge.js for a fresh read of a panel card. null when it did not answer this request
  function readCard(card) {
    const token = Math.random().toString(36).slice(2);
    card.setAttribute(REQUEST_ATTR, token);
    card.dispatchEvent(new CustomEvent(EVENT));
    if (card.getAttribute(MARKED_ATTR) !== token) return null;
    return { token, id: card.getAttribute(ID_ATTR) || '', policy: card.getAttribute(POLICY_ATTR) || '', state: card.getAttribute(STATE_ATTR) || '' };
  }

  function listOf(menu) {
    const id = menu?.getAttribute('aria-controls');
    return id ? document.getElementById(id) : null;
  }

  const itemsOf = list => (list ? [...list.querySelectorAll(MENU_ITEM_SELECTOR)] : []);
  // Every item of the list was answered by this read for this approval
  const allOwned = (items, read) => items.every(i => i.getAttribute(ID_ATTR) === read.id && i.getAttribute(MARKED_ATTR) === read.token);

  // Called by content.js as a click attempt starts: whatever an earlier attempt left for this menu is not this one's
  function begin(menu) {
    if (menu) attempts.delete(menu);
  }

  // Called by content.js when this attempt opens the menu, before its list shows
  function noteOpen(menu) {
    attempts.set(menu, { opened: true, list: null });
  }

  // Called by content.js when the menu it opened shows its list, before it may close it again
  function noteList(menu, list) {
    const card = menu.closest(PANEL_CARD_SELECTOR);
    const attempt = attempts.get(menu) || { opened: true, list: null };
    attempts.set(menu, attempt);
    if (!card) return;
    const read = readCard(card);
    attempt.list = { at: now(), read, owned: !!read && allOwned(itemsOf(list), read) };
  }

  // muse's task-wide web-access card takes 1.6.0's text rules on the panel as on the chat surface (PR #18): its grant is
  // not a whitelisted once, so only this condition lets its primary through
  function textRulesCard(card, read) {
    const buttons = [...card.querySelectorAll(BUTTON_SELECTOR)].map(optionOf);
    return aam.takesTextRules({ state: read.state, policy: read.policy, menu: !!card.querySelector(MENU_SELECTOR), buttons });
  }

  // Why Allow once after this attempt opened the menu is vetoed: the list must have been read for this approval, clean,
  // every item its own, and not longer ago than SNAPSHOT_MS. Opened without such a read counts as unread
  function listVerdict(attempt, id) {
    const list = attempt?.opened ? attempt.list : undefined;
    if (list === undefined) return null;
    if (!list || !list.read || now() - list.at > SNAPSHOT_MS) return { reason: 'menu list unread' };
    if (list.read.id !== id || list.read.state !== 'clean' || !list.owned) return { reason: 'menu not of this approval' };
    return null;
  }

  // Why a panel click is vetoed, or null to let it through. Every approval id the fresh read found goes into ids
  function panelVerdict(node, buttons, target, item, attempt, ids) {
    // Only the card itself: a batch item or a preview row is never let through
    if (!node.matches(CARD_SELECTOR)) return { reason: 'not a card' };
    const id = buttons.approvalId || '';
    const read = readCard(node);
    if (read?.id) ids.add(read.id);
    if (!read || !id) return { reason: 'unread' };
    if (read.id !== id) return { reason: 'another approval' };
    if (read.state !== 'clean') return { reason: read.state ? 'data disagrees' : 'no data' };
    const open = itemsOf(listOf(buttons.menu));
    if (item) {
      if (!open.includes(item) || !allOwned(open, read)) return { reason: 'menu not of this approval' };
      if (aam.optionRole(optionOf(item)) !== 'always') return { reason: 'item is not a whitelisted always' };
      return null;
    }
    const role = target === buttons.always ? 'always' : 'once';
    if (!node.contains(target)) return { reason: 'target outside the card' };
    if (open.length && !allOwned(open, read)) return { reason: 'menu not of this approval' };
    const listed = listVerdict(attempt, id);
    if (listed) return listed;
    const textRules = role === 'once' && textRulesCard(node, read);
    if (!textRules && aam.optionRole(optionOf(target)) !== role) return { reason: `target is not a whitelisted ${role}` };
    return null;
  }

  function remember(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value);
  }

  // Right before content.js clicks target (a menu item when item is set). false vetoes the click; an open menu is closed.
  // Every veto holds back each approval the click was meant for or would have landed on, on every surface, until the user
  // decides it
  function allows(node, buttons, target, item) {
    const id = buttons.approvalId || '';
    const attempt = buttons.menu ? attempts.get(buttons.menu) : null;
    const pending = pendingIds();
    sweep(pending);
    const ids = new Set([id, node.getAttribute(APPROVAL_ID_ATTR) || ''].filter(Boolean));
    let verdict = !loaded ? { reason: 'earlier vetoes not loaded yet' } : [...ids].some(i => sticky.has(i)) ? { reason: 'vetoed before' } : null;
    if (!verdict && node.closest(PANEL_CARD_SELECTOR)) verdict = panelVerdict(node, buttons, target, item, attempt, ids);
    if (!verdict) return true;
    for (const i of ids) stick(i, pending);
    remember(left, id, { reason: verdict.reason, at: now() }, LEFT_LIMIT);
    if (item) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    console.info('[MAA] click vetoed', id, verdict.reason);
    return false;
  }

  return { allows, begin, noteOpen, noteList, leftForUser: () => new Map(left), vetoed: () => new Set(sticky.keys()) };
})();

if (typeof module !== 'undefined') module.exports = AAC;
