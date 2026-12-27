'use strict';

// popup、設定頁、背景和 content script 共用的設定結構與判斷規則
const AAM = (() => {
  const SETTINGS_DEFAULTS = { enabled: true, mode: 'trusted', preferAlways: true, openBackground: true, includeActions: false, lang: 'auto', sites: [], chats: [], actions: [] };
  const LOCAL_DEFAULTS = { log: [], allowOnce: [], dismissed: [], approvals: 0, installedAt: 0, ratingDismissed: false, museChats: [], unreadable: { count: 0, lastSeen: 0, lang: '' }, lastVersion: '', newsVersion: '' };
  const LOG_LIMIT = 200;
  const REPORT_GROUP_LIMIT = 8;
  // An entry whose approval never comes back stays in allowOnce, so only the newest are kept
  const ONCE_LIMIT = 50;
  // Each permission type seen on a purchase card is its own local key, so writes from several tabs never overwrite
  // each other
  const PURCHASE_KEY_PREFIX = 'purchasePolicy:';
  const STORE_URL = 'https://chromewebstore.google.com/detail/hbcimibdadjhancbpjibbhnhlcflmoii';
  const REPO_URL = 'https://github.com/homieyangg/muse-auto-approve';

  const INVISIBLE_RE = /[‎‏⁦-⁩]/g;
  const HOST_RE = /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}/i;
  // 來源：副聊天室寫「此任務來自…」，排程任務寫「這是針對排定的…任務」，排程名稱也當成聊天室，才能用信任清單涵蓋
  // 日本語は「このタスクは…から」「予定されたタスク「…」」のような言い回しになる
  const CHAT_RES = [
    [/此任務來自([^。]*)。/, 'side chat'], [/此任务来自([^。]*)。/, 'side chat'],
    [/這是針對排定的([^。]*)任務。/, 'scheduled task'], [/这是预定任务([^。]*)。/, 'scheduled task'],
    [/this task (?:is |comes |came )?from ([^.]*)\./i, 'side chat'], [/this is for the scheduled task ([^.]*)\./i, 'scheduled task'],
    [/このタスクは([^。]*)から/, 'side chat'], [/このタスクは([^。]*)のため/, 'chat thread'], [/これは([^。]*)という予定/, 'scheduled task'],
    [/(?:予定|スケジュール)されたタスク[「『“"]([^」』”"]+)[」』”"]/, 'scheduled task'],
  ];
  const QUOTED_RE = /[「『“"]([^」』”"]+)[」』”"]/;
  // English verbs need word boundaries, otherwise the "Browser" connector name in browser cards reads as "browse"
  // 日本語のサイト審批は「example.com にアクセスしますか？」のように動詞が漢字かな混じりになる
  const ACCESS_RE = /(存取|訪問|访问|開啟|打開|打开|前往|瀏覽|浏览|アクセス|閲覧|接続|開く|開きます|\b(?:access|visit|open|browse)\b)/i;
  // muse scopes browser upload approvals to the destination site ("Always allow uploads to this site")
  const UPLOAD_POLICY = 'connector.browser.page.upload';
  const PURCHASE_RE = /(結帳|下訂單|購買|结账|结帐|下单|购买|想买|購入|注文|決済|支払|チェックアウト|買う|check ?out|place (?:an )?order|purchase|\bbuy\b)/i;

  // 承認カードのボタン文字。日本語は「許可する」「許可しない」「常に許可」。
  // 「常に許可」は主語が前に付く（例: このサイトへのアップロードを常に許可）ので末尾で照合する。
  // 末尾を固定することで「常に許可しない」「常に許可済み」とは一致しない。
  // 「すべてを常に許可」はコネクター全体を許可する広い操作なので、英語・中国語と同じく対象外にする
  const ALWAYS_RE = /^(?:一律允許|永久允許|總是允許|始終允許|永遠允許|一律允许|永久允许|总是允许|始终允许|always allow|allow always)|^(?!.*すべて).*常に許可(?:する)?$/i;
  const ONCE_RE = /^(?:(?:允許|允许|allow)(?: ?(?:一次|本次|此次|once|this time))?|許可(?:する)?|(?:1|一)回だけ許可(?:する)?|今回(?:だけ|のみ)?許可(?:する)?|一度だけ許可(?:する)?)$/i;
  // 連接器動作卡的拒絕鈕是「不要＋動作」，例如寄信卡的「不要傳送」，簡體是「不发送」；日本語は「許可しない」「承認しない」「却下」「拒否」
  // キャンセル / やめる は通常のダイアログにもあるため、拒否ボタンとして扱わない
  const DENY_RE = /^(?:拒絕|拒绝|不允許|不允许|不要|不发|封鎖|阻擋|deny|reject|block|decline|don['’]t |do not |(?:この(?:サイト|タスク)を)?(?:許可|承認)しない|却下(?:する)?|拒否(?:する)?)/i;
  // カード本文にサイト・権限・許可の話が出ているか。DOM 標記が無いときの誤クリック防止に使う
  const CONTEXT_RE = /(網域|域名|網路|网络|網站|网站|連線|连接|存取|访问|外聯|外联|請求|请求|審批|审批|核准|批准|權限|权限|瀏覽器|浏览器|許可|承認|アクセス|サイト|ウェブ|ブラウザ|接続|権限|リクエスト|ドメイン|ネットワーク|読み取り|書き込み|approv|domain|network|website|egress|request|access|permission|browser|https?:\/\/)/i;
  // 右側面板の分頁按鈕は「承認」「承認待ち」。「許可」は他のボタンにもあるため使わない
  const APPROVALS_TAB_RE = /^(?:核可工具|批准|approvals|承認(?:待ち)?)$/i;

  // Button options read by bridge.js from muse's decisionOptions. Always-allow is a whitelist: anything muse adds later,
  // or anything wider than one site, is never picked as always
  const ALWAYS_SCOPES = ['destination', 'destination_domain'];
  const BROAD_LABEL_KINDS = ['allow_all_web_access_for_this_task'];
  const BROAD_SCOPES = ['connector_all_actions'];

  // Returns 'always', 'once', 'deny', or '' for an option nobody may auto-pick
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

  // The role of a marked button. One bridge.js could not tell from other options (maybe lists them) has a role only when
  // none of those is off limits
  function markRole(mark) {
    return (mark.maybe || []).every(o => optionRole(o)) ? optionRole(mark) : '';
  }

  // candidates: clickable buttons in DOM order as { el, text, primary, menu, kind, labelKind, scope, maybe }.
  // state is bridge.js's read of a chat card: 'clean' picks by the whitelist; 'anomalous' (options read, but a button belongs
  // to another approval, a key does not map, the sources disagree or a fiber can't be confirmed) picks only a confirmed once
  // button; '' means no data and main's text rules. Returns null when nothing can be clicked
  function pickAllowButtons(candidates, state = '') {
    let always = null, once = null;
    for (const c of candidates) {
      if (state) {
        if (c.menu || !c.kind) continue;
        const role = markRole(c);
        if (!always && role === 'always' && state === 'clean') always = c.el;
        else if (!once && role === 'once') once = c.el;
      } else if (!always && ALWAYS_RE.test(c.text)) always = c.el;
      else if (!once && (ONCE_RE.test(c.text) || c.primary)) once = c.el;
    }
    return always || once ? { always, once, data: !!state, state } : null;
  }

  // The chat copy of muse's task-wide web-access card ("always ask" network default), single or a compact row of a combined
  // card, takes the text rules its panel copy takes, as 1.4.0 did on both. Only when bridge.js read it 'clean' as one tool.web_fetch approval, it has no menu, and every
  // button is marked: exactly one allow_once of all web access for the task, no scope, and the rest deny. buttons are the
  // card's buttons as { kind, labelKind, scope }, kind '' when unmarked
  function takesTextRules({ state, policy, menu, buttons }) {
    if (state !== 'clean' || policy !== 'tool.web_fetch' || menu || !buttons.length) return false;
    const grants = buttons.filter(b => b.kind === 'allow_once' && b.labelKind === 'allow_all_web_access_for_this_task' && !b.scope);
    return grants.length === 1 && buttons.every(b => grants.includes(b) || optionRole(b) === 'deny');
  }

  // The button to click for the setting. Once data has been read, "once" never falls back to an always button
  function clickTarget(buttons, preferAlways) {
    if (!buttons) return null;
    if (preferAlways) return buttons.always || buttons.once;
    return buttons.once || (buttons.data ? null : buttons.always);
  }

  // Right before a click, the pick made on fresh attributes must match the earlier one: same card state and the target
  // still in the same role
  function samePick(before, after, target) {
    if (!after || after.state !== before.state) return false;
    const role = b => (target === b.always ? 'always' : target === b.once ? 'once' : '');
    return !!role(before) && role(before) === role(after);
  }

  function cleanText(text) {
    return (text || '').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim();
  }

  // 使用者貼整串網址或輸入網站都轉成小寫主機名稱，看不懂就回傳空字串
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

  // 網站只從標題（第一個問號前）找，而且標題要是「存取某網站」；其他卡（發文、傳訊息）用標題當動作名稱。
  // 批次卡的子項目沒有問號標題，由呼叫端傳 heading；policy 是 muse 的權限種類（例如 connector.gmail.users.messages.send），
  // 同一個動作在單張卡和批次卡標題寫法不同，靠它認成同一個
  // site is the upload destination read by bridge.js; only browser upload cards keep it
  function parseCard(text, heading, policy, site) {
    const t = cleanText(text);
    const title = (heading ? cleanText(heading) : t.split(/[？?]/)[0]).slice(0, 120);
    const hostMatch = ACCESS_RE.test(title) ? title.match(HOST_RE) : null;
    let chat = '';
    for (const [re] of CHAT_RES) {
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

  function reportSource(text) {
    const cleaned = cleanText(text);
    return CHAT_RES.find(([re]) => re.test(cleaned))?.[1] || 'unknown';
  }

  function reportLanguage(value) {
    return typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/i.test(value) ? value : '';
  }

  // Validate both page-derived values and stored data before building a public issue URL.
  function reportDetails(row) {
    const pick = (value, choices) => choices.includes(value) ? value : 'unknown';
    return {
      layout: pick(row?.layout, ['single', 'batch item']),
      type: pick(row?.type, ['website', 'web access', 'upload', 'connector action', 'purchase']),
      source: pick(row?.source, ['chat thread', 'side chat', 'scheduled task']),
      reason: pick(row?.reason, ['no approval ID', 'no button keys', 'no decision options', 'inconsistent options', 'option read failed', 'missing data']),
      click: pick(row?.click, ['none observed', 'auto once', 'auto always', 'popup request', 'manual allow', 'manual deny']),
    };
  }

  function cardKey(card) {
    const subject = card.host || card.policy || card.action || '';
    return `${card.site ? `${subject}@${card.site}` : subject}|${card.chat}`;
  }

  // What "Just this once" stores in allowOnce: the approval id, or the card's key when it has no id
  const onceEntry = (id, key) => (id ? `id:${id}` : key);

  // Name shown in the popup and settings for a card, log entry, or action rule
  function cardLabel(item, t) {
    if (item.site) return t(item.sub ? 'uploadToWithSub' : 'uploadTo', item.site);
    return item.host || item.action || item.title || '';
  }

  // Name shown for an action rule in the popup and settings. A rule with no title (saved from an activity row) matches by
  // permission type only, so it is named by it
  function actionLabel(rule, t) {
    if (rule.title || !rule.policy) return cardLabel(rule, t);
    if (rule.site) return t(rule.sub ? 'permissionTypeUploadWithSub' : 'permissionTypeUpload', rule.site, rule.policy);
    return t('permissionType', rule.policy);
  }

  // 符合任一條就信任：信任的聊天室；信任的網站或動作（不限聊天室，或來源是它限定的聊天室）。動作有權限種類就比權限種類，否則比標題
  function isTrusted(settings, card) {
    if (card.chat && settings.chats.some(c => c.on && c.name === card.chat)) return true;
    const scoped = rule => rule.on && (!rule.chats.length || rule.chats.includes(card.chat));
    if (card.host) return settings.sites.some(s => scoped(s) && hostMatches(s, card.host));
    // An action rule with a site only covers uploads to that site (and its subdomains when sub is on); rules without one cover every site
    const sameSite = a => !a.site || hostMatches({ host: a.site, sub: !!a.sub }, card.site || '');
    // A rule with no title (saved from an activity row) matches by permission type only
    const sameAction = a => sameSite(a) && ((!!a.title && a.title === card.action) || (!!a.policy && a.policy === card.policy));
    return !!card.action && (settings.actions || []).some(a => scoped(a) && sameAction(a));
  }

  // 結帳、下單、購買的卡會花到錢，不管信任設定都不自動按，只接受使用者在 popup 按的「只允許這一次」
  // card.purchase comes from muse's approval data (bridge.js) and holds in any language; the wording is only a fallback
  function isPurchase(card) {
    if (card.purchase) return true;
    return !card.host && PURCHASE_RE.test(card.title || card.action || '');
  }

  // The local storage key that marks policy as seen on a purchase card
  function purchaseKey(policy) {
    return PURCHASE_KEY_PREFIX + encodeURIComponent(policy);
  }

  // The permission types marked in a chrome.storage.local snapshot (get(null)); keys that don't decode are skipped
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

  // 加網站規則；同一個網站已經有規則時合併，不重複新增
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

  // With a title, merges into a rule with the same site and the same title or policy, as on 1.5.0. Without one (a
  // permission-type rule from an activity row) it never grows past that permission type in the chats picked or already
  // covered: it merges only into another rule without a title for the same policy and site and no subdomains (a titled
  // rule also matches by title), and a rule that was off comes back with the picked chat only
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

  // The settings patch that trusting a card for this scope saves, shared by the Waiting list and Trust on activity rows.
  // item is a waiting card: host, chat, action, policy and site as content.js read them. null for scopes that save no
  // site or action rule
  function ruleChange(settings, item, scope) {
    if (scope === 'site' || scope === 'siteChat') {
      return { sites: addSiteRule(settings.sites, item.host, { chat: scope === 'siteChat' ? item.chat : '' }) };
    }
    if (scope === 'action' || scope === 'actionChat') {
      return { actions: addActionRule(settings.actions, item.action, { chat: scope === 'actionChat' ? item.chat : '', policy: item.policy, site: item.site }) };
    }
    return null;
  }

  // What log rows of one approval id must agree on. waitingInput is compared as a whole when both rows have one
  const CONFLICT_FIELDS = ['key', 'host', 'action', 'policy', 'site'];
  const bought = e => e.purchase === true;

  function rowsDisagree(a, b) {
    if (CONFLICT_FIELDS.some(f => (a[f] || '') !== (b[f] || '')) || bought(a) !== bought(b)) return true;
    return !!a.waitingInput && !!b.waitingInput && JSON.stringify(a.waitingInput) !== JSON.stringify(b.waitingInput);
  }

  // Conflicts are kept per approval id, for good, across keys and tabs: when log rows of one approval id disagree on the
  // card, or one of them is marked changed (or names that id in conflictsWith, a row another approval's read reused), every
  // row of that id is marked inputChanged; a purchase on one of them makes all of them purchases. Applied to the whole log
  // by every writer of log rows. Returns the same array when nothing changes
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

  // 各分頁回報的等你決定合併成一份，同一張卡只留最早的時間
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

  // A rule without a title matches by policy alone, so it needs a whole policy (never cut short), and an upload one its site
  function permissionRule(a) {
    if (typeof a.policy !== 'string' || !/^\S{1,200}$/.test(a.policy)) return false;
    return a.policy !== UPLOAD_POLICY || (typeof a.site === 'string' && !!normalizeHost(a.site));
  }

  // 匯入的設定只留認得的欄位，型別不對就用預設值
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

  // Decide whether an upgrade should show the what's-new notice.
  // Fresh installs only record lastVersion; 1.4.x upgrades have no lastVersion yet and are detected via existingUser.
  function shouldShowNews({ currentVersion, lastVersion, existingUser, hasNotes }) {
    const cur = parseMajorMinor(currentVersion);
    if (!cur || !hasNotes) return false;
    if (!lastVersion) return !!existingUser;
    const prev = parseMajorMinor(lastVersion);
    if (!prev) return false;
    return cur[0] !== prev[0] || cur[1] !== prev[1];
  }

  return { SETTINGS_DEFAULTS, LOCAL_DEFAULTS, LOG_LIMIT, REPORT_GROUP_LIMIT, ONCE_LIMIT, STORE_URL, REPO_URL, ALWAYS_RE, ONCE_RE, DENY_RE, CONTEXT_RE, APPROVALS_TAB_RE, optionRole, pickAllowButtons, takesTextRules, clickTarget, samePick, cleanText, normalizeHost, bareHost, hostMatches, parseCard, reportSource, reportLanguage, reportDetails, cardKey, onceEntry, cardLabel, actionLabel, isTrusted, isPurchase, purchaseKey, purchasePoliciesIn, UPLOAD_POLICY, addSiteRule, addActionRule, ruleChange, markConflicts, addChatRule, newId, mergePending, sanitizeSettings, newsKey, shouldShowNews };
})();

if (typeof module !== 'undefined') module.exports = AAM;
