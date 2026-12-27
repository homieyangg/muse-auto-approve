'use strict';

// 按鈕文字與卡片本文的判斷集中在 shared.js，介面語言和審批卡的語言可以分開加
const { ALWAYS_RE, DENY_RE, CONTEXT_RE, APPROVALS_TAB_RE } = AAM;
const MAX_DEPTH = 6;
const MAX_CONTEXT_TEXT = 1500;
const RETRY_AFTER_MS = 5000;
const SETTLE_MS = 1000;
const BUTTON_SELECTOR = 'button, [role="button"]';
// 連接器動作卡的允許鈕寫的是動作本身（例如傳送），文字認不出來，改認 muse 標的主要動作
const PRIMARY_SELECTOR = '[data-hatch-approval-primary-action="true"]';
const SUB_APPROVAL_SELECTOR = '[role="button"][aria-expanded]';
const MENU_SELECTOR = '[aria-haspopup="menu"]';
const PREVIEW_SELECTOR = 'button[aria-expanded="false"]';
const MENU_WAIT_MS = 1000;
const BACKGROUND_SURFACE_SELECTOR = '[data-testid="hatch-inline-approval-card"][data-hatch-background-approval-surface="true"]';
const CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]:not([data-hatch-background-approval-surface="true"])';
const CHAT_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="chat"]`;
const SINGLE_SELECTOR = '[data-hatch-single-approval="true"]';
const REVIEW_RETRY_MS = 10000;
// How long the popup may still show a card under its old key after a scan read its chat
const STALE_LIST_MS = 2000;
const REVIEW_BLOCK_MS = 10 * 60 * 1000;
const UNREADABLE_DEBOUNCE_MS = 3000;
const UNREADABLE_REFRESH_MS = 60000;
// bridge.js 從 React 內部讀出來標在 DOM 上的審批 ID、權限種類和全部待審 ID
const ID_ATTR = 'data-maa-approval-id';
// Set by bridge.js when muse's data marks the approval as a checkout or purchase
const PURCHASE_ATTR = 'data-maa-purchase';
// Dispatched on a node to have bridge.js re-mark it synchronously; it echoes the request token in MARKED_ATTR
const MARK_EVENT = 'maa-mark';
const MARK_REQUEST_ATTR = 'data-maa-mark-request';
const MARKED_ATTR = 'data-maa-marked';
const POLICY_ATTR = 'data-maa-policy';
const PENDING_ATTR = 'data-maa-pending';
const SITE_ATTR = 'data-maa-site';
// The approval's own host field as muse holds it, e.g. 'browser' on upload cards
const HOST_ATTR = 'data-maa-host';
// Set by bridge.js on each decision button of a chat card from muse's decisionOptions, and the card state on the card or item
const OPTION_KIND_ATTR = 'data-maa-option-kind';
const LABEL_KIND_ATTR = 'data-maa-label-kind';
const SCOPE_ATTR = 'data-maa-scope';
const MAYBE_ATTR = 'data-maa-option-maybe';
// 'compact' when bridge.js read the card or row in that layout
const LAYOUT_ATTR = 'data-maa-layout';
const STATE_ATTR = 'data-maa-state';
const DATA_PATH_ATTR = 'data-maa-data-path';
const SEEN_LIMIT = 2000;
const AVATAR_SELECTOR = '[data-hatch-avatar-interaction="true"]';
// 只有副聊天室的列有右鍵選單，主要聊天室和 WhatsApp 這類頻道沒有
const CHAT_ROW_SELECTOR = '[data-testid="hatch-thread-row"][data-slot="context-menu-trigger"]';

let settings = { ...AAM.SETTINGS_DEFAULTS };
let allowOnce = [];
// "Just this once" keys already spent on a click, so one press approves one card even before storage catches up
const usedOnce = new Set();
// "Just this once" key -> the approval ids it was pressed for. moved: that approval's chat has been read since, so its key
// is another one now, and the pressed key is good for it alone
const onceFor = new Map();
// Key without a chat -> the approval listed under it until a scan read its chat
const renamed = new Map();
const handledAt = new WeakMap();
const handledKeys = new Map();
const handledIds = new Map();
const seenIds = new Set();
// Approval id -> the chat its card named. Once a sibling in a combined card is decided, muse draws the same approval
// again without that sentence until the page reloads
const chatById = new Map();
const linkedTitles = new Set();
const settleUntil = new WeakMap();
const waitingState = new Map();
// Log only: keys with a click in flight, and the keys whose waiting row was left 'pending' because the card left the
// waiting set to be clicked. The click then logs one 'allowed' row in its place, instead of 'handled' plus 'allowed'
const approving = new Map();
const heldRows = new Set();
// Log only: keys this tab had waiting or held when the extension was turned off, settled at the next tracking scan
const untracked = new Set();
const unreadableCards = new Map();
let lastUnreadable = { count: 0, at: 0 };
let lastReviewAt = 0;
let lastClickedBanner = '';
let blockedBanner = { text: '', at: 0 };
let lastReported = null;
let lastChats = '';
let writeQueue = Promise.resolve();
// Purchase types (and approval ids whose log rows give more) seen by this tab and not yet stored
const unsavedPurchase = { policies: new Set(), approvalIds: new Set() };

function labelOf(el) {
  return (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
}

function isVisible(el) {
  // Content of a closed details element can still have client rects. Opacity is not checked: muse's allow menu fades in
  // from 0, and a background tab may not run that animation
  if (el.checkVisibility) return el.checkVisibility({ checkVisibilityCSS: true });
  return el.getClientRects().length > 0;
}

function isClickable(el) {
  return !el.disabled && el.getAttribute('aria-disabled') !== 'true' && isVisible(el);
}

// The option bridge.js marked on a button or menu item
function optionOf(el) {
  return {
    kind: el.getAttribute(OPTION_KIND_ATTR) || '',
    labelKind: el.getAttribute(LABEL_KIND_ATTR) || '',
    scope: el.getAttribute(SCOPE_ATTR) || '',
    maybe: JSON.parse(el.getAttribute(MAYBE_ATTR) || '[]'),
  };
}

// Picks by the card state and option attributes bridge.js wrote on a marked muse card; without them by button text as on main
function findAllowButtons(scope) {
  const candidates = [...scope.querySelectorAll(BUTTON_SELECTOR)].filter(isClickable).map(b => ({
    el: b,
    text: labelOf(b),
    primary: b.matches(PRIMARY_SELECTOR),
    menu: b.matches(MENU_SELECTOR),
    ...optionOf(b),
  }));
  return AAM.pickAllowButtons(candidates, cardState(scope));
}

// 'clean' or 'anomalous' when bridge.js read this card's options, '' otherwise and for a card that takes the text rules
function cardState(scope) {
  const state = (scope.closest(CARD_SELECTOR) && scope.getAttribute(ID_ATTR) && scope.getAttribute(STATE_ATTR)) || '';
  return state && !takesTextRules(scope) ? state : '';
}

// A single chat card, or a compact row of a combined one, that AAM.takesTextRules sends down the panel copy's text rules
function takesTextRules(scope) {
  if (!scope.matches(CHAT_CARD_SELECTOR) && scope.getAttribute(LAYOUT_ATTR) !== 'compact') return false;
  const buttons = [...scope.querySelectorAll(BUTTON_SELECTOR)].map(optionOf);
  return AAM.takesTextRules({ state: scope.getAttribute(STATE_ATTR), policy: scope.getAttribute(POLICY_ATTR), menu: !!scope.querySelector(MENU_SELECTOR), buttons });
}

// A combined chat card, as opposed to one of its rows or a single card. bridge.js gives it no state, and it lacks the
// attribute muse sets on every single card
function isBatch(scope) {
  return scope.matches(CHAT_CARD_SELECTOR) && !scope.getAttribute(STATE_ATTR) && !scope.matches(SINGLE_SELECTOR);
}

// 從按鈕區往上找第一層有按鈕以外文字的容器（卡片本體），只用它判斷是不是外聯審批，不再往外爬
function approvalBody(node) {
  for (let i = 0; node && i < MAX_DEPTH; i++, node = node.parentElement) {
    let text = labelOf(node);
    for (const b of node.querySelectorAll(BUTTON_SELECTOR)) text = text.replace(labelOf(b), '');
    text = text.trim();
    if (!text) continue;
    return text.length <= MAX_CONTEXT_TEXT && CONTEXT_RE.test(text) ? node : null;
  }
  return null;
}

function hasDeny(scope) {
  return [...scope.querySelectorAll(BUTTON_SELECTOR)].some(b => DENY_RE.test(labelOf(b)) && isClickable(b));
}

// 批次卡每項的標題放在 span[title]，文字和 span 之間沒有空白，例如「在GmailSend email」
function subHeading(item) {
  const head = item.querySelector('span[title]');
  return head ? [...head.childNodes].map(n => n.textContent).join(' ') : '';
}

// muse 會把審批卡標成 hatch-inline-approval-card，優先用標記認卡片；同時要多項批准時會併成一張，裡面每項各有按鈕，拆開逐項處理。
// 沒有標記的才走舊判斷：從拒絕鈕往上找最近一層有允許鈕的容器，再看卡片文字像不像存取網站
function approvalCards() {
  const cards = new Map();
  for (const card of document.querySelectorAll(CARD_SELECTOR)) {
    const items = [...card.querySelectorAll(SUB_APPROVAL_SELECTOR)].filter(item => item.querySelector(PRIMARY_SELECTOR));
    const scopes = items.length ? items.map(item => [item, subHeading(item)]) : [[card, '']];
    for (const [node, heading] of scopes) {
      // bridge 標了審批 ID 就確定是審批，不必再靠拒絕鈕的文字判斷
      const found = (node.hasAttribute(ID_ATTR) || hasDeny(node)) && findAllowButtons(node);
      // A card whose options were read but offer nothing that may be clicked is still listed as waiting
      const state = cardState(node);
      const buttons = found || (state && isVisible(node) && { always: null, once: null, data: true, state });
      if (!buttons) continue;
      // The buttons of a combined card itself allow every approval at once: without usable rows it only waits
      if (isBatch(node)) Object.assign(buttons, { always: null, once: null });
      const surface = card.getAttribute('data-hatch-approval-surface') || '';
      cards.set(node, { ...buttons, menu: node.querySelector(MENU_SELECTOR), body: card, heading, surface, approvalId: node.getAttribute(ID_ATTR) || '', muse: true, textRules: takesTextRules(node) });
    }
  }
  for (const deny of document.querySelectorAll(BUTTON_SELECTOR)) {
    if (deny.closest(CARD_SELECTOR) || !DENY_RE.test(labelOf(deny)) || !isClickable(deny)) continue;
    let node = deny.parentElement;
    for (let i = 0; node && i < MAX_DEPTH; i++, node = node.parentElement) {
      const buttons = findAllowButtons(node);
      if (!buttons) continue;
      const body = !cards.has(node) && approvalBody(node);
      if (body) cards.set(node, { ...buttons, body });
      break;
    }
  }
  return cards;
}

// 插件重新載入後，舊分頁裡殘留的這份 script 會失去 chrome.* 權限，自己停掉等分頁重新整理換新版
function contextAlive() {
  if (chrome.runtime?.id) return true;
  observer.disconnect();
  clearInterval(timer);
  document.removeEventListener?.('click', recordManualClick, true);
  unreadableCards.clear();
  return false;
}

// 側邊欄打開時記下副聊天室名稱給信任清單挑；收起來時整串不在 DOM，保留上次記的
function recordChats() {
  const names = [...document.querySelectorAll(CHAT_ROW_SELECTOR)]
    .map(row => AAM.cleanText(row.querySelector('[title]')?.getAttribute('title')))
    .filter(Boolean);
  const json = JSON.stringify([...new Set(names)]);
  if (!names.length || json === lastChats) return;
  lastChats = json;
  chrome.storage.local.set({ museChats: JSON.parse(json) }).catch(() => {});
}

// 掃描頁面上的審批卡：信任的按掉，不信任的列進等你決定
function scan() {
  if (!contextAlive()) return;
  storePurchase();
  recordChats();
  const { cards, previews } = settings.enabled ? readPage() : { cards: [], previews: [] };
  const now = Date.now();
  const waiting = new Map();
  const busyCards = new Set();
  const trustedKeys = new Set();
  let trusted = 0;
  for (const [node, buttons, card] of cards) {
    const key = AAM.cardKey(card);
    linkActionPolicy(card);
    if (handledElsewhere(buttons, key, now)) {
      trusted++;
      trustedKeys.add(key);
      busyCards.add(buttons.body);
      continue;
    }
    const onceOnly = onceKey(card);
    const clickable = !!AAM.clickTarget(buttons, settings.preferAlways && !onceOnly);
    if (!clickable || !AAG.canAutoApprove(settings, card, onceOnly)) {
      addWaiting(waiting, pendingItem(card, key));
      continue;
    }
    trusted++;
    trustedKeys.add(key);
    // 批次卡有一項還在處理時 muse 不理同卡其他項目的點擊，一張卡一輪只按一項；
    // 按完 muse 會重畫整張卡（剩一項時變回單張卡、換新節點），等它畫完再按下一項，免得同一項又被按一次
    if (busyCards.has(buttons.body) || now < (settleUntil.get(buttons.body) || 0)) continue;
    busyCards.add(buttons.body);
    if (now - (handledAt.get(node) || 0) >= RETRY_AFTER_MS) approve(node, buttons, card, key, onceOnly);
  }
  trusted += reviewPreviews(previews, now, waiting, !trusted, trustedKeys);
  const banner = bannerText();
  const tracking = settings.enabled;
  // 其他聊天室的卡片收起來、只剩「檢閱」提示時保留等你決定，不能當成使用者已經處理
  if (!(tracking && !cards.length && banner && waitingState.size)) syncWaiting([...waiting.values()], now, tracking, trustedKeys);
  try {
    syncUnreadable(now, tracking);
  } catch (e) {
    console.warn('[MAA] unreadable check failed', e);
  }
  if (!settings.enabled || !settings.openBackground || trusted) return;
  // 沒有能按的卡：有畫面上看不到的審批（別的聊天室、排程）就把右側面板的核可頁打開叫出來；
  // 打開了還是都不信任，同一批審批先不再點
  const hidden = hiddenPending();
  const signature = hidden?.length ? hidden.join(' ') : banner;
  const panelOpen = previews.length || cards.some(([, b]) => b.surface === 'panel');
  if (!panelOpen) openBackgroundApproval(now, signature, hidden);
  else blockedBanner = { text: lastClickedBanner || signature, at: now };
}

// Every copy is read before any key is made: the copy that names the chat may come after one that does not
function readPage() {
  const cards = [...approvalCards()], previews = panelPreviews();
  rememberSeen([...cards.map(([, b]) => b.approvalId), ...previews.map(p => p.getAttribute(ID_ATTR))]);
  const cardReads = cards.map(([node, buttons]) => [node, buttons, cardOf(node, buttons)]);
  const previewReads = previews.map(preview => [preview, previewCard(preview)]);
  const page = {
    cards: cardReads.map(([node, buttons, card]) => [node, buttons, withKnownChat(card)]),
    previews: previewReads.map(([preview, card]) => [preview, withKnownChat(card)]),
  };
  moveOnce([...page.cards, ...page.previews].map(read => read.at(-1)));
  return page;
}

const onceUnused = key => allowOnce.includes(key) && !usedOnce.has(key);
const keyWithoutChat = card => AAM.cardKey({ ...card, chat: '' });

// Whether a pressed key is meant for this card: it has that key, or had it when the key was pressed
function onceFits(card, pressed) {
  const { ids = [], moved = false } = onceFor.get(pressed) || {};
  const own = !!card.chatId && ids.includes(card.chatId);
  return AAM.cardKey(card) === pressed ? !moved || own : own && keyWithoutChat(card) === pressed;
}

// The unused "Just this once" key this card may be clicked with, or ''
function onceKey(card) {
  return [AAM.cardKey(card), keyWithoutChat(card)].find(key => onceUnused(key) && onceFits(card, key)) || '';
}

// Notes the approvals whose chat was read since the popup listed them without one. A key moved to one that has left the
// page is dropped, or it would wait in storage for the next card with that key. approvalId is there even when bridge.js did
// not answer
function moveOnce(cards) {
  for (const card of cards) {
    const key = keyWithoutChat(card);
    if (!card.chat || !card.chatId) continue;
    if (!onceUnused(key)) {
      if (waitingState.get(key)?.ids.includes(card.chatId)) renamed.set(key, { id: card.chatId, at: Date.now() });
      continue;
    }
    const once = onceFor.get(key);
    if (once && !once.moved && once.ids.includes(card.chatId)) onceFor.set(key, { ids: [card.chatId], moved: true });
  }
  dropOldest(renamed);
  for (const [key, { ids, moved }] of onceFor) {
    if (!moved || !onceUnused(key) || cards.some(c => ids.includes(c.approvalId))) continue;
    usedOnce.add(key);
    updateLocal({ allowOnce: [] }, data => ({ allowOnce: data.allowOnce.filter(k => k !== key) }));
  }
}

// Takes the stored keys. A new one is tied to the approvals the popup lists under it, or listed until just now
function receiveOnce(keys) {
  for (const key of keys) {
    if (allowOnce.includes(key)) continue;
    const late = renamed.get(key);
    if (late && Date.now() - late.at <= STALE_LIST_MS) onceFor.set(key, { ids: [late.id], moved: true });
    else onceFor.set(key, { ids: waitingState.get(key)?.ids || [], moved: false });
    renamed.delete(key);
  }
  allowOnce = keys;
  forgetUsedOnce();
}

// Asks bridge.js to re-mark the node now: true/false is its fresh answer, null means it did not answer (not loaded, no React data)
function freshPurchase(node) {
  const token = Math.random().toString(36).slice(2);
  node.setAttribute(MARK_REQUEST_ATTR, token);
  node.dispatchEvent(new CustomEvent(MARK_EVENT));
  return node.getAttribute(MARKED_ATTR) === token ? node.hasAttribute(PURCHASE_ATTR) : null;
}

// A purchase anywhere in a combined card holds back its other items too
function purchaseState(node, body) {
  return AAG.combinePurchase(body === node ? [freshPurchase(node)] : [freshPurchase(node), freshPurchase(body)]);
}

// Builds the card from attributes bridge.js re-marked just now; cards found through the deny button have no bridge data.
// approvalId, approvalPolicy and approvalHost are muse's data as read, kept for the log even when parseCard reads the card
// as a website
function cardOf(node, buttons) {
  const purchase = buttons.muse ? purchaseState(node, buttons.body) : null;
  const attr = name => (buttons.muse && node.getAttribute(name)) || '';
  const card = { ...AAM.parseCard(labelOf(buttons.body), buttons.heading, attr(POLICY_ATTR), attr(SITE_ATTR)), purchase, approvalId: attr(ID_ATTR), approvalPolicy: attr(POLICY_ATTR), approvalHost: attr(HOST_ATTR) };
  if (buttons.muse && buttons.body !== node) card.chat = AAM.parseCard(labelOf(node)).chat;
  // The text of a combined card itself may name the chat of any of its rows
  if (buttons.muse && !isBatch(node)) card.chatId = confirmedId(node);
  rememberChat(card.chatId, card.chat);
  return notePurchase(card);
}

function previewCard(preview) {
  const purchase = purchaseState(preview, preview);
  const attr = name => preview.getAttribute(name) || '';
  const card = { ...AAM.parseCard(labelOf(preview), '', attr(POLICY_ATTR), attr(SITE_ATTR)), purchase, approvalId: attr(ID_ATTR), approvalPolicy: attr(POLICY_ATTR), approvalHost: attr(HOST_ATTR), chatId: confirmedId(preview) };
  rememberChat(card.chatId, card.chat);
  return notePurchase(card);
}

// The approval id a node holds, only if bridge.js answered the mark requested for this read: muse reuses nodes, and an id
// left from the previous approval would give the new one that approval's chat
function confirmedId(node) {
  return (freshlyMarked(node) && node.getAttribute(ID_ATTR)) || '';
}

function rememberChat(id, chat) {
  if (!id || !chat) return;
  // Set anew, so ids still on the page are the last to be dropped
  chatById.delete(id);
  chatById.set(id, chat);
  dropOldest(chatById);
}

// The card with the chat read earlier for the same approval, when it names none itself
function withKnownChat(card) {
  const chat = !card.chat && chatById.get(card.chatId);
  if (!chat) return card;
  rememberChat(card.chatId, chat);
  return { ...card, chat };
}

// Every read of a card passes here (cardOf and panel previews). A read that sees a purchase marks the card's permission
// type in local storage, with those of the log rows of its approval id (read under another key earlier, say); Trust on
// activity rows is never offered for those types. Click decisions don't read the marks. Returns the card.
// Each type is its own key and a write sets only keys still missing, so tabs writing at once never undo each other
function notePurchase(card) {
  if (card.purchase !== true && !AAM.isPurchase(card)) return card;
  for (const p of [card.policy, card.approvalPolicy]) if (typeof p === 'string' && p) unsavedPurchase.policies.add(p);
  if (card.approvalId) unsavedPurchase.approvalIds.add(card.approvalId);
  storePurchase();
  return card;
}

// Writes what notePurchase queued. A type leaves the queue only once storage holds it, so a failed read or write is
// retried on the next scan even after the card is gone
function storePurchase() {
  if (!unsavedPurchase.policies.size && !unsavedPurchase.approvalIds.size) return;
  writeQueue = writeQueue.then(async () => {
    if (!contextAlive() || (!unsavedPurchase.policies.size && !unsavedPurchase.approvalIds.size)) return;
    const data = await chrome.storage.local.get(null);
    const ids = [...unsavedPurchase.approvalIds];
    for (const e of data.log || []) {
      if (!ids.includes(e.approvalId)) continue;
      for (const p of [e.policy, e.waitingInput?.policy]) if (typeof p === 'string' && p) unsavedPurchase.policies.add(p);
    }
    for (const id of ids) unsavedPurchase.approvalIds.delete(id);
    const missing = [...unsavedPurchase.policies].filter(p => !data[AAM.purchaseKey(p)]);
    for (const p of unsavedPurchase.policies) if (!missing.includes(p)) unsavedPurchase.policies.delete(p);
    if (!missing.length) return;
    await chrome.storage.local.set(Object.fromEntries(missing.map(p => [AAM.purchaseKey(p), 1])));
    for (const p of missing) unsavedPurchase.policies.delete(p);
  }).catch(() => {});
}

function pendingItem(card, key) {
  return { key, host: card.host, chat: card.chat, title: card.title, action: card.action, policy: card.policy, site: card.site, ids: card.chatId ? [card.chatId] : [], ...evidenceOf(card) };
}

const evidenceOf = item => ({ approvalId: item.approvalId || '', approvalPolicy: item.approvalPolicy || '', approvalHost: item.approvalHost || '', purchase: item.purchase ?? null, mixed: !!item.mixed });
function logEvidence(item) {
  const e = evidenceOf(item);
  return { approvalId: e.approvalId, policy: e.approvalPolicy, approvalHost: e.approvalHost, purchase: e.purchase, mixed: e.mixed };
}
const loggedEvidence = e => evidenceOf({ ...e, approvalPolicy: e.policy });
const sameApproval = (a, b) => !!a.approvalId && a.approvalId === b.approvalId;

// The fields AAM.ruleChange reads, as the Waiting list holds them for a card. A card's waiting row freezes them as
// waitingInput, the rows that replace it carry them unchanged, and Trust on the row builds its rule from them only
const INPUT_FIELDS = ['key', 'host', 'chat', 'action', 'policy', 'site'];
const ruleInput = c => ({ key: AAM.cardKey(c), host: c.host || '', chat: c.chat || '', action: c.action || '', policy: c.policy || '', site: c.site || '' });
const sameInput = (a, b) => INPUT_FIELDS.every(f => a[f] === b[f]);

// Marks the rows of a card whose frozen input some read of it disagrees with; the mark is never lifted. A card's rows are
// its key's waiting rows and newest row, whatever became of it (skipped in the popup, handled by another tab), and the
// rows of its approval id
function markInputChanged(log, key, reads) {
  const newest = log.find(e => e.key === key);
  const ofCard = e => e.key === key && (e === newest || e.result === 'pending' || reads.some(r => sameApproval(e, r)));
  const differs = e => reads.some(r => r.inputChanged || !sameInput(ruleInput(r), e.waitingInput));
  return log.map(e => (ofCard(e) && e.waitingInput && !e.inputChanged && differs(e) ? { ...e, inputChanged: true } : e));
}

// What the allowed row carries from the waiting rows it replaces: their frozen input when they all hold the same one,
// marked changed if any of them or any read of the card disagrees. Nothing when a replaced row has none
function carriedInput(rows, reads) {
  if (!rows.length || rows.some(e => !e.waitingInput)) return {};
  const input = rows[0].waitingInput;
  const changed = rows.some(e => e.inputChanged || !sameInput(e.waitingInput, input)) || reads.some(r => r.inputChanged || !sameInput(ruleInput(r), input));
  return { waitingInput: input, ...(changed && { inputChanged: true }) };
}

// The approval data a log row's Trust rests on, merged over reads of one approval. A read that found nothing keeps what
// another read found; two reads that disagree mark it mixed for good, and a purchase seen once stays a purchase, so a later
// read never makes a row more trustable
function mergeEvidence(a, b) {
  const out = evidenceOf(a);
  out.mixed ||= !!b.mixed;
  for (const field of ['approvalId', 'approvalPolicy', 'approvalHost']) {
    const value = b[field] || '';
    if (value && !out[field]) out[field] = value;
    else if (value && out[field] !== value) out.mixed = true;
  }
  out.purchase = out.purchase === true || b.purchase === true ? true : (out.purchase ?? b.purchase ?? null);
  return out;
}

// Merges reads of two cards with one key; unless both hold the same approval id, which approval a row is about is unknown
function mergeCards(a, b) {
  const out = mergeEvidence(a, b);
  if (!sameApproval(a, b)) out.mixed = true;
  return out;
}

// Rows of one approval (same key and approval id) may be written by several tabs and scans. Writing one merges the
// evidence of all of them and puts it on each, so a row never loses what another read of that approval saw
function shareEvidence(log, item) {
  const rows = log.filter(e => e.key === item.key && sameApproval(e, item));
  const evidence = rows.map(loggedEvidence).reduce(mergeEvidence, evidenceOf(item));
  return { evidence, log: rows.length ? log.map(e => (rows.includes(e) ? { ...e, ...logEvidence(evidence) } : e)) : log };
}

function addWaiting(waiting, item, keepEarlier = false) {
  const prev = waiting.get(item.key);
  if (!prev) return waiting.set(item.key, item);
  const inputChanged = !!prev.inputChanged || !!item.inputChanged || !sameInput(ruleInput(prev), ruleInput(item));
  waiting.set(item.key, { ...(keepEarlier ? prev : item), ...mergeCards(prev, item), ids: [...prev.ids, ...item.ids], ...(inputChanged && { inputChanged }) });
}

// 同一筆審批剛按過就先跳過等 muse 收掉：右側面板開著時聊天室和面板各一份，批次卡縮回單張卡時也會換新節點。
// 有審批 ID 就用 ID 認；沒有的話，同一張批次卡裡其他項目的 key 可能一樣，只能擋另一個位置（聊天室／面板）的同 key 卡
function handledElsewhere({ approvalId, surface }, key, now) {
  if (approvalId) return now - (handledIds.get(approvalId) || 0) < RETRY_AFTER_MS;
  const last = handledKeys.get(key);
  return !!last && last.surface !== surface && now - last.at < RETRY_AFTER_MS;
}

// 舊版信任的動作只記標題；看到同標題的卡就把權限種類補進規則，之後標題寫法不同的批次卡也認得
// A card without a title never touches a rule: rules without a title are permission-type rules and keep their own policy
function linkActionPolicy(card) {
  if (!card.policy || !card.action || linkedTitles.has(card.action)) return;
  if (!settings.actions.some(a => a.title === card.action && !a.policy)) return;
  linkedTitles.add(card.action);
  chrome.storage.sync.get({ actions: [] })
    .then(({ actions }) => chrome.storage.sync.set({ actions: actions.map(a => (a.title === card.action && !a.policy ? { ...a, policy: card.policy } : a)) }))
    .catch(() => {});
}

function rememberSeen(ids) {
  for (const id of ids) if (id) seenIds.add(id);
  dropOldest(seenIds);
}

function dropOldest(store) {
  if (store.size <= SEEN_LIMIT) return;
  for (const id of store.keys()) {
    store.delete(id);
    if (store.size <= SEEN_LIMIT / 2) break;
  }
}

// 全部待審扣掉在這個分頁出現過的；出現過又消失的是已經處理或正在處理，不算看不到。拿不到 bridge 資料時回傳 null
function hiddenPending() {
  const all = document.documentElement.getAttribute(PENDING_ATTR);
  return all === null ? null : all.split(' ').filter(id => id && !seenIds.has(id));
}

// 右側面板的待檢閱清單一次只展開一張，其他收成預覽列，預覽列上看得到標題和來源
function panelPreviews() {
  const section = document.querySelector(`${CARD_SELECTOR}[data-hatch-approval-surface="panel"]`)?.closest('section');
  if (!section) return [];
  return [...section.querySelectorAll(PREVIEW_SELECTOR)].filter(b => !b.closest(CARD_SELECTOR) && isClickable(b));
}

// 信任的審批收在預覽列裡就展開它，下一輪再按。展開會把原本那張收起來，所以這輪有卡在按就不動，一輪也只展開一張
function reviewPreviews(previews, now, waiting, canExpand, trustedKeys) {
  let trusted = 0;
  for (const [preview, card] of previews) {
    const key = AAM.cardKey(card);
    if (!AAG.canAutoApprove(settings, card, onceKey(card))) {
      addWaiting(waiting, pendingItem(card, key), true);
      continue;
    }
    if (canExpand && !trusted && settings.openBackground && now - (handledAt.get(preview) || 0) >= RETRY_AFTER_MS) {
      handledAt.set(preview, now);
      preview.click();
    }
    trusted++;
    trustedKeys.add(key);
  }
  return trusted;
}

async function approve(node, buttons, card, key, onceOnly) {
  // Read before this scan's syncWaiting drops the key, which happens before the click resolves
  const waited = waitingState.get(key);
  if (onceOnly) usedOnce.add(onceOnly);
  if (onceOnly && card.chatId && !onceFor.get(onceOnly)?.ids.length) onceFor.set(onceOnly, { ids: [card.chatId], moved: false });
  handledAt.set(node, Date.now());
  handledKeys.set(key, { at: Date.now(), surface: buttons.surface });
  if (buttons.approvalId) handledIds.set(buttons.approvalId, Date.now());
  settleUntil.set(buttons.body, Date.now() + SETTLE_MS);
  approving.set(key, (approving.get(key) || 0) + 1);
  // Every read of this card goes into the log entry: the scan's, the pre-click re-reads, and what was read while it waited
  const reads = [card];
  const kind = await clickAllow(node, buttons, settings.preferAlways && !onceOnly, (target, option) => stillAllowed(node, buttons, key, onceOnly, target, reads, option));
  const allReads = [...reads, ...(waited ? [waited] : [])];
  const evidence = allReads.reduce(mergeCards);
  if (approving.get(key) > 1) approving.set(key, approving.get(key) - 1);
  else approving.delete(key);
  const held = heldRows.delete(key);
  if (!kind) return releaseRefused(node, buttons, key, onceOnly, evidence, held, allReads);
  const tracked = unreadableCards.get(node);
  if (tracked && tracked.id === card.approvalId) {
    tracked.click = onceOnly ? 'popup request' : kind === 'always' ? 'auto always' : 'auto once';
  }
  waitingState.delete(key);
  console.info('[MAA] approved', card.host || card.action, card.chat);
  updateLocal({ log: [], approvals: 0, allowOnce: [] }, data => {
    const shared = shareEvidence(data.log, { key, ...evidence });
    // The card's waiting rows, and every row of its approval id: read under another key (a preview without its policy,
    // say), that row's input is not this card's, so the allowed row offers nothing
    const replaced = shared.log.filter(e => (e.key === key && e.result === 'pending') || sameApproval(e, card));
    // A waiting row of the key written for another approval id is not this card's input either
    const carried = carriedInput(replaced, allReads);
    if (replaced.some(e => e.key !== key || (e.approvalId || '') !== (card.approvalId || '')) && carried.waitingInput) carried.inputChanged = true;
    const conflictsWith = [...new Set(replaced.flatMap(e => e.conflictsWith || []))];
    const entry = { ts: Date.now(), key, host: card.host, chat: card.chat, title: card.title, action: card.action, ...logEvidence(shared.evidence), site: card.site, result: 'allowed', kind, ...carried, ...(conflictsWith.length && { conflictsWith }) };
    const log = shared.log.filter(e => !replaced.includes(e));
    const patch = { log: AAM.markConflicts([entry, ...log]).slice(0, AAM.LOG_LIMIT), approvals: data.approvals + 1 };
    if (onceOnly) patch.allowOnce = data.allowOnce.filter(k => k !== onceOnly);
    return patch;
  });
}

// Re-reads the card on fresh bridge data; a different key means the node now holds another approval, unless the scan's
// approval had no known chat and its chat has been read since. onceOnly is the "Just this once" key in use, or ''.
// With a target, the buttons are picked again from the attributes that same fresh mark wrote, and the target must still be the pick.
// option is set for a menu item picked by data: the item must still carry that same option
function stillAllowed(node, buttons, key, onceOnly, target, reads, option) {
  if (!node.isConnected) return false;
  const card = withKnownChat(cardOf(node, buttons));
  const named = !reads[0].chat && !!card.chatId && card.chatId === reads[0].chatId && keyWithoutChat(card) === key;
  reads.push(card);
  if ((AAM.cardKey(card) !== key && !named) || (onceOnly && !onceFits(card, onceOnly)) || !AAG.canAutoApprove(settings, card, onceOnly)) return false;
  if (!target) return true;
  // A card sent to the text rules must be sent there again by the attributes this fresh mark wrote, for the same approval
  if (buttons.textRules) return freshlyMarked(node) && (node.getAttribute(ID_ATTR) || '') === buttons.approvalId && takesTextRules(node);
  // Without data the check stays main's, except that data turning up since the scan sends the card back to the next scan
  // or that the node was reused for another approval
  if (!buttons.data) return !cardState(node) && !isBatch(node) && !(buttons.muse && freshlyMarked(node) && (node.getAttribute(ID_ATTR) || '') !== buttons.approvalId);
  if (!freshlyMarked(node) || (node.getAttribute(ID_ATTR) || '') !== (buttons.approvalId || '')) return false;
  if (option) return cardState(node) === 'clean' && JSON.stringify(optionOf(target)) === JSON.stringify(option);
  return AAM.samePick(buttons, findAllowButtons(node), target);
}

function freshlyMarked(node) {
  const token = node.getAttribute(MARK_REQUEST_ATTR);
  return !!token && node.getAttribute(MARKED_ATTR) === token;
}

// The click was refused on fresh data: forget it was handled so the next scan lists the card as waiting. What the refusing
// read saw (a purchase, say) goes onto the card's rows, which this scan may already have marked handled. held: the scan
// left the card's waiting rows 'pending' for the click; they become 'handled' now, as they would have without the click
function releaseRefused(node, buttons, key, onceOnly, evidence, held, reads) {
  updateLocal({ log: [] }, data => {
    const log = held ? markInputChanged(data.log, key, reads).map(e => (e.key === key && e.result === 'pending' ? { ...e, result: 'handled' } : e)) : data.log;
    return { log: AAM.markConflicts(shareEvidence(log, { key, ...evidence }).log) };
  });
  handledAt.delete(node);
  handledKeys.delete(key);
  if (buttons.approvalId) handledIds.delete(buttons.approvalId);
  settleUntil.delete(buttons.body);
  if (onceOnly) usedOnce.delete(onceOnly);
  console.info('[MAA] click refused on fresh data', key);
  scheduleScan();
}

// 右側面板和批次卡把一律允許收進「更多允許選項」選單，要的話打開選單去按；選單裡沒有才按允許一次
// allowed() is asked right before clicking, and again after the menu wait, since muse may have swapped the card meanwhile.
// Returns null when nothing was clicked
async function clickAllow(node, buttons, preferAlways, allowed) {
  const { always, once, menu, data, state } = buttons;
  if (!allowed()) return null;
  // bridge.js reads menu items from data in the compact layout only, so another card read from data never opens the menu
  const byData = state === 'clean' && node.getAttribute(LAYOUT_ATTR) === 'compact';
  const item = preferAlways && !always && once && menu && (!data || byData) && isClickable(menu) ? await openAlwaysItem(menu, byData && node) : null;
  const option = item && byData ? optionOf(item) : null;
  const target = item || AAM.clickTarget(buttons, preferAlways);
  const inPlace = item
    ? node.contains(menu) && !!document.getElementById(menu.getAttribute('aria-controls'))?.contains(item)
    : !!target && target.isConnected && node.contains(target);
  if (!inPlace || !allowed(target, option) || !isClickable(target) || (item && !isVisible(menu))) {
    if (item) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return null;
  }
  target.click();
  return (item || target === always) ? 'always' : 'once';
}

// Radix 選單要 pointerdown 才會打開，選項渲染在卡片外，從 aria-controls 找；找不到一律允許就關掉選單
// With dataNode, that row is marked afresh once the menu is open, and only an item confirmed as always counts
async function openAlwaysItem(menu, dataNode) {
  if (menu.getAttribute('aria-expanded') !== 'true') {
    menu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
  }
  for (let waited = 0; waited < MENU_WAIT_MS; waited += 100) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const list = document.getElementById(menu.getAttribute('aria-controls'));
    if (!list) continue;
    if (dataNode) freshPurchase(dataNode);
    const isAlways = i => (dataNode ? AAM.optionRole(optionOf(i)) === 'always' && isClickable(i) : ALWAYS_RE.test(labelOf(i)));
    const item = [...list.querySelectorAll('[role="menuitem"]')].find(isAlways);
    if (item) return item;
    break;
  }
  if (menu.getAttribute('aria-expanded') === 'true') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return null;
}

// 跟上一輪比對：新出現的記成等你決定，消失的代表使用者自己在 muse 處理了，最後回報給背景算工具列數字
function syncWaiting(waiting, now, tracking, trustedKeys = new Set()) {
  if (!tracking) for (const k of [...waitingState.keys(), ...heldRows]) untracked.add(k);
  if (!tracking) waiting = [];
  const seen = new Set(waiting.map(w => w.key));
  const added = waiting.filter(w => !waitingState.has(w.key));
  const gone = tracking ? [...waitingState.keys()].filter(k => !seen.has(k)) : [];
  if (!tracking) waitingState.clear();
  for (const w of added) waitingState.set(w.key, { ...w, ts: now });
  for (const k of gone) waitingState.delete(k);
  const refreshed = refreshEvidence(waiting, added);
  for (const w of waiting) waitingState.get(w.key).ids = w.ids;
  if (!waitingState.size) blockedBanner = { text: '', at: 0 };
  // A card that left because the extension is clicking it, or will (trusted now, or a trusted preview it expands), keeps its
  // 'pending' row for the click to replace. Once nothing on the page is handling it, the row turns 'handled' as on main
  const busy = k => approving.has(k) || trustedKeys.has(k);
  if (!tracking) heldRows.clear();
  // Back on: a card this tab left waiting or held when it was turned off and no longer sees turns 'handled' as a card
  // that went away would, unless the extension is about to click it
  const resumed = tracking ? [...untracked].filter(k => !seen.has(k)) : [];
  if (tracking) untracked.clear();
  for (const k of [...gone, ...resumed]) if (busy(k)) heldRows.add(k);
  const released = [...heldRows].filter(k => !busy(k));
  for (const k of released) heldRows.delete(k);
  const handled = [...new Set([...gone.filter(k => !busy(k)), ...released, ...resumed.filter(k => !busy(k))])];
  if (added.length || handled.length || refreshed.length) recordWaitingChanges(added, handled, refreshed);
  const items = [...waitingState.values()];
  const report = items.map(i => i.key).join('\n');
  if (report === lastReported) return;
  lastReported = report;
  chrome.runtime.sendMessage({ type: 'pending', items }).catch(() => {});
}

// A card still waiting may be read with data this scan that an earlier scan could not read (bridge.js not loaded yet, or
// several approvals at once); its waiting item takes the merged evidence, mixed unless both reads hold one approval id. The
// log row is filled only from reads of its own approval id (recordWaitingChanges). Returns the items that changed
function refreshEvidence(waiting, added) {
  const refreshed = [];
  for (const w of waiting) {
    const prev = waitingState.get(w.key);
    if (!prev || added.includes(w)) continue;
    const evidence = mergeCards(prev, w);
    const inputChanged = !!prev.inputChanged || !!w.inputChanged || !sameInput(ruleInput(prev), ruleInput(w));
    if (JSON.stringify(evidence) === JSON.stringify(evidenceOf(prev)) && inputChanged === !!prev.inputChanged) continue;
    waitingState.set(w.key, { ...prev, ...evidence, ...(inputChanged && { inputChanged }) });
    refreshed.push(waitingState.get(w.key));
  }
  return refreshed;
}

function recordWaitingChanges(added, gone, refreshed = []) {
  updateLocal({ log: [], dismissed: [] }, data => {
    // The log is shared by every muse tab, so a row is filled only by reads of the approval that wrote it
    let log = data.log.map(e => (gone.includes(e.key) && e.result === 'pending' ? { ...e, result: 'handled' } : e));
    for (const w of refreshed) log = markInputChanged(shareEvidence(log, w).log, w.key, [w]);
    const fresh = [];
    for (const w of added) {
      const shared = shareEvidence(log, w);
      log = shared.log;
      // Another tab already lists this key; the Waiting list shows the earliest card of a key, so its row stays the one
      // row, marked if this tab reads the card differently or reads another approval (a tab that closed left the row)
      if (log.some(e => e.key === w.key && e.result === 'pending')) {
        log = reuseWaitingRow(markInputChanged(log, w.key, [w]), w);
        continue;
      }
      fresh.push({ ts: Date.now(), key: w.key, host: w.host, chat: w.chat, title: w.title, action: w.action, ...logEvidence(shared.evidence), site: w.site, result: 'pending', waitingInput: ruleInput(w), ...(w.inputChanged && { inputChanged: true }) });
    }
    return { log: AAM.markConflicts([...fresh, ...log]).slice(0, AAM.LOG_LIMIT), dismissed: data.dismissed.filter(k => waitingState.has(k)) };
  });
}

// A key's waiting row read for another approval id is never reused silently: it is marked changed, takes a purchase the
// read saw, and names the read's approval id so that approval's own rows are marked too (AAM.markConflicts)
function reuseWaitingRow(log, w) {
  const id = w.approvalId || '';
  return log.map(e => {
    if (e.key !== w.key || e.result !== 'pending' || (e.approvalId || '') === id) return e;
    const conflictsWith = id ? [...new Set([...(e.conflictsWith || []), id])] : e.conflictsWith;
    return { ...e, inputChanged: true, ...(w.purchase === true && { purchase: true }), ...(conflictsWith && { conflictsWith }) };
  });
}

// Chat-surface cards whose approval data bridge.js could not read cleanly; panel cards use text rules by design
function unreadableChatNodes() {
  const nodes = [];
  for (const card of document.querySelectorAll(CHAT_CARD_SELECTOR)) {
    const items = [...card.querySelectorAll(SUB_APPROVAL_SELECTOR)].filter(item => item.querySelector(PRIMARY_SELECTOR));
    const scopes = items.length ? items : [card];
    for (const scope of scopes) {
      // An expander alone is not a pending decision
      if (![...scope.querySelectorAll(PRIMARY_SELECTOR)].some(isClickable) && !hasDeny(scope)) continue;
      if (scope.getAttribute(DATA_PATH_ATTR) === 'missing' || !scope.hasAttribute(ID_ATTR)) nodes.push(scope);
    }
  }
  return nodes;
}

function reportCardType(node, card) {
  const policy = node.getAttribute(POLICY_ATTR) || '';
  const payload = node.getAttribute('data-maa-report-payload');
  if (node.hasAttribute(PURCHASE_ATTR)) return 'purchase';
  if (policy === AAM.UPLOAD_POLICY) return 'upload';
  if (AAM.isPurchase(card)) return 'purchase';
  if (card.host) return 'website';
  if (payload === 'network' || policy === 'tool.web_fetch') return 'web access';
  if (payload === 'connector' || policy.startsWith('connector.')) return 'connector action';
  if (/\bupload\b|上傳|上传|アップロード/i.test(card.title)) return 'upload';
  return 'unknown';
}

function reportTaskSource(node, text, batch) {
  const source = node.getAttribute('data-maa-report-source');
  if (source === 'scheduled task') return source;
  const fromText = AAM.reportSource(text);
  if (fromText !== 'unknown') return fromText;
  if (source || !batch) return source;
  // A shared caption can describe the whole batch. Text inside a sibling item cannot.
  const card = node.closest(CHAT_CARD_SELECTOR);
  const captions = [...card.querySelectorAll('p')].filter(p => !p.closest(SUB_APPROVAL_SELECTOR));
  return AAM.reportSource(captions.map(labelOf).join(' '));
}

function unreadableDetails(node, tracked) {
  const batch = !node.matches(CHAT_CARD_SELECTOR);
  const text = labelOf(node);
  const card = AAM.parseCard(text, batch ? subHeading(node) : '');
  const reason = node.getAttribute('data-maa-read-error') || (node.getAttribute(STATE_ATTR) === 'anomalous' ? 'inconsistent options' : 'missing data');
  return AAM.reportDetails({
    layout: batch ? 'batch item' : 'single',
    type: reportCardType(node, card),
    source: reportTaskSource(node, text, batch),
    reason: tracked.id ? reason : 'no approval ID',
    click: tracked.click,
  });
}

// Count only trusted clicks on a tracked decision button. A disappearing card alone proves nothing.
function recordManualClick(event) {
  if (!event.isTrusted || !unreadableCards.size) return;
  const button = event.target.closest?.(BUTTON_SELECTOR);
  const node = button?.closest(SUB_APPROVAL_SELECTOR) || button?.closest(CHAT_CARD_SELECTOR);
  const tracked = unreadableCards.get(node);
  if (!tracked || tracked.id !== (node.getAttribute(ID_ATTR) || '')) return;
  const pick = findAllowButtons(node);
  if (DENY_RE.test(labelOf(button)) || AAM.optionRole({ kind: button.getAttribute(OPTION_KIND_ATTR) }) === 'deny') tracked.click = 'manual deny';
  else if (pick && (button === pick.once || button === pick.always)) tracked.click = 'manual allow';
}

// Keep IDs and text in this tab only. A DOM node can be reused for another approval.
function syncUnreadable(now, tracking) {
  const current = new Set(tracking ? unreadableChatNodes() : []);
  for (const node of unreadableCards.keys()) if (!current.has(node)) unreadableCards.delete(node);
  const groups = new Map();
  let count = 0;
  for (const node of current) {
    const id = node.getAttribute(ID_ATTR) || '';
    const text = id ? '' : labelOf(node);
    const tracked = unreadableCards.get(node);
    if (!tracked || tracked.id !== id || tracked.text !== text) {
      unreadableCards.set(node, { id, text, since: now, click: 'none observed' });
      continue;
    }
    if (now - tracked.since < UNREADABLE_DEBOUNCE_MS) continue;
    count++;
    const details = unreadableDetails(node, tracked);
    const key = JSON.stringify(details);
    if (groups.has(key)) groups.get(key).count++;
    else if (groups.size < AAM.REPORT_GROUP_LIMIT) groups.set(key, { ...details, count: 1 });
  }
  if (count > 0) {
    const raw = (document.documentElement.getAttribute('lang') || document.documentElement.lang || '').trim();
    const summary = { count, lang: AAM.reportLanguage(raw), groups: [...groups.values()] };
    const signature = JSON.stringify(summary);
    if (signature === lastUnreadable.signature && now - lastUnreadable.at < UNREADABLE_REFRESH_MS) return;
    lastUnreadable = { count, at: now, signature };
    chrome.storage.local.set({ unreadable: { ...summary, lastSeen: now } }).catch(() => {});
  } else if (lastUnreadable.count > 0) {
    lastUnreadable = { count: 0, at: now };
    chrome.storage.local.set({ unreadable: { count: 0, lastSeen: 0, lang: '' } }).catch(() => {});
  }
}

function bannerText() {
  const el = document.querySelector(BACKGROUND_SURFACE_SELECTOR);
  return el ? labelOf(el) : '';
}

// 把別的聊天室來的審批叫出來；叫出來都不信任的話，同一批 10 分鐘內不再點
function openBackgroundApproval(now, signature, hidden) {
  if (!signature || (signature === blockedBanner.text && now - blockedBanner.at < REVIEW_BLOCK_MS)) return;
  const target = backgroundEntry(hidden);
  if (!target) return;
  // 剛點頭像打開面板、接著切到核可頁的話不用等
  const followUp = target.matches('button[aria-pressed]') && signature === lastClickedBanner;
  if (now - lastReviewAt < REVIEW_RETRY_MS && !followUp) return;
  lastReviewAt = now;
  lastClickedBanner = signature;
  target.click();
}

// 有「N 項工作需要檢閱」就點檢閱。這個聊天室自己也有卡在等時 muse 不顯示這個提示，
// 這時右側面板開著就切到核可頁，關著就點頭像打開（會停在上次的分頁，下一輪再切）
function backgroundEntry(hidden) {
  const review = document.querySelector(`${BACKGROUND_SURFACE_SELECTOR} button`);
  if (review && isClickable(review)) return review;
  if (!hidden?.length) return null;
  const tab = [...document.querySelectorAll('button[aria-pressed]')].find(b => APPROVALS_TAB_RE.test(b.getAttribute('aria-label') || ''));
  if (tab) return tab.getAttribute('aria-pressed') === 'true' ? null : tab;
  const avatar = document.querySelector(AVATAR_SELECTOR);
  return avatar && isClickable(avatar) ? avatar : null;
}

// content script 裡多個地方會同時改 local storage，排隊寫入避免互相蓋掉
function updateLocal(defaults, fn) {
  writeQueue = writeQueue
    .then(() => (contextAlive() ? chrome.storage.local.get(defaults) : null))
    .then(data => {
      const patch = data && fn(data);
      return patch && Object.keys(patch).length ? chrome.storage.local.set(patch) : null;
    })
    .catch(() => {});
}

// A spent key leaves usedOnce once storage drops it, so a later "just this once" for the same card works again
function forgetUsedOnce() {
  for (const store of [usedOnce, onceFor]) for (const key of store.keys()) if (!allowOnce.includes(key)) store.delete(key);
}

let pending = null;
function scheduleScan() {
  if (pending) return;
  pending = setTimeout(() => { pending = null; scan(); }, 300);
}

const observer = new MutationObserver(scheduleScan);
document.addEventListener?.('click', recordManualClick, true);
observer.observe(document.documentElement, { childList: true, subtree: true });
const timer = setInterval(scan, 2000);

chrome.storage.sync.get(AAM.SETTINGS_DEFAULTS, stored => {
  settings = stored;
  scheduleScan();
});
chrome.storage.local.get({ allowOnce: [] }, stored => {
  receiveOnce(stored.allowOnce);
  scheduleScan();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    for (const key of Object.keys(AAM.SETTINGS_DEFAULTS)) if (changes[key]) settings[key] = changes[key].newValue ?? AAM.SETTINGS_DEFAULTS[key];
  }
  if (area === 'local' && changes.allowOnce) receiveOnce(changes.allowOnce.newValue || []);
  if (area === 'sync' || (area === 'local' && changes.allowOnce)) {
    blockedBanner = { text: '', at: 0 };
    lastReviewAt = 0;
    scheduleScan();
  }
});
