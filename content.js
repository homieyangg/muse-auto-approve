'use strict';

// ボタンの文字とカード本文の判断は shared.js に集約し、UI言語と承認カードの言語を別々に追加できるようにする
const { ALWAYS_RE, DENY_RE, CONTEXT_RE, APPROVALS_TAB_RE } = AAM;
const MAX_DEPTH = 6;
const MAX_CONTEXT_TEXT = 1500;
const RETRY_AFTER_MS = 5000;
const SETTLE_MS = 1000;
const BUTTON_SELECTOR = 'button, [role="button"]';
// コネクタ動作カードの許可ボタンには動作そのものが書かれている（例：送信）ため文字では認識できず、muse が付ける主要アクションで認識する
const PRIMARY_SELECTOR = '[data-hatch-approval-primary-action="true"]';
const SUB_APPROVAL_SELECTOR = '[role="button"][aria-expanded]';
const MENU_SELECTOR = '[aria-haspopup="menu"]';
const PREVIEW_SELECTOR = 'button[aria-expanded="false"]';
const MENU_WAIT_MS = 1000;
const BACKGROUND_SURFACE_SELECTOR = '[data-testid="hatch-inline-approval-card"][data-hatch-background-approval-surface="true"]';
const CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]:not([data-hatch-background-approval-surface="true"])';
const CHAT_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="chat"]`;
const REVIEW_RETRY_MS = 10000;
const REVIEW_BLOCK_MS = 10 * 60 * 1000;
const UNREADABLE_DEBOUNCE_MS = 3000;
const UNREADABLE_REFRESH_MS = 60000;
const LANG_CODE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;
// bridge.js が React 内部から読み取って DOM に付けた承認 ID、権限種別、保留中の全 ID
const ID_ATTR = 'data-maa-approval-id';
// bridge.js が、muse のデータがその承認をチェックアウトまたは購入と示すときに設定する
const PURCHASE_ATTR = 'data-maa-purchase';
// ノードに対して発火し、bridge.js に同期的に再マークさせる。リクエストトークンを MARKED_ATTR にエコーする
const MARK_EVENT = 'maa-mark';
const MARK_REQUEST_ATTR = 'data-maa-mark-request';
const MARKED_ATTR = 'data-maa-marked';
const POLICY_ATTR = 'data-maa-policy';
const PENDING_ATTR = 'data-maa-pending';
const SITE_ATTR = 'data-maa-site';
// muse が保持する承認自身の host フィールド。例：アップロードカードでは 'browser'
const HOST_ATTR = 'data-maa-host';
// bridge.js が muse の decisionOptions からチャットカードの各決定ボタンに設定するもの、およびカードまたは項目に対するカード状態
const OPTION_KIND_ATTR = 'data-maa-option-kind';
const LABEL_KIND_ATTR = 'data-maa-label-kind';
const SCOPE_ATTR = 'data-maa-scope';
const STATE_ATTR = 'data-maa-state';
const DATA_PATH_ATTR = 'data-maa-data-path';
const SEEN_LIMIT = 2000;
const AVATAR_SELECTOR = '[data-hatch-avatar-interaction="true"]';
// 右クリックメニューがあるのはサイドチャットの行だけ。主要チャットや WhatsApp のようなチャンネルにはない
const CHAT_ROW_SELECTOR = '[data-testid="hatch-thread-row"][data-slot="context-menu-trigger"]';

let settings = { ...AAM.SETTINGS_DEFAULTS };
let allowOnce = [];
// 「今回だけ」はクリックで既に使われたキー。ストレージが追いつく前でも、1回の押下で承認されるカードは1枚だけ
const usedOnce = new Set();
const handledAt = new WeakMap();
const handledKeys = new Map();
const handledIds = new Map();
const seenIds = new Set();
const linkedTitles = new Set();
const settleUntil = new WeakMap();
const waitingState = new Map();
// ログ専用：クリック処理中のキーと、カードがクリックされるために待機集合を離れたことで待機行が 'pending' のままになったキー。
// その場合クリックは 'handled' と 'allowed' ではなく、その代わりに 'allowed' 行を1行だけ記録する
const approving = new Map();
const heldRows = new Set();
// ログ専用：拡張がオフになった時点でこのタブが待機中または保留中だったキー。次回の追跡スキャンで確定する
const untracked = new Set();
const unreadableSince = new Map();
let lastUnreadable = { count: 0, at: 0 };
let lastReviewAt = 0;
let lastClickedBanner = '';
let blockedBanner = { text: '', at: 0 };
let lastReported = null;
let lastChats = '';
let writeQueue = Promise.resolve();
// このタブが見たがまだ保存されていない購入種別（およびログ行がより多くを与える承認 id）
const unsavedPurchase = { policies: new Set(), approvalIds: new Set() };

function labelOf(el) {
  return (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
}

function isClickable(el) {
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
  return el.getClientRects().length > 0;
}

// bridge.js がマーク済みの muse カードに書いたカード状態と選択肢属性で選ぶ。それらがなければ main と同様にボタンの文字で選ぶ
function findAllowButtons(scope) {
  const candidates = [...scope.querySelectorAll(BUTTON_SELECTOR)].filter(isClickable).map(b => ({
    el: b,
    text: labelOf(b),
    primary: b.matches(PRIMARY_SELECTOR),
    menu: b.matches(MENU_SELECTOR),
    kind: b.getAttribute(OPTION_KIND_ATTR) || '',
    labelKind: b.getAttribute(LABEL_KIND_ATTR) || '',
    scope: b.getAttribute(SCOPE_ATTR) || '',
  }));
  return AAM.pickAllowButtons(candidates, cardState(scope));
}

// bridge.js がこのカードの選択肢を読んだ場合は 'clean' または 'anomalous'。それ以外、およびテキストルールを使うカードでは ''
function cardState(scope) {
  const state = (scope.closest(CARD_SELECTOR) && scope.getAttribute(ID_ATTR) && scope.getAttribute(STATE_ATTR)) || '';
  return state && !takesTextRules(scope) ? state : '';
}

// AAM.takesTextRules がパネル側コピーのテキストルールへ送る、単一のチャットカード（まとめカードの項目ではない）
function takesTextRules(scope) {
  if (!scope.matches(CHAT_CARD_SELECTOR)) return false;
  const buttons = [...scope.querySelectorAll(BUTTON_SELECTOR)].map(b => ({
    kind: b.getAttribute(OPTION_KIND_ATTR) || '',
    labelKind: b.getAttribute(LABEL_KIND_ATTR) || '',
    scope: b.getAttribute(SCOPE_ATTR) || '',
  }));
  return AAM.takesTextRules({ state: scope.getAttribute(STATE_ATTR), policy: scope.getAttribute(POLICY_ATTR), menu: !!scope.querySelector(MENU_SELECTOR), buttons });
}

// ボタン領域から上方へ、ボタン以外の文字を持つ最初のコンテナ（カード本体）を探す。それだけを使って外部連携承認かどうかを判断し、それより外へは登らない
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

// まとめカード各項目のタイトルは span[title] にあり、文字と span の間に空白はない。例：「在GmailSend email」
function subHeading(item) {
  const head = item.querySelector('span[title]');
  return head ? [...head.childNodes].map(n => n.textContent).join(' ') : '';
}

// muse は承認カードに hatch-inline-approval-card と印を付けるため、まずその印でカードを認識する。同時に複数項目の承認が必要な場合は1枚にまとめられ、各項目にボタンがあるので、項目ごとに分けて処理する。
// 印のないものだけ旧来の判断を使う：拒否ボタンから上方へ、許可ボタンを持つ最も近いコンテナを探し、カードの文字がウェブサイトへのアクセスらしく見えるかを見る
function approvalCards() {
  const cards = new Map();
  for (const card of document.querySelectorAll(CARD_SELECTOR)) {
    const items = [...card.querySelectorAll(SUB_APPROVAL_SELECTOR)].filter(item => item.querySelector(PRIMARY_SELECTOR));
    const scopes = items.length ? items.map(item => [item, subHeading(item)]) : [[card, '']];
    for (const [node, heading] of scopes) {
      // bridge が承認 ID を付けていれば承認であることが確定するので、拒否ボタンの文字で判断する必要はない
      const found = (node.hasAttribute(ID_ATTR) || hasDeny(node)) && findAllowButtons(node);
      // 選択肢は読めたがクリックしてよいものが何もないカードも、待機中として一覧に載る
      const state = cardState(node);
      const buttons = found || (state && { always: null, once: null, data: true, state });
      if (!buttons) continue;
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

// 拡張が再読み込みされると、古いタブに残ったこのスクリプトは chrome.* の権限を失うため、自ら停止してタブの再読み込みで新版に替わるのを待つ
function contextAlive() {
  if (chrome.runtime?.id) return true;
  observer.disconnect();
  clearInterval(timer);
  return false;
}

// サイドバーが開いているときはサイドチャット名を記録し、信頼リストで選べるようにする。閉じると一式が DOM から消えるため、前回記録したものを保持する
function recordChats() {
  const names = [...document.querySelectorAll(CHAT_ROW_SELECTOR)]
    .map(row => AAM.cleanText(row.querySelector('[title]')?.getAttribute('title')))
    .filter(Boolean);
  const json = JSON.stringify([...new Set(names)]);
  if (!names.length || json === lastChats) return;
  lastChats = json;
  chrome.storage.local.set({ museChats: JSON.parse(json) }).catch(() => {});
}

// ページ上の承認カードをスキャンする：信頼済みのものはクリックし、そうでないものは「あなたの判断待ち」に載せる
function scan() {
  if (!contextAlive()) return;
  storePurchase();
  recordChats();
  const cards = settings.enabled ? [...approvalCards()] : [];
  const previews = settings.enabled ? panelPreviews() : [];
  rememberSeen([...cards.map(([, b]) => b.approvalId), ...previews.map(p => p.getAttribute(ID_ATTR))]);
  const now = Date.now();
  const waiting = new Map();
  const busyCards = new Set();
  const trustedKeys = new Set();
  let trusted = 0;
  for (const [node, buttons] of cards) {
    const card = cardOf(node, buttons);
    const key = AAM.cardKey(card);
    linkActionPolicy(card);
    if (handledElsewhere(buttons, key, now)) {
      trusted++;
      trustedKeys.add(key);
      busyCards.add(buttons.body);
      continue;
    }
    const onceOnly = onceAllowed(key);
    const clickable = !!AAM.clickTarget(buttons, settings.preferAlways && !onceOnly);
    if (!clickable || !AAG.canAutoApprove(settings, card, onceOnly)) {
      addWaiting(waiting, pendingItem(card, key));
      continue;
    }
    trusted++;
    trustedKeys.add(key);
    // まとめカードは1項目が処理中の間、muse が同じカードの他の項目へのクリックを無視するため、1枚のカードにつき1ラウンドで1項目だけ押す；
    // 押した後は muse がカード全体を再描画する（残り1項目になると単一カードに戻り、ノードが差し替わる）ため、描画が終わってから次の項目を押し、同じ項目が二度押されないようにする
    if (busyCards.has(buttons.body) || now < (settleUntil.get(buttons.body) || 0)) continue;
    busyCards.add(buttons.body);
    if (now - (handledAt.get(node) || 0) >= RETRY_AFTER_MS) approve(node, buttons, card, key, onceOnly);
  }
  trusted += reviewPreviews(previews, now, waiting, !trusted, trustedKeys);
  const banner = bannerText();
  const tracking = settings.enabled;
  // 他のチャットのカードが折りたたまれ「要確認」の提示だけになった場合も「あなたの判断待ち」に残す。ユーザーが処理済みとはみなさない
  if (!(tracking && !cards.length && banner && waitingState.size)) syncWaiting([...waiting.values()], now, tracking, trustedKeys);
  try {
    syncUnreadable(now, tracking);
  } catch (e) {
    console.warn('[MAA] unreadable check failed', e);
  }
  if (!settings.enabled || !settings.openBackground || trusted) return;
  // 押せるカードがない場合：画面に見えない承認（他のチャット、スケジュール）があれば右側パネルの承認タブを開いて呼び出す；
  // 開いても信頼できない場合は、同じ承認の組をしばらく再クリックしない
  const hidden = hiddenPending();
  const signature = hidden?.length ? hidden.join(' ') : banner;
  const panelOpen = previews.length || cards.some(([, b]) => b.surface === 'panel');
  if (!panelOpen) openBackgroundApproval(now, signature, hidden);
  else blockedBanner = { text: lastClickedBanner || signature, at: now };
}

function onceAllowed(key) {
  return allowOnce.includes(key) && !usedOnce.has(key);
}

// bridge.js にノードの今すぐの再マークを求める：true/false はその新しい答え、null は答えなかったことを意味する（未読み込み、または React データなし）
function freshPurchase(node) {
  const token = Math.random().toString(36).slice(2);
  node.setAttribute(MARK_REQUEST_ATTR, token);
  node.dispatchEvent(new CustomEvent(MARK_EVENT));
  return node.getAttribute(MARKED_ATTR) === token ? node.hasAttribute(PURCHASE_ATTR) : null;
}

// まとめカードのどこかに購入があれば、他の項目も保留する
function purchaseState(node, body) {
  return AAG.combinePurchase(body === node ? [freshPurchase(node)] : [freshPurchase(node), freshPurchase(body)]);
}

// bridge.js が今しがた再マークした属性からカードを構築する。拒否ボタン経由で見つけたカードには bridge データがない。
// approvalId、approvalPolicy、approvalHost は読み取ったままの muse のデータで、parseCard がカードをウェブサイトとして
// 読む場合でもログ用に保持される
function cardOf(node, buttons) {
  const purchase = buttons.muse ? purchaseState(node, buttons.body) : null;
  const attr = name => (buttons.muse && node.getAttribute(name)) || '';
  return notePurchase({ ...AAM.parseCard(labelOf(buttons.body), buttons.heading, attr(POLICY_ATTR), attr(SITE_ATTR)), purchase, approvalId: attr(ID_ATTR), approvalPolicy: attr(POLICY_ATTR), approvalHost: attr(HOST_ATTR) });
}

// カードのすべての読み取りはここを通る（cardOf とパネルのプレビュー）。購入を見た読み取りは、そのカードの権限種別を
// ローカルストレージに記録し、その承認 id のログ行にある種別（別のキーで先に読まれたものなど）もあわせる。活動行での
// Trust は、それらの種別については決して提示されない。クリックの判断はこの記録を読まない。カードを返す。
// 各種別がそれぞれ独立したキーで、書き込みはまだ欠けているキーだけを設定するため、複数のタブが同時に書いても互いに打ち消し合わない
function notePurchase(card) {
  if (card.purchase !== true && !AAM.isPurchase(card)) return card;
  for (const p of [card.policy, card.approvalPolicy]) if (typeof p === 'string' && p) unsavedPurchase.policies.add(p);
  if (card.approvalId) unsavedPurchase.approvalIds.add(card.approvalId);
  storePurchase();
  return card;
}

// notePurchase がキューに入れたものを書き込む。種別はストレージに保存されて初めてキューを離れるため、読み取りや書き込みに失敗しても
// カードが消えた後でも次のスキャンで再試行される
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
  return { key, host: card.host, chat: card.chat, title: card.title, action: card.action, policy: card.policy, site: card.site, ...evidenceOf(card) };
}

const evidenceOf = item => ({ approvalId: item.approvalId || '', approvalPolicy: item.approvalPolicy || '', approvalHost: item.approvalHost || '', purchase: item.purchase ?? null, mixed: !!item.mixed });
function logEvidence(item) {
  const e = evidenceOf(item);
  return { approvalId: e.approvalId, policy: e.approvalPolicy, approvalHost: e.approvalHost, purchase: e.purchase, mixed: e.mixed };
}
const loggedEvidence = e => evidenceOf({ ...e, approvalPolicy: e.policy });
const sameApproval = (a, b) => !!a.approvalId && a.approvalId === b.approvalId;

// AAM.ruleChange が読むフィールドで、待機リストがカードについて保持しているもの。カードの待機行はそれらを
// waitingInput として凍結し、それを置き換える行はそのまま引き継ぎ、その行での Trust はそれらだけからルールを構築する
const INPUT_FIELDS = ['key', 'host', 'chat', 'action', 'policy', 'site'];
const ruleInput = c => ({ key: AAM.cardKey(c), host: c.host || '', chat: c.chat || '', action: c.action || '', policy: c.policy || '', site: c.site || '' });
const sameInput = (a, b) => INPUT_FIELDS.every(f => a[f] === b[f]);

// 凍結された入力と、いずれかの読み取りが一致しないカードの行に印を付ける。この印は決して外れない。カードの行とは
// そのキーの待機行と最新行（ポップアップでスキップされた、別のタブが処理したなど、その後の状態を問わない）、および
// その承認 id の行である
function markInputChanged(log, key, reads) {
  const newest = log.find(e => e.key === key);
  const ofCard = e => e.key === key && (e === newest || e.result === 'pending' || reads.some(r => sameApproval(e, r)));
  const differs = e => reads.some(r => r.inputChanged || !sameInput(ruleInput(r), e.waitingInput));
  return log.map(e => (ofCard(e) && e.waitingInput && !e.inputChanged && differs(e) ? { ...e, inputChanged: true } : e));
}

// 置き換えられる待機行から allowed 行が引き継ぐもの：すべて同じ凍結入力を持つ場合はその入力。
// それらのいずれか、またはカードのいずれかの読み取りが一致しなければ changed と印を付ける。置き換えられる行に何もなければ何も引き継がない
function carriedInput(rows, reads) {
  if (!rows.length || rows.some(e => !e.waitingInput)) return {};
  const input = rows[0].waitingInput;
  const changed = rows.some(e => e.inputChanged || !sameInput(e.waitingInput, input)) || reads.some(r => r.inputChanged || !sameInput(ruleInput(r), input));
  return { waitingInput: input, ...(changed && { inputChanged: true }) };
}

// ログ行の Trust が依拠する承認データ。1件の承認に対する複数の読み取りをマージしたもの。何も見つからなかった読み取りは、別の
// 読み取りが見つけたものを保持する。不一致の読み取りが2つあれば mixed と印を付け続け、一度購入と見えたものは購入のままなので、後の
// 読み取りで行がより信頼できるようになることは決してない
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

// 1つのキーを持つ2枚のカードの読み取りをマージする。両者が同じ承認 id を持つ場合を除き、その行がどの承認についてのものかは不明
function mergeCards(a, b) {
  const out = mergeEvidence(a, b);
  if (!sameApproval(a, b)) out.mixed = true;
  return out;
}

// 1件の承認の行（同じキーと承認 id）は複数のタブやスキャンで書かれることがある。1行書くときは
// それらすべての証拠をマージして各行に載せるため、ある行が、その承認の別の読み取りが見たものを失うことはない
function shareEvidence(log, item) {
  const rows = log.filter(e => e.key === item.key && sameApproval(e, item));
  const evidence = rows.map(loggedEvidence).reduce(mergeEvidence, evidenceOf(item));
  return { evidence, log: rows.length ? log.map(e => (rows.includes(e) ? { ...e, ...logEvidence(evidence) } : e)) : log };
}

function addWaiting(waiting, item, keepEarlier = false) {
  const prev = waiting.get(item.key);
  if (!prev) return waiting.set(item.key, item);
  const inputChanged = !!prev.inputChanged || !!item.inputChanged || !sameInput(ruleInput(prev), ruleInput(item));
  waiting.set(item.key, { ...(keepEarlier ? prev : item), ...mergeCards(prev, item), ...(inputChanged && { inputChanged }) });
}

// 同じ承認を押したばかりの間はスキップし、muse が取り下げるのを待つ：右側パネルが開いているとチャットとパネルに1つずつあり、まとめカードが単一カードに縮むときもノードが差し替わる。
// 承認 ID があれば ID で認識する。なければ、同じまとめカード内の他の項目とキーが同じことがあるため、別の位置（チャット／パネル）にある同じキーのカードだけを防ぐ
function handledElsewhere({ approvalId, surface }, key, now) {
  if (approvalId) return now - (handledIds.get(approvalId) || 0) < RETRY_AFTER_MS;
  const last = handledKeys.get(key);
  return !!last && last.surface !== surface && now - last.at < RETRY_AFTER_MS;
}

// 旧版で信頼した動作はタイトルだけを記録していた。同タイトルのカードを見たら権限種別をルールに補い、以後はタイトルの書き方が異なるまとめカードでも認識できる
// タイトルのないカードはルールに決して触れない：タイトルなしルールは権限種別ルールであり、独自の方針を保持する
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
  if (seenIds.size <= SEEN_LIMIT) return;
  for (const id of seenIds) {
    seenIds.delete(id);
    if (seenIds.size <= SEEN_LIMIT / 2) break;
  }
}

// 保留中のすべてから、このタブに現れたものを引いたもの。現れてから消えたものは処理済みか処理中であり、見えないものとは数えない。bridge データが取れなければ null を返す
function hiddenPending() {
  const all = document.documentElement.getAttribute(PENDING_ATTR);
  return all === null ? null : all.split(' ').filter(id => id && !seenIds.has(id));
}

// 右側パネルの要確認リストは一度に1枚だけ展開し、他はプレビュー行に折りたたまれる。プレビュー行ではタイトルと出所が見える
function panelPreviews() {
  const section = document.querySelector(`${CARD_SELECTOR}[data-hatch-approval-surface="panel"]`)?.closest('section');
  if (!section) return [];
  return [...section.querySelectorAll(PREVIEW_SELECTOR)].filter(b => !b.closest(CARD_SELECTOR) && isClickable(b));
}

// 信頼済みの承認がプレビュー行に収まっていたら展開し、次のラウンドで押す。展開すると元のカードが折りたたまれるため、このラウンドで押すカードがある間は動かさず、1ラウンドに展開するのは1枚だけ
function reviewPreviews(previews, now, waiting, canExpand, trustedKeys) {
  let trusted = 0;
  for (const preview of previews) {
    const purchase = purchaseState(preview, preview);
    const policy = preview.getAttribute(POLICY_ATTR) || '';
    const card = notePurchase({ ...AAM.parseCard(labelOf(preview), '', policy, preview.getAttribute(SITE_ATTR) || ''), purchase, approvalId: preview.getAttribute(ID_ATTR) || '', approvalPolicy: policy, approvalHost: preview.getAttribute(HOST_ATTR) || '' });
    const key = AAM.cardKey(card);
    if (!AAG.canAutoApprove(settings, card, onceAllowed(key))) {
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
  // このスキャンの syncWaiting がキーを落とす前に読む。それはクリックが解決する前に起きる
  const waited = waitingState.get(key);
  if (onceOnly) usedOnce.add(key);
  handledAt.set(node, Date.now());
  handledKeys.set(key, { at: Date.now(), surface: buttons.surface });
  if (buttons.approvalId) handledIds.set(buttons.approvalId, Date.now());
  settleUntil.set(buttons.body, Date.now() + SETTLE_MS);
  approving.set(key, (approving.get(key) || 0) + 1);
  // このカードのすべての読み取りがログ項目に入る：スキャン時のもの、クリック前の再読み取り、待機中に読まれたもの
  const reads = [card];
  const kind = await clickAllow(node, buttons, settings.preferAlways && !onceOnly, target => stillAllowed(node, buttons, key, onceOnly, target, reads));
  const allReads = [...reads, ...(waited ? [waited] : [])];
  const evidence = allReads.reduce(mergeCards);
  if (approving.get(key) > 1) approving.set(key, approving.get(key) - 1);
  else approving.delete(key);
  const held = heldRows.delete(key);
  if (!kind) return releaseRefused(node, buttons, key, onceOnly, evidence, held, allReads);
  waitingState.delete(key);
  console.info('[MAA] approved', card.host || card.action, card.chat);
  updateLocal({ log: [], approvals: 0, allowOnce: [] }, data => {
    const shared = shareEvidence(data.log, { key, ...evidence });
    // カードの待機行と、その承認 id のすべての行：別のキーで読まれた行（方針なしのプレビューなど）は
    // このカードの入力ではないため、allowed 行は何も提示しない
    const replaced = shared.log.filter(e => (e.key === key && e.result === 'pending') || sameApproval(e, card));
    // 別の承認 id のために書かれたキーの待機行も、このカードの入力ではない
    const carried = carriedInput(replaced, allReads);
    if (replaced.some(e => e.key !== key || (e.approvalId || '') !== (card.approvalId || '')) && carried.waitingInput) carried.inputChanged = true;
    const conflictsWith = [...new Set(replaced.flatMap(e => e.conflictsWith || []))];
    const entry = { ts: Date.now(), key, host: card.host, chat: card.chat, title: card.title, action: card.action, ...logEvidence(shared.evidence), site: card.site, result: 'allowed', kind, ...carried, ...(conflictsWith.length && { conflictsWith }) };
    const log = shared.log.filter(e => !replaced.includes(e));
    const patch = { log: AAM.markConflicts([entry, ...log]).slice(0, AAM.LOG_LIMIT), approvals: data.approvals + 1 };
    if (onceOnly) patch.allowOnce = data.allowOnce.filter(k => k !== key);
    return patch;
  });
}

// 新しい bridge データでカードを再読み取りする。キーが異なれば、そのノードは今や別の承認を持っている。
// 送信先がある場合、ボタンは同じ新しいマークが書いた属性から選び直され、送信先は依然としてその選択でなければならない
function stillAllowed(node, buttons, key, onceOnly, target, reads) {
  if (!node.isConnected) return false;
  const card = cardOf(node, buttons);
  reads.push(card);
  if (AAM.cardKey(card) !== key || !AAG.canAutoApprove(settings, card, onceOnly)) return false;
  if (!target) return true;
  // テキストルールへ送られたカードは、この新しいマークが書いた属性によって、同じ承認について再びそこへ送られなければならない
  if (buttons.textRules) return freshlyMarked(node) && (node.getAttribute(ID_ATTR) || '') === buttons.approvalId && takesTextRules(node);
  // データがない場合、チェックは main のまま。ただしスキャン以降にデータが現れた場合は、そのカードを次のスキャンへ送り返す
  if (!buttons.data) return !cardState(node);
  if (!freshlyMarked(node) || (node.getAttribute(ID_ATTR) || '') !== (buttons.approvalId || '')) return false;
  return AAM.samePick(buttons, findAllowButtons(node), target);
}

function freshlyMarked(node) {
  const token = node.getAttribute(MARK_REQUEST_ATTR);
  return !!token && node.getAttribute(MARKED_ATTR) === token;
}

// 新しいデータでクリックが拒否された：処理済みであることを忘れ、次のスキャンでカードを待機中として載せる。拒否した
// 読み取りが見たもの（購入など）はカードの行に載る。このスキャンで既に処理済みと印を付けたかもしれない。held: スキャンが
// クリックのためにカードの待機行を 'pending' のままにした場合、それらは今 'handled' になる。クリックがなかった場合と同じである
function releaseRefused(node, buttons, key, onceOnly, evidence, held, reads) {
  updateLocal({ log: [] }, data => {
    const log = held ? markInputChanged(data.log, key, reads).map(e => (e.key === key && e.result === 'pending' ? { ...e, result: 'handled' } : e)) : data.log;
    return { log: AAM.markConflicts(shareEvidence(log, { key, ...evidence }).log) };
  });
  handledAt.delete(node);
  handledKeys.delete(key);
  if (buttons.approvalId) handledIds.delete(buttons.approvalId);
  settleUntil.delete(buttons.body);
  if (onceOnly) usedOnce.delete(key);
  console.info('[MAA] click refused on fresh data', key);
  scheduleScan();
}

// 右側パネルとまとめカードは「常に許可」を「その他の許可オプション」メニューに収めているため、必要ならメニューを開いて押す。メニューになければ「1回だけ許可」を押す
// allowed() はクリック直前と、メニュー待ちの後に再度問われる。その間に muse がカードを差し替えた可能性があるため。
// 何もクリックされなかった場合は null を返す
async function clickAllow(node, buttons, preferAlways, allowed) {
  const { always, once, menu, data } = buttons;
  if (!allowed()) return null;
  // メニュー項目は承認データからは読まれないため、データから読んだカードは決してメニューを開かない
  const item = preferAlways && !always && once && menu && !data && isClickable(menu) ? await openAlwaysItem(menu) : null;
  const target = item || AAM.clickTarget(buttons, preferAlways);
  const inPlace = item
    ? node.contains(menu) && !!document.getElementById(menu.getAttribute('aria-controls'))?.contains(item)
    : !!target && target.isConnected && node.contains(target);
  if (!inPlace || !allowed(target)) {
    if (item) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return null;
  }
  target.click();
  return (item || target === always) ? 'always' : 'once';
}

// Radix のメニューは pointerdown でしか開かず、選択肢はカードの外に描画されるため、aria-controls から探す。「常に許可」が見つからなければメニューを閉じる
async function openAlwaysItem(menu) {
  if (menu.getAttribute('aria-expanded') !== 'true') {
    menu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
  }
  for (let waited = 0; waited < MENU_WAIT_MS; waited += 100) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const list = document.getElementById(menu.getAttribute('aria-controls'));
    if (!list) continue;
    const item = [...list.querySelectorAll('[role="menuitem"]')].find(i => ALWAYS_RE.test(labelOf(i)));
    if (item) return item;
    break;
  }
  if (menu.getAttribute('aria-expanded') === 'true') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return null;
}

// 前ラウンドと比較する：新しく現れたものは「あなたの判断待ち」に記録し、消えたものはユーザーが muse 側で自分で処理したものとして、最後に背景へ報告してツールバーの数字を算出する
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
  if (!waitingState.size) blockedBanner = { text: '', at: 0 };
  // 拡張がクリックしつつある、またはクリックする予定のカード（今信頼された、または信頼済みプレビューを展開するもの）は、その
  // 'pending' 行をクリックが置き換えるために保持する。ページ上の何もそれを処理しなくなったら、その行は main と同様に 'handled' になる
  const busy = k => approving.has(k) || trustedKeys.has(k);
  if (!tracking) heldRows.clear();
  // 再度オン：オフになった時点でこのタブが待機中または保留中にしたカードで、もう見えないものは、消えたカードと
  // 同様に 'handled' になる。ただし拡張がまさにクリックしようとしている場合を除く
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

// まだ待機中のカードは、このスキャンではデータ付きで読めることがある（bridge.js がまだ読み込まれていなかった、または
// 複数の承認が同時にある場合）。その待機項目はマージされた証拠を持ち、両読み取りが1つの承認 id を持つ場合を除いて mixed になる。その
// ログ行は自らの承認 id の読み取りだけから埋められる（recordWaitingChanges）。変更された項目を返す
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
    // ログはすべての muse タブで共有されるため、行はそれを書いた承認の読み取りだけから埋められる
    let log = data.log.map(e => (gone.includes(e.key) && e.result === 'pending' ? { ...e, result: 'handled' } : e));
    for (const w of refreshed) log = markInputChanged(shareEvidence(log, w).log, w.key, [w]);
    const fresh = [];
    for (const w of added) {
      const shared = shareEvidence(log, w);
      log = shared.log;
      // 別のタブが既にこのキーを載せている。待機リストはキーの最も早いカードを表示するため、その行がそのまま
      // 行となり、このタブがカードを異なるように読む、または別の承認を読む場合は印が付けられる（閉じたタブが残した行）
      if (log.some(e => e.key === w.key && e.result === 'pending')) {
        log = reuseWaitingRow(markInputChanged(log, w.key, [w]), w);
        continue;
      }
      fresh.push({ ts: Date.now(), key: w.key, host: w.host, chat: w.chat, title: w.title, action: w.action, ...logEvidence(shared.evidence), site: w.site, result: 'pending', waitingInput: ruleInput(w), ...(w.inputChanged && { inputChanged: true }) });
    }
    return { log: AAM.markConflicts([...fresh, ...log]).slice(0, AAM.LOG_LIMIT), dismissed: data.dismissed.filter(k => waitingState.has(k)) };
  });
}

// 別の承認 id について読まれたキーの待機行は、黙って再利用されることは決してない：changed と印を付け、読み取りが
// 見た購入を取り込み、その読み取りの承認 id を名乗り、その承認自身の行にも印が付くようにする（AAM.markConflicts）
function reuseWaitingRow(log, w) {
  const id = w.approvalId || '';
  return log.map(e => {
    if (e.key !== w.key || e.result !== 'pending' || (e.approvalId || '') === id) return e;
    const conflictsWith = id ? [...new Set([...(e.conflictsWith || []), id])] : e.conflictsWith;
    return { ...e, inputChanged: true, ...(w.purchase === true && { purchase: true }), ...(conflictsWith && { conflictsWith }) };
  });
}

// bridge.js がきれいに読めなかった承認データを持つチャット画面のカード。パネルのカードは設計上テキストルールを使う
function unreadableChatNodes() {
  const nodes = [];
  for (const card of document.querySelectorAll(CHAT_CARD_SELECTOR)) {
    const items = [...card.querySelectorAll(SUB_APPROVAL_SELECTOR)].filter(item => item.querySelector(PRIMARY_SELECTOR));
    const scopes = items.length ? items : [card];
    for (const scope of scopes) {
      // 展開ボタンだけでは保留中の判断とはならない
      if (![...scope.querySelectorAll(PRIMARY_SELECTOR)].some(isClickable) && !hasDeny(scope)) continue;
      if (scope.getAttribute(DATA_PATH_ATTR) === 'missing' || !scope.hasAttribute(ID_ATTR)) nodes.push(scope);
    }
  }
  return nodes;
}

// チャットカードは、スキャンをまたいで UNREADABLE_DEBOUNCE_MS の間読めないままの場合にだけ数え、きれいに読めるか消えればクリアする
function syncUnreadable(now, tracking) {
  const current = new Set(tracking ? unreadableChatNodes() : []);
  for (const node of unreadableSince.keys()) if (!current.has(node)) unreadableSince.delete(node);
  for (const node of current) if (!unreadableSince.has(node)) unreadableSince.set(node, now);
  let count = 0;
  for (const since of unreadableSince.values()) if (now - since >= UNREADABLE_DEBOUNCE_MS) count++;
  if (count > 0) {
    if (count === lastUnreadable.count && now - lastUnreadable.at < UNREADABLE_REFRESH_MS) return;
    lastUnreadable = { count, at: now };
    const raw = (document.documentElement.getAttribute('lang') || document.documentElement.lang || '').trim();
    // その値は報告リンクに入るため、言語コードだけに保つ
    const lang = LANG_CODE_RE.test(raw) ? raw : '';
    chrome.storage.local.set({ unreadable: { count, lastSeen: now, lang } }).catch(() => {});
  } else if (lastUnreadable.count > 0) {
    lastUnreadable = { count: 0, at: now };
    chrome.storage.local.set({ unreadable: { count: 0, lastSeen: 0, lang: '' } }).catch(() => {});
  }
}

function bannerText() {
  const el = document.querySelector(BACKGROUND_SURFACE_SELECTOR);
  return el ? labelOf(el) : '';
}

// 他のチャットから来た承認を呼び出す。呼び出しても信頼できない場合は、同じ組を10分以内に再クリックしない
function openBackgroundApproval(now, signature, hidden) {
  if (!signature || (signature === blockedBanner.text && now - blockedBanner.at < REVIEW_BLOCK_MS)) return;
  const target = backgroundEntry(hidden);
  if (!target) return;
  // アバターをクリックしてパネルを開いた直後に承認タブへ切り替える場合は待つ必要はない
  const followUp = target.matches('button[aria-pressed]') && signature === lastClickedBanner;
  if (now - lastReviewAt < REVIEW_RETRY_MS && !followUp) return;
  lastReviewAt = now;
  lastClickedBanner = signature;
  target.click();
}

// 「N 件の作業が確認待ちです」とあれば「確認」をクリックする。このチャット自身にも待機中のカードがあるとき muse はこの提示を表示しないため、
// その場合は右側パネルが開いていれば承認タブへ切り替え、閉じていればアバターをクリックして開く（前回のタブで止まるため、次のラウンドで切り替える）
function backgroundEntry(hidden) {
  const review = document.querySelector(`${BACKGROUND_SURFACE_SELECTOR} button`);
  if (review && isClickable(review)) return review;
  if (!hidden?.length) return null;
  const tab = [...document.querySelectorAll('button[aria-pressed]')].find(b => APPROVALS_TAB_RE.test(b.getAttribute('aria-label') || ''));
  if (tab) return tab.getAttribute('aria-pressed') === 'true' ? null : tab;
  const avatar = document.querySelector(AVATAR_SELECTOR);
  return avatar && isClickable(avatar) ? avatar : null;
}

// content script 内の複数箇所が同時に local storage を変更するため、書き込みをキューに入れて互いに上書きしないようにする
function updateLocal(defaults, fn) {
  writeQueue = writeQueue
    .then(() => (contextAlive() ? chrome.storage.local.get(defaults) : null))
    .then(data => {
      const patch = data && fn(data);
      return patch && Object.keys(patch).length ? chrome.storage.local.set(patch) : null;
    })
    .catch(() => {});
}

// 使用済みキーは、ストレージがそれを落とすと usedOnce を離れるため、同じカードに対する後の「今回だけ」が再び機能する
function forgetUsedOnce() {
  for (const key of usedOnce) if (!allowOnce.includes(key)) usedOnce.delete(key);
}

let pending = null;
function scheduleScan() {
  if (pending) return;
  pending = setTimeout(() => { pending = null; scan(); }, 300);
}

const observer = new MutationObserver(scheduleScan);
observer.observe(document.documentElement, { childList: true, subtree: true });
const timer = setInterval(scan, 2000);

chrome.storage.sync.get(AAM.SETTINGS_DEFAULTS, stored => {
  settings = stored;
  scheduleScan();
});
chrome.storage.local.get({ allowOnce: [] }, stored => {
  allowOnce = stored.allowOnce;
  forgetUsedOnce();
  scheduleScan();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') {
    for (const key of Object.keys(AAM.SETTINGS_DEFAULTS)) if (changes[key]) settings[key] = changes[key].newValue ?? AAM.SETTINGS_DEFAULTS[key];
  }
  if (area === 'local' && changes.allowOnce) {
    allowOnce = changes.allowOnce.newValue || [];
    forgetUsedOnce();
  }
  if (area === 'sync' || (area === 'local' && changes.allowOnce)) {
    blockedBanner = { text: '', at: 0 };
    lastReviewAt = 0;
    scheduleScan();
  }
});
