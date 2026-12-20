'use strict';

// muse ページ自体の JS 環境（MAIN world）で動く。content script は隔離環境にいて React の内部データを読めないため、
// ここでは各承認カード、まとめカードの各項目、パネルのプレビュー行に対応する承認 ID と権限種別、および保留中の全 ID を DOM 属性に書き出し、読み取れるようにする
(() => {
  const CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]';
  const ITEM_SELECTOR = `${CARD_SELECTOR}, [aria-expanded]`;
  const MAX_UP = 12;
  const MAX_FIBERS = 50000;
  // 固定リストではなくキー名に対して照合するので、muse が後から追加するチェックアウト種別も捕捉できる
  const PURCHASE_RE = /checkout|purchase|payment/i;
  const MARK_EVENT = 'maa-mark';
  const MARK_REQUEST_ATTR = 'data-maa-mark-request';
  const MARKED_ATTR = 'data-maa-marked';
  // 承認データから読むのはチャット画面のカードだけ。承認パネルとその「その他の許可オプション」メニューは main 側のままにする
  // テキストルール
  const CHAT_CARD_SELECTOR = `${CARD_SELECTOR}[data-hatch-approval-surface="chat"]`;
  const BACKGROUND_SELECTOR = '[data-hatch-background-approval-surface="true"]';
  const MENU_SELECTOR = '[aria-haspopup="menu"]';
  // 各 <button> の数 fiber 上にある、チャットレイアウトのボタンコンポーネントで見られる決定キー：
  // `<approvalId>-cta-<index>-<kind>`。固定の深さではなく上方へ探索する
  const DECISION_KEY_RE = /^(.+)-cta-(\d+)-([a-z_]+)$/;
  const DECISION_KEY_HINT = /-cta-/;
  const KEY_UP = 24;
  const OPTION_ATTRS = { kind: 'data-maa-option-kind', labelKind: 'data-maa-label-kind', scope: 'data-maa-scope' };
  const DATA_PATH_ATTR = 'data-maa-data-path';
  const STATE_ATTR = 'data-maa-state';
  let timer = null;
  let queryClient = null;

  function fiberOf(el) {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    return key ? el[key] : null;
  }

  function isApproval(v) {
    return !!v && typeof v === 'object' && typeof v.approvalId === 'string';
  }

  // まとめカードの各項目とプレビュー行は単一の承認、カード全体は配列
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

  // DOM ノードが前回レンダリングの fiber を指していることがある。fiber が現行であるのは、それが現行ルートである場合、または
  // それ（またはその alternate）が親の現行バージョンの子の中にある場合で、React の findCurrentFiberUsingSlowPath が
  // 行うのと同じである。それが確立できない場合（ツリーの破損やステップ上限到達）は null を返す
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

  // 上方へ探索して props に承認データを持つ最初のコンポーネントを探す。読み取り専用で、current と確認できた fiber のみが対象。null は現行ツリーを確立できなかったことを意味する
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

  // あるノードに対する data-maa-* の値はすべてこの1回の走査から来る。null は不明を意味する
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

  // アップロード承認は送信先を payloadPreview に持つ。例：「Destination: https://tmpfiles.org」
  function destinationOf(approval) {
    const m = String(approval.payloadPreview ?? '').match(/^Destination:\s*(\S+)/m);
    if (!m) return '';
    try { return new URL(m[1]).hostname; } catch { return ''; }
  }

  function hasValue(v) {
    return v !== null && v !== undefined && v !== false && v !== '' && !(Array.isArray(v) && !v.length);
  }

  // muse の構造化された承認データから判断するので、カードのタイトルがどの言語でも動作する
  function isPurchaseApproval(approval) {
    if (!approval || typeof approval !== 'object') return false;
    if (Object.keys(approval).some(k => PURCHASE_RE.test(k) && hasValue(approval[k]))) return true;
    const p = approval.serverPresentation;
    if (!p || typeof p !== 'object') return false;
    return PURCHASE_RE.test(String(p.payloadType ?? '')) || p.paymentProvider != null || p.purchasePreapproval != null;
  }

  // undefined: その fiber は現行ではない。null: KEY_UP 個の fiber 以内に、承認コンポーネントの下に cta キーがない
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

  // 文字列でない値（オブジェクトのスコープなど）は不明であり、「スコープなし」ではない：空としてホワイトリストを通過してはならない
  const optionText = v => (v == null || v === '' ? '' : typeof v === 'string' ? v : '?');
  const markOf = option => ({ kind: optionText(option.kind), labelKind: optionText(option.label?.kind), scope: optionText(option.label?.scope) });

  // 解析した cta キーに対する、1件の承認データ内の decisionOptions[i] のマーク。kind が一致しなければ null
  function keyMark(approval, m) {
    const options = approval?.serverPresentation?.decisionOptions;
    const option = Array.isArray(options) ? options[Number(m[2])] : null;
    return option && typeof option.kind === 'string' && option.kind === m[3] ? markOf(option) : null;
  }

  const sameMarks = marks => marks.every(mark => JSON.stringify(mark) === JSON.stringify(marks[0]));

  // decisionOptions フィールドを持たないソースにはデータがなく、スキップされる。[] または異なる選択肢は拒否（veto）になる
  const hasData = approval => Array.isArray(approval?.serverPresentation?.decisionOptions);

  // 1件の承認のボタンを1回の走査で { state, missing, marks } に読み取る。ソースはカード自身の承認、各
  // ボタンの最も近い承認、および保留リストの同じ id の項目。データを持つものだけが数えられ、各ボタンは
  // それらすべてに対してチェックされるため、いずれかのソースからの拒否（[] または異なる選択肢）はカード全体に適用される。
  // '': データを持つソースがない、またはすべてのボタンが cta キーなしで読める（チャットレイアウトではない）：main のテキストルール。'clean': カード側
  // のデータが存在し（カード自身の、またはボタン自身の承認）、少なくとも1つのボタンにキーがあり、キー付きボタンはすべてこの
  // 承認のキーを持ち、すべてのソースで同じ選択肢に対応する。'anomalous': それ以外。この状態は後段の処理では
  // リセットされない。ソース間で一致したキー付きボタンはすべてマークされる。キーなしボタンは決してマークされない。content.js は
  // anomalous なカードでは確認済みの once だけをクリックする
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

  // チャット画面のカード、またはまとめカードの項目について、その項目自体と同じ走査で決定ボタンをマークする。他の
  // 画面には状態を付けず、複数の承認を持つまとめカードはボタンを各項目に委ねる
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
      // [] は承認データのないカード。null は現行でない走査。ただしノードに React fiber がまったくない場合を除く
      result = { state: '', missing: !!approvals || !fiberOf(el), marks: buttons.map(() => null) };
    }
    if (result.marks) buttons.forEach((b, i) => writeOption(b, result.marks[i]));
    setAttr(el, STATE_ATTR, result.state);
    setAttr(el, DATA_PATH_ATTR, result.missing ? 'missing' : '');
  }

  // 不明な場合はすべての属性を取り除く。ノードが承認データから検証済みの答えを得たかどうかを返す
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
      // 読み取りに失敗した場合、データが隠れている可能性があるため、チャットカードは main のテキストルールにフォールバックしてはならない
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

  // content.js はクリック直前に新しいマークを求める。リスナーはその dispatchEvent の中で動くため、答えは
  // dispatchEvent が返る時点でそこにある。トークンをエコーすることで、この実行がこのノードについて承認データを読んだことを証明する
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

  // muse は react-query を使っている。最上位の Provider から QueryClient を取得する。オブジェクトは差し替わらないので、一度見つければよい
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

  // 保留中のすべて（他のチャットやスケジュール分を含む）は承認クエリの data.pending にあり、画面に見えない承認があるかの判断に使う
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

  // content script は DOM 変動の 300ms 後にスキャンするので、ここでは 50ms 以内に先に属性を付けておく
  function schedule() {
    if (!timer) timer = setTimeout(update, 50);
  }

  // node テストから読み込まれる：DOM に触れずに述語をエクスポートする
  if (typeof window === 'undefined') {
    module.exports = { isPurchaseApproval, marksFor, optionMarks, markItem };
    return;
  }

  document.addEventListener(MARK_EVENT, markOnRequest, true);
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  setInterval(update, 2000);
  schedule();
})();
