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
  const MARK_REQUEST_ATTR = 'data-maa-mark-request';
  const MARKED_ATTR = 'data-maa-marked';
  // Only chat-surface cards are read from approval data; the approvals panel and its "more allow options" menu keep main's
  // text rules
  const CHAT_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="chat"]`;
  const BACKGROUND_SELECTOR = '[data-hatch-background-approval-surface="true"]';
  const MENU_SELECTOR = '[aria-haspopup="menu"]';
  // The decision key seen on the chat layout's button components a few fibers above each <button>:
  // `<approvalId>-cta-<index>-<kind>`. Searched upward, never at a fixed depth
  const DECISION_KEY_RE = /^(.+)-cta-(\d+)-([a-z_]+)$/;
  const DECISION_KEY_HINT = /-cta-/;
  const KEY_UP = 24;
  const OPTION_ATTRS = { kind: 'data-maa-option-kind', labelKind: 'data-maa-label-kind', scope: 'data-maa-scope' };
  const DATA_PATH_ATTR = 'data-maa-data-path';
  const STATE_ATTR = 'data-maa-state';
  // The click gate's own read of an approvals panel card and its open "more allow options" menu, asked for by gate.js right
  // before a click and answered under attribute names 1.6.0 never reads, with a token of its own
  const GATE_EVENT = 'maa-gate';
  const GATE_REQUEST_ATTR = 'data-maa-gate-request';
  const GATE_MARKED_ATTR = 'data-maa-gate-marked';
  const GATE_ID_ATTR = 'data-maa-gate-id';
  const GATE_POLICY_ATTR = 'data-maa-gate-policy';
  const GATE_STATE_ATTR = 'data-maa-gate-state';
  const GATE_OPTION_ATTRS = { kind: 'data-maa-gate-kind', labelKind: 'data-maa-gate-label-kind', scope: 'data-maa-gate-scope' };
  const PANEL_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="panel"]`;
  // The approvals panel's compact layout: `<id>-compact-deny-<i>-<kind>` two fibers above a deny button, and
  // `<id>-compact-allow-<n>-<kind>` about twelve fibers above each "more allow options" menu item, where n counts the allow
  // options after the panel's primary. The primary and the menu trigger have no key. Any other key on a panel card is not
  // this layout
  const COMPACT_DENY_RE = /^(.+)-compact-deny-(\d+)-([a-z_]+)$/;
  const COMPACT_ALLOW_RE = /^(.+)-compact-allow-(\d+)-([a-z_]+)$/;
  const PRIMARY_ATTR = 'data-hatch-approval-primary-action';
  const MENU_ITEM_SELECTOR = '[role="menuitem"]';
  const ALLOW_KINDS = ['allow_once', 'allow_always'];
  const DENY_KINDS = ['deny', 'deny_always'];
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

  // undefined: the fiber is not current; null: no cta key below the approval component within KEY_UP fibers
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

  // Reads one approval's buttons in a single pass into { state, missing, marks }. Sources are the card's approval, every
  // button's nearest approval and the pending list's entry for the same id; only the ones with data count, and every button
  // is checked against all of them, so a veto from any source ([] or a different option) applies to the whole card.
  // '': no source has data, or every button reads without a cta key (not the chat layout): main's text rules. 'clean': card-side
  // data exists (the card's or a button's own approval), at least one button is keyed, and every keyed button carries this
  // approval's key and maps to the same option in every source. 'anomalous': anything else; nothing later in the pass
  // resets it. Every keyed button the sources agree on is marked; keyless buttons never are. content.js clicks only a
  // confirmed once on an anomalous card
  function optionMarks(approval, buttons, walk = newWalk(), pendingById = () => null) {
    const id = approval?.approvalId;
    const none = { state: '', missing: true, marks: buttons.map(() => null) };
    const reads = buttons.map(({ fiber }) => {
      const key = decisionKeyOf(fiber, walk);
      return { key, own: key === undefined ? null : approvalsOfFiber(fiber, walk) };
    });
    if (reads.every(r => r.key === null)) return none;
    const cached = pendingById(id);
    const cardSide = [...new Set([approval, ...reads.flatMap(r => r.own || [])])].filter(a => a?.approvalId === id && hasData(a));
    const sources = [...cardSide, ...(hasData(cached) ? [cached] : [])];
    if (!sources.length) return none;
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

  // Every approval a fiber's props hold, in no particular order, for the gate's reads only: approvalsInProps returns the
  // first prop it meets, so a fiber holding two approvals would read differently by prop order. null when there is none
  function allApprovalsInProps(fiber) {
    const props = fiber?.memoizedProps;
    if (!props || typeof props !== 'object') return null;
    const found = [];
    for (const v of Object.values(props)) {
      if (isApproval(v)) found.push(v);
      else if (Array.isArray(v) && v.length && v.every(isApproval)) found.push(...v);
    }
    return found.length ? [...new Set(found)] : null;
  }

  // approvalsOfFiber for the gate: every approval on the first fiber up that holds any
  function gateApprovalsOfFiber(start, walk = newWalk()) {
    let f = currentOf(start, walk);
    if (!f) return null;
    for (let i = 0; i < MAX_UP; i++) {
      const approvals = allApprovalsInProps(f);
      if (approvals) return approvals;
      if (!f.return) return [];
      f = currentOf(f.return, walk);
      if (!f) return null;
    }
    return [];
  }

  // One walk up from a panel button or menu item: the first React key on the way, whatever it says, and every approval prop
  // met up to and including the fiber that holds it. The walk stops at the first approval. undefined: not current
  function panelPath(start, walk) {
    let f = currentOf(start, walk);
    if (!f) return undefined;
    const met = [];
    for (let i = 0; i < KEY_UP; i++) {
      const approvals = allApprovalsInProps(f);
      if (approvals) met.push(...approvals);
      if (typeof f.key === 'string') return { key: f.key, met };
      if (approvals || !f.return) return { key: null, met };
      f = currentOf(f.return, walk);
      if (!f) return undefined;
    }
    return { key: null, met };
  }

  // On the panel a decisionOptions field that is there but not a list (an object, say) disagrees; only an approval
  // without the field, or with null, has no data
  const panelHasData = a => {
    const p = a?.serverPresentation;
    return !!p && typeof p === 'object' && p.decisionOptions !== undefined && p.decisionOptions !== null;
  };

  // How the panel draws one source's decisionOptions: the primary button, the "more allow options" menu (the allow options
  // after the primary, in order) and the deny buttons, each as a mark. The primary has no key, so it is derived: only when
  // the first option is the approval's single allow_once and every option kind is known. null when not derivable
  function panelLayout(approval) {
    const options = approval?.serverPresentation?.decisionOptions;
    if (!Array.isArray(options) || !options.length) return null;
    if (!options.every(o => o && typeof o === 'object' && (ALLOW_KINDS.includes(o.kind) || DENY_KINDS.includes(o.kind)))) return null;
    const allow = options.filter(o => ALLOW_KINDS.includes(o.kind));
    if (options[0].kind !== 'allow_once' || allow.filter(o => o.kind === 'allow_once').length !== 1) return null;
    return { primary: markOf(options[0]), menu: allow.slice(1).map(markOf), deny: options.filter(o => DENY_KINDS.includes(o.kind)).map(markOf) };
  }

  // The menu option for a parsed compact-allow key: looked up by kind among the menu options; n must point at an option of
  // that kind, and options sharing the kind must carry the same mark, otherwise the item is ambiguous (null)
  function menuMark(layout, m) {
    const n = Number(m[2]), kind = m[3];
    const same = layout.menu.filter(o => o.kind === kind);
    if (!same.length || layout.menu[n]?.kind !== kind || !sameMarks(same)) return null;
    return same[0];
  }

  // The [role=menuitem] elements of every "more allow options" menu the node's triggers control; the menu sits in a portal
  function menuItemsOf(menus) {
    const doc = typeof document === 'undefined' ? null : document;
    return menus.flatMap(menu => {
      const id = menu.getAttribute('aria-controls');
      const list = id && doc ? doc.getElementById(id) : null;
      return list ? [...list.querySelectorAll(MENU_ITEM_SELECTOR)] : [];
    });
  }

  // The panel copy of one approval, read in one pass like optionMarks. Sources are the card's approval, the approvals met by
  // every button, menu trigger and open menu item (all on the nearest fiber that holds any, and any on the way to its key),
  // and the pending entry; each must give the same derivable layout, and `[]`, `{}` or a different layout from any of them
  // vetoes the card. 'clean' needs card-side data, exactly one keyless primary under this approval, at least one compact
  // deny key of this approval mapping to a deny option, keyless menu triggers under this approval, no other key, and every
  // open menu item keyed to this approval with no other approval on its way. Then the primary takes the layout's primary
  // mark, keyed denies theirs, and each menu item the option its key names. Anything else is 'anomalous' with no marks; no
  // source with data is '' (the gate takes it as unread)
  function panelMarks(approval, buttons, items, walk = newWalk(), pendingById = () => null, triggers = []) {
    const id = approval?.approvalId;
    const none = { state: '', missing: true, marks: buttons.map(() => null), itemMarks: items.map(() => null) };
    const readOf = ({ fiber }) => {
      const path = panelPath(fiber, walk);
      const nearest = path ? gateApprovalsOfFiber(fiber, walk) : null;
      return { key: path?.key, own: nearest ? [...new Set([...path.met, ...nearest])] : null };
    };
    const reads = buttons.map(readOf);
    const itemReads = items.map(readOf);
    const triggerReads = triggers.map(readOf);
    // A node without decision buttons (the menu trigger itself, say) is not a panel copy
    if (!buttons.length && !items.length) return none;
    const cached = pendingById(id);
    const owned = [...reads, ...itemReads, ...triggerReads].flatMap(r => r.own || []);
    const cardSide = [...new Set([approval, ...owned])].filter(a => a?.approvalId === id && panelHasData(a));
    const sources = [...cardSide, ...(panelHasData(cached) ? [cached] : [])];
    if (!sources.length) return none;
    const layouts = sources.map(panelLayout);
    let anomalous = !cardSide.length || layouts.some(l => !l) || !sameMarks(layouts);
    const layout = anomalous ? null : layouts[0];
    const ownedHere = own => !!own && own.length === 1 && own[0].approvalId === id;
    if (triggerReads.some(({ key, own }) => key !== null || !ownedHere(own))) anomalous = true;
    let primaries = 0, denies = 0;
    const marks = reads.map(({ key, own }, i) => {
      if (!own || own.some(a => a.approvalId !== id)) {
        anomalous = true;
        return null;
      }
      if (key === null) {
        if (!buttons[i].primary) return null;
        primaries++;
        if (!ownedHere(own)) anomalous = true;
        return 'primary';
      }
      const m = key.match(COMPACT_DENY_RE);
      const mark = m && m[1] === id && ownedHere(own) && layout ? layout.deny[Number(m[2])] : null;
      if (!mark || mark.kind !== m[3]) {
        anomalous = true;
        return null;
      }
      denies++;
      return mark;
    });
    const itemMarks = itemReads.map(({ key, own }) => {
      const m = typeof key === 'string' ? key.match(COMPACT_ALLOW_RE) : null;
      // An item whose own approval is out of reach (the portal) is tied to the card by the id in its key
      const mark = m && m[1] === id && own?.every(a => a.approvalId === id) && layout ? menuMark(layout, m) : null;
      if (!mark) anomalous = true;
      return mark;
    });
    if (primaries !== 1 || !denies) anomalous = true;
    if (anomalous) return { state: 'anomalous', missing: true, marks: buttons.map(() => null), itemMarks: items.map(() => null) };
    return { state: 'clean', missing: false, marks: marks.map(m => (m === 'primary' ? layout.primary : m)), itemMarks };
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

  // Marks the decision buttons of a chat-surface card or combined-card item from the same walk as the item itself. Other
  // surfaces get no state, and a combined card holding several approvals leaves its buttons to its items
  function markOptions(el, approvals, walk, pendingById) {
    const buttons = [...el.querySelectorAll('button')].filter(b => !b.matches(MENU_SELECTOR));
    let result;
    if (!onChatCard(el)) {
      result = { state: '', missing: false, marks: buttons.map(() => null) };
    } else if (approvals?.length > 1) {
      result = { state: '', missing: approvals.some(a => !hasData(a)), marks: null };
    } else if (approvals?.length === 1) {
      result = optionMarks(approvals[0], buttons.map(b => ({ fiber: fiberOf(b) })), walk, pendingById);
    } else {
      // [] is a card without approval data; null is a non-current walk, unless the node has no React fiber at all
      result = { state: '', missing: !!approvals || !fiberOf(el), marks: buttons.map(() => null) };
    }
    if (result.marks) buttons.forEach((b, i) => writeOption(b, result.marks[i]));
    setAttr(el, STATE_ATTR, result.state);
    setAttr(el, DATA_PATH_ATTR, result.missing ? 'missing' : '');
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
      for (const b of el.querySelectorAll('button')) writeOption(b, null);
      const chat = onChatCard(el);
      setAttr(el, STATE_ATTR, chat ? 'anomalous' : '');
      setAttr(el, DATA_PATH_ATTR, chat ? 'missing' : '');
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
  function markOnRequest(e) {
    const el = e.target;
    if (!(el instanceof Element)) return;
    el.removeAttribute(MARKED_ATTR);
    try {
      if (markItem(el)) el.setAttribute(MARKED_ATTR, el.getAttribute(MARK_REQUEST_ATTR) || '');
    } catch (err) {
      console.warn('[MAA] bridge mark failed', err);
    }
  }

  function onPanelCard(el) {
    return !!el.closest(PANEL_CARD_SELECTOR) && !el.closest(BACKGROUND_SELECTOR);
  }

  function writeGateOption(el, mark) {
    for (const [field, name] of Object.entries(GATE_OPTION_ATTRS)) setAttr(el, name, mark?.[field]);
  }

  function clearGate(el) {
    for (const name of [GATE_MARKED_ATTR, GATE_ID_ATTR, GATE_POLICY_ATTR, GATE_STATE_ATTR]) el.removeAttribute(name);
    writeGateOption(el, null);
  }

  // The gate's read of one panel card, written only under the gate's attribute names: the approval id and policy, the
  // panelMarks state, each decision button's option and each open menu item's option, id and token. Every gate attribute on
  // the card, its buttons and its open menu items is cleared first, so nothing from an earlier read survives. Returns
  // whether the card was read (the card then echoes the token); a node off the panel is never read
  function answerGate(el, walk = newWalk(), pendingById = pendingLookup()) {
    const token = el.getAttribute(GATE_REQUEST_ATTR) || '';
    const triggers = [...el.querySelectorAll(MENU_SELECTOR)];
    const buttons = [...el.querySelectorAll('button')].filter(b => !b.matches(MENU_SELECTOR));
    const items = menuItemsOf(triggers);
    for (const node of [el, ...triggers, ...buttons, ...items]) clearGate(node);
    if (!onPanelCard(el)) return false;
    // Two approvals on the card (even two copies of one id) leave it without an id or state: unread
    const approvals = gateApprovalsOfFiber(fiberOf(el), walk);
    const one = approvals?.length === 1 ? approvals[0] : null;
    if (one) {
      const read = b => ({ fiber: fiberOf(b), primary: b.getAttribute(PRIMARY_ATTR) === 'true' });
      const result = panelMarks(one, buttons.map(read), items.map(read), walk, pendingById, triggers.map(read));
      setAttr(el, GATE_STATE_ATTR, result.state);
      buttons.forEach((b, i) => writeGateOption(b, result.marks[i]));
      items.forEach((item, i) => {
        const mark = result.itemMarks[i];
        writeGateOption(item, mark);
        setAttr(item, GATE_ID_ATTR, mark ? one.approvalId : '');
        setAttr(item, GATE_MARKED_ATTR, mark ? token : '');
      });
    }
    setAttr(el, GATE_ID_ATTR, one?.approvalId);
    setAttr(el, GATE_POLICY_ATTR, one?.policySubject);
    el.setAttribute(GATE_MARKED_ATTR, token);
    return true;
  }

  // gate.js asks right before a click, as content.js does for maa-mark; a read that throws leaves no token, which the gate
  // takes as unread
  function gateOnRequest(e) {
    const el = e.target;
    if (!(el instanceof Element)) return;
    try {
      answerGate(el);
    } catch (err) {
      el.removeAttribute(GATE_MARKED_ATTR);
      console.warn('[MAA] bridge gate read failed', err);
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
    module.exports = { isPurchaseApproval, marksFor, optionMarks, markItem, panelMarks, answerGate };
    return;
  }

  document.addEventListener(MARK_EVENT, markOnRequest, true);
  document.addEventListener(GATE_EVENT, gateOnRequest, true);
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  setInterval(update, 2000);
  schedule();
})();
