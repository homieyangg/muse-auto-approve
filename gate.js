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
  // A list snapshot belongs to the click that opened the menu: content.js waits at most 1 s for the list
  const SNAPSHOT_MS = 2000;
  const STICKY_LIMIT = 500;
  const LEFT_LIMIT = 50;

  // Approval ids whose data positively disagreed with a click (not an unread card): no copy of them is clicked again
  const sticky = new Set();
  // What the gate left for the user, for display only: approval id (or '') -> { reason, at }
  const left = new Map();
  // Menu trigger -> what the fresh read saw in its open list, taken before content.js closes it
  const snapshots = new WeakMap();

  const now = () => Date.now();
  const optionOf = el => ({ kind: el.getAttribute(KIND_ATTR) || '', labelKind: el.getAttribute(LABEL_KIND_ATTR) || '', scope: el.getAttribute(SCOPE_ATTR) || '' });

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

  // Called by content.js when the menu it opened shows its list, before it may close it again
  function noteList(menu, list) {
    const card = menu.closest(PANEL_CARD_SELECTOR);
    if (!card) return;
    const read = readCard(card);
    snapshots.set(menu, { at: now(), read, owned: !!read && allOwned(itemsOf(list), read) });
  }

  function takeSnapshot(menu) {
    const snapshot = menu ? snapshots.get(menu) : null;
    if (menu) snapshots.delete(menu);
    return snapshot && now() - snapshot.at <= SNAPSHOT_MS ? snapshot : null;
  }

  // muse's task-wide web-access card takes 1.6.0's text rules on the panel as on the chat surface (PR #18): its grant is
  // not a whitelisted once, so only this condition lets its primary through
  function textRulesCard(card, read) {
    const buttons = [...card.querySelectorAll(BUTTON_SELECTOR)].map(optionOf);
    return aam.takesTextRules({ state: read.state, policy: read.policy, menu: !!card.querySelector(MENU_SELECTOR), buttons });
  }

  // Why a panel click is vetoed, or null to let it through. positive: the data read disagrees with the click
  function panelVerdict(node, buttons, target, item, snapshot) {
    // Only the card itself: a batch item or a preview row is never let through
    if (!node.matches(CARD_SELECTOR)) return { reason: 'not a card' };
    const id = buttons.approvalId || '';
    const read = readCard(node);
    if (!read || !id || !read.state) return { reason: 'unread' };
    if (read.id !== id) return { reason: 'another approval' };
    if (read.state !== 'clean') return { reason: 'data disagrees', positive: true };
    const open = itemsOf(listOf(buttons.menu));
    if (item) {
      if (!open.includes(item) || !allOwned(open, read)) return { reason: 'menu not of this approval', positive: true };
      if (aam.optionRole(optionOf(item)) !== 'always') return { reason: 'item is not a whitelisted always', positive: true };
    } else {
      const role = target === buttons.always ? 'always' : 'once';
      if (!node.contains(target)) return { reason: 'target outside the card' };
      if (open.length && !allOwned(open, read)) return { reason: 'menu not of this approval', positive: true };
      if (snapshot && !(snapshot.read && snapshot.read.id === id && snapshot.read.state === 'clean' && snapshot.owned)) {
        const positive = !!snapshot.read && snapshot.read.id === id && !!snapshot.read.state;
        return { reason: 'menu not of this approval', positive };
      }
      const textRules = role === 'once' && textRulesCard(node, read);
      if (!textRules && aam.optionRole(optionOf(target)) !== role) return { reason: `target is not a whitelisted ${role}`, positive: true };
    }
    return null;
  }

  function remember(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value);
  }

  // Right before content.js clicks target (a menu item when item is set). false vetoes the click; an open menu is closed
  function allows(node, buttons, target, item) {
    const id = buttons.approvalId || '';
    const snapshot = takeSnapshot(buttons.menu);
    let verdict = id && sticky.has(id) ? { reason: 'vetoed before' } : null;
    if (!verdict && node.closest(PANEL_CARD_SELECTOR)) verdict = panelVerdict(node, buttons, target, item, snapshot);
    if (!verdict) {
      left.delete(id);
      return true;
    }
    if (verdict.positive && id) {
      sticky.add(id);
      if (sticky.size > STICKY_LIMIT) sticky.delete(sticky.values().next().value);
    }
    remember(left, id, { reason: verdict.reason, at: now() }, LEFT_LIMIT);
    if (item) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    console.info('[MAA] click vetoed', id, verdict.reason);
    return false;
  }

  return { allows, noteList, leftForUser: () => new Map(left) };
})();

if (typeof module !== 'undefined') module.exports = AAC;
