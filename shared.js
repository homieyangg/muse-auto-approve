'use strict';

// popup、設定ページ、背景、content script で共有される設定構造と判断ルール
const AAM = (() => {
  const SETTINGS_DEFAULTS = { enabled: true, mode: 'trusted', preferAlways: true, openBackground: true, includeActions: false, lang: 'auto', sites: [], chats: [], actions: [] };
  const LOCAL_DEFAULTS = { log: [], allowOnce: [], dismissed: [], approvals: 0, installedAt: 0, ratingDismissed: false, museChats: [], unreadable: { count: 0, lastSeen: 0, lang: '' }, lastVersion: '', newsVersion: '' };
  const LOG_LIMIT = 200;
  // 購入カードで見られた各権限種別はそれぞれ独立したローカルキーなので、複数のタブからの書き込みが互いに上書きすることは
  // 決してない
  const PURCHASE_KEY_PREFIX = 'purchasePolicy:';
  const STORE_URL = 'https://chromewebstore.google.com/detail/hbcimibdadjhancbpjibbhnhlcflmoii';
  const REPO_URL = 'https://github.com/homieyangg/muse-auto-approve';

  const INVISIBLE_RE = /[‎‏⁦-⁩]/g;
  const HOST_RE = /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}/i;
  // 出所：サイドチャットは「このタスクは…から」と書き、スケジュール済みタスクは「これは予定された…のタスクです」と書く。スケジュール名もチャットとして扱い、信頼リストでカバーできるようにする
  // 日本語は「このタスクは…から」「予定されたタスク「…」」のような言い回しになる
  const CHAT_RES = [
    /此任務來自([^。]*)。/, /此任务来自([^。]*)。/, /這是針對排定的([^。]*)任務。/, /这是预定任务([^。]*)。/,
    /this task (?:is |comes |came )?from ([^.]*)\./i, /this is for the scheduled task ([^.]*)\./i,
    /このタスクは([^。]*)から/, /このタスクは([^。]*)のため/, /これは([^。]*)という予定/,
    /(?:予定|スケジュール)されたタスク[「『“"]([^」』”"]+)[」』”"]/,
  ];
  const QUOTED_RE = /[「『“"]([^」』”"]+)[」』”"]/;
  // 英語の動詞には単語境界が要る。さもないとブラウザカード内の「Browser」というコネクタ名が「browse」と読めてしまう
  // 日本語のサイト審批は「example.com にアクセスしますか？」のように動詞が漢字かな混じりになる
  const ACCESS_RE = /(存取|訪問|访问|開啟|打開|打开|前往|瀏覽|浏览|アクセス|閲覧|接続|開く|開きます|\b(?:access|visit|open|browse)\b)/i;
  // muse はブラウザアップロード承認を送信先サイトにスコープする（「このサイトへのアップロードを常に許可」）
  const UPLOAD_POLICY = 'connector.browser.page.upload';
  const PURCHASE_RE = /(結帳|下訂單|購買|结账|结帐|下单|购买|想买|購入|注文|決済|支払|チェックアウト|買う|check ?out|place (?:an )?order|purchase|\bbuy\b)/i;

  // 承認カードのボタン文字。日本語は「許可する」「許可しない」「常に許可」。
  // 「常に許可」は主語が前に付く（例: このサイトへのアップロードを常に許可）ので末尾で照合する。
  // 末尾を固定することで「常に許可しない」「常に許可済み」とは一致しない。
  // 「すべてを常に許可」はコネクター全体を許可する広い操作なので、英語・中国語と同じく対象外にする
  const ALWAYS_RE = /^(?:一律允許|永久允許|總是允許|始終允許|永遠允許|一律允许|永久允许|总是允许|始终允许|always allow|allow always)|^(?!.*すべて).*常に許可(?:する)?$/i;
  const ONCE_RE = /^(?:(?:允許|允许|allow)(?: ?(?:一次|本次|此次|once|this time))?|許可(?:する)?|(?:1|一)回だけ許可(?:する)?|今回(?:だけ|のみ)?許可(?:する)?|一度だけ許可(?:する)?)$/i;
  // コネクタ動作カードの拒否ボタンは「不要＋動作」の形（例：メール送信カードの「不要傳送」）で、簡体字は「不发送」。日本語は「許可しない」「承認しない」「却下」「拒否」
  // キャンセル / やめる は通常のダイアログにもあるため、拒否ボタンとして扱わない
  const DENY_RE = /^(?:拒絕|拒绝|不允許|不允许|不要|不发|封鎖|阻擋|deny|reject|block|decline|don['’]t |do not |(?:この(?:サイト|タスク)を)?(?:許可|承認)しない|却下(?:する)?|拒否(?:する)?)/i;
  // カード本文にサイト・権限・許可の話が出ているか。DOM 標記が無いときの誤クリック防止に使う
  const CONTEXT_RE = /(網域|域名|網路|网络|網站|网站|連線|连接|存取|访问|外聯|外联|請求|请求|審批|审批|核准|批准|權限|权限|瀏覽器|浏览器|許可|承認|アクセス|サイト|ウェブ|ブラウザ|接続|権限|リクエスト|ドメイン|ネットワーク|読み取り|書き込み|approv|domain|network|website|egress|request|access|permission|browser|https?:\/\/)/i;
  // 右側面板の分頁按鈕は「承認」「承認待ち」。「許可」は他のボタンにもあるため使わない
  const APPROVALS_TAB_RE = /^(?:核可工具|批准|approvals|承認(?:待ち)?)$/i;

  // bridge.js が muse の decisionOptions から読むボタンの選択肢。「常に許可」はホワイトリスト方式：muse が後から追加するものや、
  // 1つのサイトより広いものは、常に許可として選ばれることは決してない
  const ALWAYS_SCOPES = ['destination', 'destination_domain'];
  const BROAD_LABEL_KINDS = ['allow_all_web_access_for_this_task'];
  const BROAD_SCOPES = ['connector_all_actions'];

  // 選択肢について 'always'、'once'、'deny'、または誰も自動で選んではいけない場合は '' を返す
  function optionRole({ kind, labelKind, scope } = {}) {
    if (kind === 'deny' || kind === 'deny_always') return 'deny';
    if (BROAD_LABEL_KINDS.includes(labelKind) || BROAD_SCOPES.includes(scope)) return '';
    if (kind === 'allow_always') {
      if (labelKind === 'allow_always' && !scope) return 'always';
      if (labelKind === 'allow_always_scoped' && ALWAYS_SCOPES.includes(scope)) return 'always';
      return '';
    }
    if (kind === 'allow_once' && (!scope || ALWAYS_SCOPES.includes(scope))) return 'once';
    return '';
  }

  // candidates: DOM 順のクリック可能なボタンで、{ el, text, primary, menu, kind, labelKind, scope } の形。
  // state は bridge.js によるチャットカードの読み取り：'clean' はホワイトリストで選ぶ。'anomalous'（選択肢は読めたが、ボタンが
  // 別の承認に属する、キーが対応しない、ソース間で不一致、fiber を確認できない）は、確認済みの once ボタン
  // だけを選ぶ。'' はデータなしで main のテキストルール。クリックできるものがなければ null を返す
  function pickAllowButtons(candidates, state = '') {
    let always = null, once = null;
    for (const c of candidates) {
      if (state) {
        if (c.menu || !c.kind) continue;
        const role = optionRole(c);
        if (!always && role === 'always' && state === 'clean') always = c.el;
        else if (!once && role === 'once') once = c.el;
      } else if (!always && ALWAYS_RE.test(c.text)) always = c.el;
      else if (!once && (ONCE_RE.test(c.text) || c.primary)) once = c.el;
    }
    return always || once ? { always, once, data: !!state, state } : null;
  }

  // muse のタスク全体のウェブアクセスカード（「常に確認」ネットワーク既定）のチャット側コピーは、パネル側コピーが受ける
  // テキストルールを受ける。1.4.0 が両方でそうしていたのと同じ。bridge.js がそれを1つの tool.web_fetch 承認として 'clean' に読み、メニューがなく、すべての
  // ボタンがマークされている場合に限る：タスクの全ウェブアクセスに対する allow_once がちょうど1つ、スコープなし、残りは deny。buttons は
  // カードのボタンを { kind, labelKind, scope } としたもので、マークされていないものは kind ''
  function takesTextRules({ state, policy, menu, buttons }) {
    if (state !== 'clean' || policy !== 'tool.web_fetch' || menu || !buttons.length) return false;
    const grants = buttons.filter(b => b.kind === 'allow_once' && b.labelKind === 'allow_all_web_access_for_this_task' && !b.scope);
    return grants.length === 1 && buttons.every(b => grants.includes(b) || optionRole(b) === 'deny');
  }

  // 設定に対してクリックするボタン。データが一度読まれた後は、「once」が常に許可ボタンへフォールバックすることは決してない
  function clickTarget(buttons, preferAlways) {
    if (!buttons) return null;
    if (preferAlways) return buttons.always || buttons.once;
    return buttons.once || (buttons.data ? null : buttons.always);
  }

  // クリック直前、新しい属性でなされた選択は以前のものと一致しなければならない：同じカード状態で、対象が
  // 依然として同じ役割にあること
  function samePick(before, after, target) {
    if (!after || after.state !== before.state) return false;
    const role = b => (target === b.always ? 'always' : target === b.once ? 'once' : '');
    return !!role(before) && role(before) === role(after);
  }

  function cleanText(text) {
    return (text || '').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim();
  }

  // ユーザーが貼り付けた URL 全体も入力したサイトも小文字のホスト名に変換する。読み取れなければ空文字列を返す
  function normalizeHost(input) {
    let s = cleanText(input).toLowerCase().replace(/^\*\./, '');
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
      try { s = new URL(s).hostname; } catch { return ''; }
    }
    s = s.split(/[/?#]/)[0].split(':')[0].replace(/\.$/, '');
    const m = s.match(HOST_RE);
    return m && m[0] === s ? s : '';
  }

  function bareHost(host) {
    return host.replace(/^www\./, '');
  }

  function hostMatches(rule, host) {
    const r = bareHost(rule.host), h = bareHost(host);
    return h === r || (rule.sub && h.endsWith('.' + r));
  }

  // サイトはタイトル（最初の疑問符より前）だけから探し、しかもタイトルが「某サイトへのアクセス」でなければならない。他のカード（投稿、メッセージ送信）はタイトルを動作名として使う。
  // まとめカードの子項目には疑問符付きタイトルがないため、呼び出し側が heading を渡す。policy は muse の権限種別（例：connector.gmail.users.messages.send）で、
  // 同じ動作でも単一カードとまとめカードでタイトルの書き方が異なるため、それで同一と認識する
  // site は bridge.js が読んだアップロード送信先。ブラウザアップロードカードだけがそれを保持する
  function parseCard(text, heading, policy, site) {
    const t = cleanText(text);
    const title = (heading ? cleanText(heading) : t.split(/[？?]/)[0]).slice(0, 120);
    const hostMatch = ACCESS_RE.test(title) ? title.match(HOST_RE) : null;
    let chat = '';
    for (const re of CHAT_RES) {
      const m = t.match(re);
      if (!m) continue;
      const quoted = m[1].match(QUOTED_RE);
      chat = cleanText(quoted ? quoted[1] : m[1]);
      break;
    }
    const host = hostMatch ? hostMatch[0].toLowerCase() : '';
    const uploadSite = !host && policy === UPLOAD_POLICY ? normalizeHost(site) : '';
    return { host, chat, title, action: host ? '' : title, policy: host ? '' : policy || '', site: uploadSite };
  }

  function cardKey(card) {
    const subject = card.host || card.policy || card.action || '';
    return `${card.site ? `${subject}@${card.site}` : subject}|${card.chat}`;
  }

  // ポップアップと設定で、カード、ログ項目、動作ルールについて表示される名前
  function cardLabel(item, t) {
    if (item.site) return t(item.sub ? 'uploadToWithSub' : 'uploadTo', item.site);
    return item.host || item.action || item.title || '';
  }

  // ポップアップと設定で動作ルールについて表示される名前。タイトルのないルール（活動行から保存されたもの）は
  // 権限種別だけで照合するため、それで名付けられる
  function actionLabel(rule, t) {
    if (rule.title || !rule.policy) return cardLabel(rule, t);
    if (rule.site) return t(rule.sub ? 'permissionTypeUploadWithSub' : 'permissionTypeUpload', rule.site, rule.policy);
    return t('permissionType', rule.policy);
  }

  // いずれか1つに一致すれば信頼する：信頼済みチャット。信頼済みサイトまたは動作（チャット不問、または出所がその限定チャットであること）。動作に権限種別があれば権限種別で、なければタイトルで比較する
  function isTrusted(settings, card) {
    if (card.chat && settings.chats.some(c => c.on && c.name === card.chat)) return true;
    const scoped = rule => rule.on && (!rule.chats.length || rule.chats.includes(card.chat));
    if (card.host) return settings.sites.some(s => scoped(s) && hostMatches(s, card.host));
    // サイトを持つ動作ルールは、そのサイト（sub がオンならそのサブドメインも）へのアップロードだけをカバーする。サイトのないルールはすべてのサイトをカバーする
    const sameSite = a => !a.site || hostMatches({ host: a.site, sub: !!a.sub }, card.site || '');
    // タイトルのないルール（活動行から保存）は権限種別だけで照合する
    const sameAction = a => sameSite(a) && ((!!a.title && a.title === card.action) || (!!a.policy && a.policy === card.policy));
    return !!card.action && (settings.actions || []).some(a => scoped(a) && sameAction(a));
  }

  // チェックアウト、注文、購入のカードはお金がかかるため、信頼設定にかかわらず自動では押さず、ユーザーが popup で押す「1回だけ許可」だけを受け付ける
  // card.purchase は muse の承認データ（bridge.js）から来て、どの言語でも成り立つ。文言はフォールバックにすぎない
  function isPurchase(card) {
    if (card.purchase) return true;
    return !card.host && PURCHASE_RE.test(card.title || card.action || '');
  }

  // 購入カードで見られたものとして policy を印付けるローカルストレージのキー
  function purchaseKey(policy) {
    return PURCHASE_KEY_PREFIX + encodeURIComponent(policy);
  }

  // chrome.storage.local のスナップショット（get(null)）に印付けられた権限種別。デコードできないキーはスキップされる
  function purchasePoliciesIn(stored) {
    const out = [];
    for (const [key, value] of Object.entries(stored || {})) {
      if (!key.startsWith(PURCHASE_KEY_PREFIX) || !value) continue;
      try {
        out.push(decodeURIComponent(key.slice(PURCHASE_KEY_PREFIX.length)));
      } catch {}
    }
    return out;
  }

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // サイトルールを追加する。同じサイトに既にルールがあればマージし、重複して追加しない
  function addSiteRule(sites, host, { sub = false, chat = '' } = {}) {
    const next = sites.map(s => ({ ...s, chats: [...s.chats] }));
    const found = next.find(s => bareHost(s.host) === bareHost(host));
    if (!found) return [...next, { id: newId(), host, sub, chats: chat ? [chat] : [], on: true }];
    found.on = true;
    found.sub = found.sub || sub;
    if (!chat) found.chats = [];
    else if (found.chats.length && !found.chats.includes(chat)) found.chats.push(chat);
    return next;
  }

  // タイトルがある場合、1.5.0 と同様に、同じサイトで同じタイトルまたは policy のルールにマージする。タイトルがない場合
  // （活動行からの権限種別ルール）、選ばれた、または既にカバーされているチャットにおいてその権限種別を超えて広がることは決してない：
  // それは、タイトルなしで同じ policy とサイトを持ちサブドメインなしの、別のルールにだけマージする（タイトル付き
  // ルールはタイトルでも照合する）。そしてオフだったルールは、選ばれたチャットだけで復活する
  function addActionRule(actions, title, { chat = '', policy = '', site = '' } = {}) {
    const next = actions.map(a => ({ ...a, chats: [...a.chats] }));
    const sameTarget = a => (title ? a.title === title || (policy && a.policy === policy) : !a.title && !a.sub && !!policy && a.policy === policy);
    const found = next.find(a => (a.site || '') === site && sameTarget(a));
    if (!found) return [...next, { id: newId(), title, ...(policy && { policy }), ...(site && { site }), chats: chat ? [chat] : [], on: true }];
    const wasOff = !found.on;
    found.on = true;
    if (policy) found.policy = policy;
    if (!title && wasOff) found.chats = chat ? [chat] : [];
    else if (!chat) found.chats = [];
    else if (found.chats.length && !found.chats.includes(chat)) found.chats.push(chat);
    return next;
  }

  // カードを信頼するこのスコープが保存する設定パッチ。待機リストと活動行での Trust で共有される。
  // item は待機中のカード：content.js が読んだ host、chat、action、policy、site。サイトや動作ルールを
  // 保存しないスコープでは null
  function ruleChange(settings, item, scope) {
    if (scope === 'site' || scope === 'siteChat') {
      return { sites: addSiteRule(settings.sites, item.host, { chat: scope === 'siteChat' ? item.chat : '' }) };
    }
    if (scope === 'action' || scope === 'actionChat') {
      return { actions: addActionRule(settings.actions, item.action, { chat: scope === 'actionChat' ? item.chat : '', policy: item.policy, site: item.site }) };
    }
    return null;
  }

  // 1つの承認 id のログ行が一致しなければならないもの。waitingInput は、両行が持つ場合は全体として比較される
  const CONFLICT_FIELDS = ['key', 'host', 'action', 'policy', 'site'];
  const bought = e => e.purchase === true;

  function rowsDisagree(a, b) {
    if (CONFLICT_FIELDS.some(f => (a[f] || '') !== (b[f] || '')) || bought(a) !== bought(b)) return true;
    return !!a.waitingInput && !!b.waitingInput && JSON.stringify(a.waitingInput) !== JSON.stringify(b.waitingInput);
  }

  // 矛盾は承認 id ごとに、キーとタブをまたいで永久に保持される：1つの承認 id のログ行がカードについて
  // 不一致の場合、またはそのいずれかが changed と印付けられた（または conflictsWith にその id を名乗り、別の承認の読み取りが再利用した行である）場合、その
  // id のすべての行に inputChanged と印が付けられる。そのいずれかに購入があればすべてが購入になる。ログ行のすべての
  // 書き手によってログ全体に適用される。何も変わらなければ同じ配列を返す
  function markConflicts(log) {
    const byId = new Map();
    for (const e of log) if (e.approvalId) byId.set(e.approvalId, [...(byId.get(e.approvalId) || []), e]);
    const changed = new Set(log.flatMap(e => e.conflictsWith || []));
    const purchases = new Set();
    for (const [id, rows] of byId) {
      if (rows.some(e => e.inputChanged || rowsDisagree(e, rows[0]))) changed.add(id);
      if (rows.some(bought)) purchases.add(id);
    }
    let touched = false;
    const out = log.map(e => {
      const mark = !!e.approvalId && changed.has(e.approvalId) && !e.inputChanged;
      const buy = purchases.has(e.approvalId) && !bought(e);
      if (!mark && !buy) return e;
      touched = true;
      return { ...e, ...(mark && { inputChanged: true }), ...(buy && { purchase: true }) };
    });
    return touched ? out : log;
  }

  function addChatRule(chats, name) {
    if (chats.some(c => c.name === name)) return chats.map(c => (c.name === name ? { ...c, on: true } : c));
    return [...chats, { id: newId(), name, on: true }];
  }

  // 各タブが報告する「あなたの判断待ち」を1つにマージし、同じカードは最も早い時刻だけを残す
  function mergePending(byTab, dismissed = []) {
    const map = new Map();
    for (const items of Object.values(byTab || {})) {
      for (const item of items) {
        const prev = map.get(item.key);
        if (!prev || item.ts < prev.ts) map.set(item.key, item);
      }
    }
    return [...map.values()].filter(i => !dismissed.includes(i.key)).sort((a, b) => b.ts - a.ts);
  }

  function supportedLangs() {
    if (typeof I18N !== 'undefined' && Array.isArray(I18N.LANGUAGES)) return I18N.LANGUAGES.map(l => l.code);
    if (typeof require === 'function') return require('./i18n.js').LANGUAGES.map(l => l.code);
    return [];
  }

  // タイトルのないルールは policy だけで照合するため、完全な policy が要り（途中で切ってはならない）、アップロードのものはそのサイトが要る
  function permissionRule(a) {
    if (typeof a.policy !== 'string' || !/^\S{1,200}$/.test(a.policy)) return false;
    return a.policy !== UPLOAD_POLICY || (typeof a.site === 'string' && !!normalizeHost(a.site));
  }

  // インポートされた設定は認識できるフィールドだけを残し、型が違うものは既定値を使う
  function sanitizeSettings(raw) {
    const out = { ...SETTINGS_DEFAULTS };
    if (!raw || typeof raw !== 'object') return out;
    for (const key of ['enabled', 'preferAlways', 'openBackground', 'includeActions']) if (typeof raw[key] === 'boolean') out[key] = raw[key];
    if (['all', 'trusted'].includes(raw.mode)) out.mode = raw.mode;
    if (raw.lang === 'auto' || supportedLangs().includes(raw.lang)) out.lang = raw.lang;
    if (Array.isArray(raw.sites)) {
      out.sites = raw.sites
        .map(s => ({ id: String(s.id || newId()), host: normalizeHost(s.host), sub: !!s.sub, on: s.on !== false, chats: Array.isArray(s.chats) ? s.chats.filter(c => typeof c === 'string' && c) : [] }))
        .filter(s => s.host);
    }
    if (Array.isArray(raw.chats)) {
      out.chats = raw.chats.filter(c => c && typeof c.name === 'string' && c.name).map(c => ({ id: String(c.id || newId()), name: c.name, on: c.on !== false }));
    }
    if (Array.isArray(raw.actions)) {
      out.actions = raw.actions
        .filter(a => a && typeof a.title === 'string' && (a.title || permissionRule(a)))
        .map(a => ({
          id: String(a.id || newId()),
          title: a.title.slice(0, 120),
          ...(typeof a.policy === 'string' && a.policy && { policy: a.policy.slice(0, 200) }),
          ...(typeof a.site === 'string' && normalizeHost(a.site) && { site: normalizeHost(a.site), ...(a.sub === true && { sub: true }) }),
          on: a.on !== false,
          chats: Array.isArray(a.chats) ? a.chats.filter(c => typeof c === 'string' && c) : [],
        }));
    }
    return out;
  }

  function parseMajorMinor(version) {
    const m = String(version || '').match(/^(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2])] : null;
  }

  function newsKey(version) {
    const parts = parseMajorMinor(version);
    return parts ? `newsItems_${parts[0]}_${parts[1]}` : '';
  }

  // アップグレードで新機能のお知らせを表示すべきかを決める。
  // 新規インストールは lastVersion だけを記録する。1.4.x からのアップグレードにはまだ lastVersion がなく、existingUser で検出される。
  function shouldShowNews({ currentVersion, lastVersion, existingUser, hasNotes }) {
    const cur = parseMajorMinor(currentVersion);
    if (!cur || !hasNotes) return false;
    if (!lastVersion) return !!existingUser;
    const prev = parseMajorMinor(lastVersion);
    if (!prev) return false;
    return cur[0] !== prev[0] || cur[1] !== prev[1];
  }

  return { SETTINGS_DEFAULTS, LOCAL_DEFAULTS, LOG_LIMIT, STORE_URL, REPO_URL, ALWAYS_RE, ONCE_RE, DENY_RE, CONTEXT_RE, APPROVALS_TAB_RE, optionRole, pickAllowButtons, takesTextRules, clickTarget, samePick, cleanText, normalizeHost, bareHost, hostMatches, parseCard, cardKey, cardLabel, actionLabel, isTrusted, isPurchase, purchaseKey, purchasePoliciesIn, UPLOAD_POLICY, addSiteRule, addActionRule, ruleChange, markConflicts, addChatRule, newId, mergePending, sanitizeSettings, newsKey, shouldShowNews };
})();

if (typeof module !== 'undefined') module.exports = AAM;
