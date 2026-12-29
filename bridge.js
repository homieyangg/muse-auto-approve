'use strict';

// 跑在 muse 頁面自己的 JS 環境（MAIN world）。content script 在隔離環境讀不到 React 內部資料，
// 這裡把每張審批卡、批次卡每一項、面板預覽列對應的審批 ID 和權限種類，以及全部待審的 ID 寫成 DOM 屬性給它讀
(() => {
  const CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]';
  const ITEM_SELECTOR = `${CARD_SELECTOR}, [aria-expanded]`;
  const MAX_UP = 12;
  const MAX_FIBERS = 50000;
  // Matched against key names, not a fixed list, so checkout kinds muse adds later are still caught
  const PURCHASE_RE = /checkout|purchase|payment/i;
  const MARK_EVENT = 'maa-mark';
  // A newer copy dispatches this to stop the one before it, so the name must stay the same across versions
  const STOP_EVENT = 'maa-bridge-stop';
  const MARK_REQUEST_ATTR = 'data-maa-mark-request';
  const MARKED_ATTR = 'data-maa-marked';
  // Only chat-surface cards are read from approval data; the approvals panel and its "more allow options" menu keep main's
  // text rules
  const CHAT_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="chat"]`;
  const BACKGROUND_SELECTOR = '[data-hatch-background-approval-surface="true"]';
  const MENU_SELECTOR = '[aria-haspopup="menu"]';
  // A row of a combined card
  const ROW_SELECTOR = '[role="button"][aria-expanded]';
  // muse sets this on every single chat card and never on a combined one
  const SINGLE_SELECTOR = '[data-hatch-single-approval="true"]';
  const PRIMARY_SELECTOR = '[data-hatch-approval-primary-action="true"]';
  // The decision key seen on the chat layout's button components a few fibers above each <button>:
  // `<approvalId>-cta-<index>-<kind>`. Searched upward, never at a fixed depth
  const DECISION_KEY_RE = /^(.+)-cta-(\d+)-([a-z_]+)$/;
  // The compact layout (rows of a combined card): deny buttons and the items of the allow menu carry
  // `<approvalId>-compact-<deny|allow>-<index>-<kind>`, the allow button has no key
  const COMPACT_KEY_RE = /^(.+)-compact-(?:allow|deny)-(\d+)-([a-z_]+)$/;
  const COMPACT_KEY_HINT = /-compact-(?:allow|deny)-/;
  const DECISION_KEY_HINT = /-cta-|-compact-(?:allow|deny)-/;
  const KEY_UP = 24;
  const OPTION_ATTRS = { kind: 'data-maa-option-kind', labelKind: 'data-maa-label-kind', scope: 'data-maa-scope', maybe: 'data-maa-option-maybe' };
  const DATA_PATH_ATTR = 'data-maa-data-path';
  const STATE_ATTR = 'data-maa-state';
  const READ_ERROR_ATTR = 'data-maa-read-error';
  // 'compact' for a card or row read in the compact layout
  const LAYOUT_ATTR = 'data-maa-layout';
  let timer = null;
  let queryClient = null;

  function fiberOf(el) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    return key ? el[key] : null;
  }

  function isApproval(v) {
    return !!v && typeof v === 'object' && typeof v.approvalId === 'string';
  }

  // 批次卡每一項和預覽列是單筆，整張卡是陣列
  function approvalsInProps(fiber) {
    const props = fiber?.memoizedProps;
    if (!props || typeof props !== 'object') return null;
    for (const v of Object.values(props)) {
      if (isApproval(v)) return [v];
      if (Array.isArray(v) && v.length && v.every(isApproval)) return v;
    }
    return null;
  }

  const newWalk = () => ({ memo: new Map(), steps: 0 });

  // The DOM node may point at the fiber from the previous render. A fiber is current when it is the current root, or
  // when it (or its alternate) sits among the children of its parent's current version, as React's findCurrentFiberUsingSlowPath
  // does. Returns null when that can't be established (broken tree or step cap reached)
  function currentOf(fiber, walk) {
    if (!fiber) return null;
    if (walk.memo.has(fiber)) return walk.memo.get(fiber);
    let found = null;
    if (!fiber.return) {
      const root = fiber.stateNode?.current;
      if (root && (root === fiber || root === fiber.alternate)) found = root;
    } else {
      const parent = currentOf(fiber.return, walk);
      for (let c = parent?.child; c; c = c.sibling) {
        if (++walk.steps > MAX_FIBERS) break;
        if (c === fiber || c === fiber.alternate) { found = c; break; }
      }
    }
    walk.memo.set(fiber, found);
    return found;
  }

  // 往上找第一個 props 帶審批資料的元件，只讀確認是 current 的 fiber；null means the current tree could not be established
  function approvalsOfFiber(start, walk = newWalk()) {
    let f = currentOf(start, walk);
    if (!f) return null;
    for (let i = 0; i < MAX_UP; i++) {
      const approvals = approvalsInProps(f);
      if (approvals) return approvals;
      if (!f.return) return [];
      f = currentOf(f.return, walk);
      if (!f) return null;
    }
    return [];
  }

  // Every data-maa-* value for a node comes from this one walk; null means unknown
  function marksFor(start, walk) {
    return marksOf(approvalsOfFiber(start, walk));
  }

  function marksOf(approvals) {
    if (!approvals) return null;
    const one = approvals.length === 1 ? approvals[0] : null;
    return {
      approvalId: one?.approvalId || '',
      policy: one?.policySubject || '',
      site: one ? destinationOf(one) : '',
      host: typeof one?.host === 'string' ? one.host : '',
      purchase: approvals.some(isPurchaseApproval),
      found: approvals.length > 0,
    };
  }

  // Upload approvals carry the target in payloadPreview, e.g. "Destination: https://tmpfiles.org"
  function destinationOf(approval) {
    const m = String(approval.payloadPreview ?? '').match(/^Destination:\s*(\S+)/m);
    if (!m) return '';
    try { return new URL(m[1]).hostname; } catch { return ''; }
  }

  function hasValue(v) {
    return v !== null && v !== undefined && v !== false && v !== '' && !(Array.isArray(v) && !v.length);
  }

  // Decided from muse's structured approval data so it works whatever language the card title is in
  function isPurchaseApproval(approval) {
    if (!approval || typeof approval !== 'object') return false;
    if (Object.keys(approval).some(k => PURCHASE_RE.test(k) && hasValue(approval[k]))) return true;
    const p = approval.serverPresentation;
    if (!p || typeof p !== 'object') return false;
    return PURCHASE_RE.test(String(p.payloadType ?? '')) || p.paymentProvider != null || p.purchasePreapproval != null;
  }

  // undefined: the fiber is not current; null: no decision key below the approval component within KEY_UP fibers
  function decisionKeyOf(start, walk) {
    let f = currentOf(start, walk);
    if (!f) return undefined;
    for (let i = 0; i < KEY_UP; i++) {
      if (typeof f.key === 'string' && DECISION_KEY_HINT.test(f.key)) return f.key;
      if (approvalsInProps(f) || !f.return) return null;
      f = currentOf(f.return, walk);
      if (!f) return undefined;
    }
    return null;
  }

  // A value that is not a string (an object scope, say) is unknown, never "no scope": it must not pass the whitelist as empty
  const optionText = v => (v == null || v === '' ? '' : typeof v === 'string' ? v : '?');
  const markOf = option => ({ kind: optionText(option.kind), labelKind: optionText(option.label?.kind), scope: optionText(option.label?.scope) });

  // The mark of decisionOptions[i] in one approval's data for a parsed cta key, or null when the kind does not match
  function keyMark(approval, m) {
    const options = approval?.serverPresentation?.decisionOptions;
    const option = Array.isArray(options) ? options[Number(m[2])] : null;
    return option && typeof option.kind === 'string' && option.kind === m[3] ? markOf(option) : null;
  }

  const sameMarks = marks => marks.every(mark => JSON.stringify(mark) === JSON.stringify(marks[0]));

  // A source with no decisionOptions field has no data and is skipped; [] or different options is a veto
  const hasData = approval => Array.isArray(approval?.serverPresentation?.decisionOptions);

  // The nearest current fiber from start upward that test accepts, or null
  function findUp(start, walk, test) {
    let f = currentOf(start, walk);
    for (let i = 0; f && i < KEY_UP; i++) {
      if (test(f)) return f;
      f = f.return ? currentOf(f.return, walk) : null;
    }
    return null;
  }

  const plainText = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const isDeny = option => option.kind === 'deny' || option.kind === 'deny_always';
  const allowOptions = list => list.filter(o => !isDeny(o));

  // The mark of a compact deny button, or null unless its key names this approval and a deny option of list
  function compactDenyMark(id, key, list) {
    const m = key.match(COMPACT_KEY_RE);
    const option = m?.[1] === id && list.find(o => isDeny(o) && o.kind === m[3]);
    return option ? markOf(option) : null;
  }

  // The mark of the keyless allow button: the first allow option, confirmed when that option alone has the button's text. A
  // text no option has (labelText missing, say) leaves it open which option the button is: maybe then lists all it could
  // be, and content.js clicks it only if none of them is off limits. null when the sources disagree or the text is another
  // option's
  function compactPrimaryMark({ fiber, text }, lists, walk) {
    const owner = findUp(fiber, walk, approvalsInProps)?.memoizedProps;
    const labelled = findUp(fiber, walk, f => approvalsInProps(f) || typeof f.memoizedProps?.label === 'string')?.memoizedProps;
    const shown = plainText(labelled?.label) || plainText(text);
    const all = Array.isArray(owner?.decisionOptions) ? [...lists, owner.decisionOptions] : lists;
    const firsts = all.map(list => allowOptions(list)[0]);
    if (!firsts.every(Boolean) || !sameMarks(firsts.map(markOf))) return null;
    const named = all.map(list => list.filter(o => shown && plainText(o.labelText) === shown));
    if (named.some((options, i) => options.length && !options.includes(firsts[i]))) return null;
    const mark = markOf(firsts[0]);
    if (named.every(options => options.length === 1)) return mark;
    return { ...mark, maybe: JSON.stringify(all.flatMap(allowOptions).map(markOf)) };
  }

  // optionMarks for the compact layout, with the same states. Its always option sits in a menu outside the card, so the
  // sources must agree on the whole list, not only on the buttons. keyed false: no deny button is drawn yet, so only a
  // confirmed allow button is marked. rest: the options the menu's items index
  function compactMarks(id, buttons, reads, sources, { keyed, anomalous }, walk) {
    const lists = sources.map(a => a.serverPresentation.decisionOptions);
    const onePrimary = buttons.filter(b => b.primary).length === 1;
    if (!onePrimary || !sameMarks(lists.map(list => list.map(o => [markOf(o), plainText(o.labelText)])))) anomalous = true;
    const marks = reads.map(({ key, own }, i) => {
      const { primary } = buttons[i];
      const mine = own?.every(a => a.approvalId === id);
      if (mine && key === null && !primary) return null;
      let mark = null;
      if (mine && own.length) {
        if (!primary) mark = compactDenyMark(id, key, lists[0]);
        else if (key === null && onePrimary) mark = compactPrimaryMark(buttons[i], lists, walk);
      }
      if (!mark || mark.maybe) anomalous = true;
      return !keyed && mark?.maybe ? null : mark;
    });
    return { state: anomalous ? 'anomalous' : 'clean', missing: anomalous, marks, layout: 'compact', rest: allowOptions(lists[0]).slice(1) };
  }

  // Marks of the items in a compact row's open allow menu. An item is confirmed by its key (this approval, its index among
  // rest, that option's kind) and its label; one keyed item that is not leaves the whole menu unmarked
  function menuMarks(id, fibers, rest, walk) {
    let doubt = false;
    const marks = fibers.map(fiber => {
      const f = findUp(fiber, walk, f => COMPACT_KEY_HINT.test(f.key ?? '') || approvalsInProps(f));
      if (!COMPACT_KEY_HINT.test(f?.key ?? '')) return null;
      const m = f.key.match(COMPACT_KEY_RE);
      const option = m?.[1] === id ? rest[Number(m[2])] : null;
      const shown = plainText(f.memoizedProps?.label);
      const named = rest.filter(o => shown && plainText(o.labelText) === shown);
      if (option && option.kind === m[3] && named.length === 1 && named[0] === option) return f.memoizedProps.disabled ? null : markOf(option);
      doubt = true;
      return null;
    });
    return doubt ? marks.map(() => null) : marks;
  }

  // Reads one approval's buttons in a single pass into { state, missing, marks }. Sources are the card's approval, every
  // button's nearest approval and the pending list's entry for the same id; only the ones with data count, and every button
  // is checked against all of them, so a veto from any source ([] or a different option) applies to the whole card.
  // '': no source has data, or every button of a single card reads without a decision key: main's text rules (a row with
  // data, row true, is 'anomalous' then). 'clean': card-side data exists (the card's or a button's own approval), at least
  // one button is keyed, and every keyed button carries this approval's key and maps to the same option in every source.
  // 'anomalous': anything else; nothing later in the pass resets it. Every keyed button the sources agree on is marked;
  // keyless buttons never are, except the compact layout's allow button (compactMarks). On a card mixing both kinds of keys
  // the compact ones do not parse, so it is anomalous. content.js clicks only a confirmed once on an anomalous card
  function optionMarks(approval, buttons, walk = newWalk(), pendingById = () => null, row = false) {
    const id = approval?.approvalId;
    const none = { state: '', missing: true, marks: buttons.map(() => null) };
    const reads = buttons.map(({ fiber }) => {
      const key = decisionKeyOf(fiber, walk);
      return { key, own: key === undefined ? null : approvalsOfFiber(fiber, walk) };
    });
    const keyless = reads.every(r => r.key === null);
    if (keyless && !row) return { ...none, error: 'no button keys' };
    const cached = pendingById(id);
    const cardSide = [...new Set([approval, ...reads.flatMap(r => r.own || [])])].filter(a => a?.approvalId === id && hasData(a));
    const sources = [...cardSide, ...(hasData(cached) ? [cached] : [])];
    if (!sources.length) return { ...none, error: 'no decision options' };
    const hasKey = re => reads.some(r => re.test(r.key ?? ''));
    if (keyless || (hasKey(COMPACT_KEY_HINT) && !hasKey(/-cta-/))) {
      return compactMarks(id, buttons, reads, sources, { keyed: !keyless, anomalous: keyless || !cardSide.length }, walk);
    }
    let anomalous = !cardSide.length, keyed = 0;
    const marks = reads.map(({ key, own }) => {
      const m = typeof key === 'string' ? key.match(DECISION_KEY_RE) : null;
      if (!own || own.some(a => a.approvalId !== id) || (m && m[1] !== id)) {
        anomalous = true;
        return null;
      }
      if (key === null) return null;
      const found = m && own.length === 1 ? sources.map(a => keyMark(a, m)) : [null];
      if (!found[0] || !sameMarks(found)) {
        anomalous = true;
        return null;
      }
      keyed++;
      return found[0];
    });
    if (!keyed) anomalous = true;
    return { state: anomalous ? 'anomalous' : 'clean', missing: anomalous, marks };
  }

  function setAttr(el, name, value) {
    if (!value) el.removeAttribute(name);
    else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }

  function writeOption(button, mark) {
    for (const [field, name] of Object.entries(OPTION_ATTRS)) setAttr(button, name, mark?.[field]);
  }

  function onChatCard(el) {
    return !!el.closest(CHAT_CARD_SELECTOR) && !el.closest(BACKGROUND_SELECTOR);
  }

  // The elements in el that match, without those in a row inside it: only the row's own read marks them
  function ownElements(el, selector) {
    return [...el.querySelectorAll(selector)].filter(b => {
      const row = b.closest(ROW_SELECTOR);
      return !row || row.contains(el);
    });
  }

  // Whether a card is a combined one, however many approvals are left: a button of its own sits under a list of approvals
  function isCombined(el, buttons, walk) {
    if (!el.matches(CARD_SELECTOR) || el.matches(SINGLE_SELECTOR)) return false;
    const underList = b => {
      const holder = findUp(fiberOf(b), walk, approvalsInProps);
      return !!holder && !Object.values(holder.memoizedProps).some(isApproval);
    };
    return buttons.some(underList);
  }

  // Marks the items of a compact row's allow menu while it is open; muse draws it outside the card
  function markMenuItems(el, id, rest, walk) {
    for (const trigger of ownElements(el, MENU_SELECTOR)) {
      const listId = trigger.getAttribute('aria-controls');
      const items = [...((listId && document.getElementById(listId)?.querySelectorAll('[role="menuitem"]')) || [])];
      const marks = menuMarks(id, items.map(fiberOf), rest, walk);
      items.forEach((item, i) => writeOption(item, marks[i]));
    }
  }

  // Marks the decision buttons of a chat-surface card or combined-card item from the same walk as the item itself. Other
  // surfaces get no state, and the buttons of a combined card itself are never marked
  function markOptions(el, approvals, walk, pendingById) {
    const buttons = ownElements(el, 'button').filter(b => !b.matches(MENU_SELECTOR));
    let result;
    if (!onChatCard(el)) {
      result = { state: '', missing: false, marks: buttons.map(() => null) };
    } else if (approvals?.length > 1 || isCombined(el, buttons, walk)) {
      result = { state: '', missing: !approvals?.length || approvals.some(a => !hasData(a)), marks: buttons.map(() => null) };
    } else if (approvals?.length === 1) {
      // A single card's details toggle matches the row selector too, but has no buttons
      const row = el.matches(ROW_SELECTOR) && buttons.length > 0;
      result = optionMarks(approvals[0], buttons.map(b => ({ fiber: fiberOf(b), text: b.textContent, primary: b.matches(PRIMARY_SELECTOR) })), walk, pendingById, row);
    } else {
      // [] is a card without approval data; null is a non-current walk, unless the node has no React fiber at all
      result = { state: '', missing: !!approvals || !fiberOf(el), marks: buttons.map(() => null) };
    }
    buttons.forEach((b, i) => writeOption(b, result.marks[i]));
    if (result.layout === 'compact') markMenuItems(el, approvals[0].approvalId, result.rest, walk);
    setAttr(el, LAYOUT_ATTR, result.layout);
    setAttr(el, STATE_ATTR, result.state);
    setAttr(el, DATA_PATH_ATTR, result.missing ? 'missing' : '');
    setAttr(el, READ_ERROR_ATTR, result.error || (result.state === 'anomalous' ? 'inconsistent options' : ''));
  }

  // Only expose source and payload categories for diagnostics, never thread or schedule IDs.
  function markReportContext(el, approval) {
    const scope = approval?.scope;
    const hasId = id => typeof id === 'string' && !!id.trim();
    const scheduled = hasId(approval?.scheduleId) || hasId(scope?.scheduleId);
    const payload = approval?.serverPresentation?.payloadType;
    setAttr(el, 'data-maa-report-source', scheduled ? 'scheduled task' : hasId(scope?.threadId) ? 'chat thread' : '');
    setAttr(el, 'data-maa-report-payload', payload === 'network' || payload === 'connector' ? payload : '');
  }

  // Unknown removes every attribute. Returns whether the node got a verified answer from approval data
  function markItem(el, walk = newWalk(), pendingById = pendingLookup()) {
    let approvals = null, marks = null;
    try {
      approvals = approvalsOfFiber(fiberOf(el), walk);
      marks = marksOf(approvals);
    } catch (err) {
      approvals = null;
      console.warn('[MAA] bridge read failed', err);
    }
    setAttr(el, 'data-maa-approval-id', marks?.approvalId);
    setAttr(el, 'data-maa-policy', marks?.policy);
    setAttr(el, 'data-maa-site', marks?.site);
    setAttr(el, 'data-maa-host', marks?.host);
    setAttr(el, 'data-maa-purchase', marks?.purchase ? '1' : '');
    try {
      markOptions(el, approvals, walk, pendingById);
    } catch (err) {
      console.warn('[MAA] bridge option read failed', err);
      // A failed read may have hidden data, so a chat card must not fall back to main's text rules
      for (const b of ownElements(el, 'button')) writeOption(b, null);
      const chat = onChatCard(el);
      setAttr(el, STATE_ATTR, chat ? 'anomalous' : '');
      setAttr(el, DATA_PATH_ATTR, chat ? 'missing' : '');
      setAttr(el, READ_ERROR_ATTR, chat ? 'option read failed' : '');
    }
    try {
      markReportContext(el, approvals?.length === 1 && el.hasAttribute(DATA_PATH_ATTR) ? approvals[0] : null);
    } catch {
      markReportContext(el, null);
    }
    return !!marks?.found;
  }

  function markItems() {
    const walk = newWalk();
    const pendingById = pendingLookup();
    for (const el of document.querySelectorAll(ITEM_SELECTOR)) {
      if (!el.matches(CARD_SELECTOR) && !el.closest('section, ' + CARD_SELECTOR)) continue;
      markItem(el, walk, pendingById);
    }
  }

  function pendingLookup() {
    const pending = findPending() || [];
    return id => pending.find(a => isApproval(a) && a.approvalId === id && !a.decidedAtMs) || null;
  }

  // content.js asks for a fresh mark right before it clicks. Listeners run inside its dispatchEvent, so the answer is
  // there when dispatchEvent returns; echoing its token proves this run read approval data for this node
  // Bridges up to 1.7.1 cannot be stopped and listen on document. This listener is on window, which the event reaches
  // first, and ends it there, so an old bridge never answers a request
  function markOnRequest(e) {
    e.stopPropagation();
    const el = e.target;
    if (!(el instanceof Element)) return;
    el.removeAttribute(MARKED_ATTR);
    try {
      if (markItem(el)) el.setAttribute(MARKED_ATTR, el.getAttribute(MARK_REQUEST_ATTR) || '');
    } catch (err) {
      console.warn('[MAA] bridge mark failed', err);
    }
  }

  // muse 用 react-query，從最上層的 Provider 拿到 QueryClient，物件不會換，找到一次就好
  function findQueryClient() {
    const start = fiberOf(document.querySelector('[data-testid]') || document.body);
    if (!start) return null;
    let root = start;
    while (root.return) root = root.return;
    const stack = [root];
    for (let n = 0; stack.length && n < MAX_FIBERS; n++) {
      const f = stack.pop();
      const value = f.memoizedProps?.value;
      if (typeof value?.getQueryCache === 'function') return value;
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return null;
  }

  // 全部待審（包含別的聊天室、排程）在審批查詢的 data.pending，用來判斷有沒有畫面上看不到的審批
  function findPending() {
    queryClient = queryClient || findQueryClient();
    const query = queryClient?.getQueryCache().getAll().find(q => Array.isArray(q.state?.data?.pending) && Array.isArray(q.state.data.recent));
    return query ? query.state.data.pending : null;
  }

  function markPending() {
    const pending = findPending();
    const ids = pending ? pending.filter(a => isApproval(a) && !a.decidedAtMs).map(a => a.approvalId).join(' ') : '';
    if (pending) document.documentElement.setAttribute('data-maa-pending', ids);
    else document.documentElement.removeAttribute('data-maa-pending');
  }

  function update() {
    timer = null;
    try {
      markItems();
      markPending();
    } catch (e) {
      console.warn('[MAA] bridge failed', e);
    }
  }

  // content script 在 DOM 變動 300ms 後才掃，這裡 50ms 內先把屬性標好
  function schedule() {
    if (!timer) timer = setTimeout(update, 50);
  }

  // Loaded from node tests: export the predicate without touching the DOM
  if (typeof window === 'undefined') {
    module.exports = { isPurchaseApproval, marksFor, optionMarks, markItem };
    return;
  }

  window.dispatchEvent(new Event(STOP_EVENT));
  window.addEventListener(MARK_EVENT, markOnRequest, true);
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  const interval = setInterval(update, 2000);
  window.addEventListener(STOP_EVENT, () => {
    window.removeEventListener(MARK_EVENT, markOnRequest, true);
    observer.disconnect();
    clearInterval(interval);
    clearTimeout(timer);
  }, { once: true });
  schedule();
})();
