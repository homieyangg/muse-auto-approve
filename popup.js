'use strict';

const { t } = I18N;
const $ = sel => document.querySelector(sel);
const URLS = {
  help: `${AAM.REPO_URL}#readme`,
  issue: `${AAM.REPO_URL}/issues`,
  rate: `${AAM.STORE_URL}/reviews`,
  source: AAM.REPO_URL,
  changelog: `${AAM.REPO_URL}/releases`,
};
const RATE_MIN_APPROVALS = 20;
const RATE_MIN_MS = 3 * 24 * 60 * 60 * 1000;
const UNREADABLE_RECENT_MS = 10 * 60 * 1000;
const SCOPE_TEXT = { site: 'scopeSite', siteChat: 'scopeSiteChat', action: 'scopeAction', actionChat: 'scopeActionChat', chat: 'scopeChat', once: 'scopeOnce' };
const RESULT_TEXT = { allowed: 'resultAllowed', pending: 'resultPending', skipped: 'resultSkipped', handled: 'resultHandled' };

let settings = { ...AAM.SETTINGS_DEFAULTS };
let local = { ...AAM.LOCAL_DEFAULTS };
let pendingByTab = {};
let newsExpanded = false;
const resolved = new Set();
// Scopes picked in the waiting list, by approval id (by key for a request without one): every storage change draws the list
// again
const pickedScopes = new Map();

async function loadState() {
  const [s, l, session] = await Promise.all([
    chrome.storage.sync.get(AAM.SETTINGS_DEFAULTS),
    chrome.storage.local.get(null),
    chrome.storage.session.get({ pendingByTab: {} }),
  ]);
  settings = s;
  local = { ...AAM.LOCAL_DEFAULTS, ...l };
  pendingByTab = session.pendingByTab;
}

function saveSettings(patch) {
  settings = { ...settings, ...patch };
  render();
  return chrome.storage.sync.set(patch);
}

const sep = () => (I18N.code === 'en' ? ', ' : '、');
const label = item => AAM.cardLabel(item, t) || t('fromUnknown');
const tracking = () => settings.enabled;

function pendingItems() {
  if (!tracking()) return [];
  return AAM.mergePending(pendingByTab, local.dismissed).filter(i => !resolved.has(i.key));
}

function todayAllowed() {
  const today = new Date().toDateString();
  return local.log.filter(e => e.result === 'allowed' && new Date(e.ts).toDateString() === today).length;
}

function showRate() {
  return !local.ratingDismissed && local.approvals >= RATE_MIN_APPROVALS && local.installedAt > 0 && Date.now() - local.installedAt >= RATE_MIN_MS;
}

function showUnreadable() {
  const u = local.unreadable;
  return !!u && u.count > 0 && u.lastSeen > 0 && Date.now() - u.lastSeen <= UNREADABLE_RECENT_MS;
}

function reportRows(groups, count) {
  if (!Array.isArray(groups) || !groups.length) return [];
  const rows = [
    '',
    'Chat cards at the last scan. Clicks observed in this tab do not confirm approval.',
    '',
    '| Count | Layout | Card type | Task source | Read error | Last click |',
    '| ---: | --- | --- | --- | --- | --- |',
  ];
  let remaining = count;
  for (const group of groups.slice(0, AAM.REPORT_GROUP_LIMIT)) {
    if (!Number.isSafeInteger(group?.count) || group.count < 1 || group.count > remaining) continue;
    const { layout, type, source, reason, click } = AAM.reportDetails(group);
    rows.push(`| ${group.count} | ${layout} | ${type} | ${source} | ${reason} | ${click} |`);
    remaining -= group.count;
  }
  if (remaining) rows.push('', `Other unreadable cards: ${remaining}`);
  return rows;
}

function unreadableIssueUrl(unreadable) {
  const version = chrome.runtime.getManifest().version;
  const browserLang = AAM.reportLanguage(chrome.i18n?.getUILanguage?.()) || 'unknown';
  const museLang = AAM.reportLanguage(unreadable?.lang) || 'unknown';
  const count = Number.isSafeInteger(unreadable?.count) && unreadable.count > 0 ? unreadable.count : 0;
  const params = new URLSearchParams({
    title: 'Chat approval card could not be read',
    body: [
      `Extension version: ${version}`,
      `Browser UI language: ${browserLang}`,
      `Muse UI language: ${museLang}`,
      `Unreadable chat cards: ${count}`,
      ...reportRows(unreadable?.groups, count),
    ].join('\n'),
  });
  return `${AAM.REPO_URL}/issues/new?${params.toString()}`;
}

function renderHome() {
  const pending = pendingItems();
  const today = todayAllowed();
  const unreadableVisible = showUnreadable();
  $('#enabled').checked = settings.enabled;
  $('#status').textContent = settings.enabled ? t('statusOn', today) : t('statusPaused');
  $('#home-body').classList.toggle('dim', !settings.enabled);
  $('#alert').hidden = !pending.length;
  $('#alert-n').textContent = pending.length;
  $('#alert-title').textContent = t('pendingAlert', pending.length);
  $('#alert-sites').textContent = pending.map(label).join(sep());
  $('#unreadable').hidden = !unreadableVisible;
  if (unreadableVisible) {
    const n = local.unreadable.count;
    $('#unreadable-text').textContent = n === 1 ? t('unreadableNoticeOne') : t('unreadableNotice', n);
    $('#unreadable-report').href = unreadableIssueUrl(local.unreadable);
  }
  const newsKey = local.newsVersion ? AAM.newsKey(local.newsVersion) : '';
  const newsRaw = newsKey ? t(newsKey) : '';
  const newsItems = newsRaw && newsRaw !== newsKey ? newsRaw.split('\n').filter(Boolean).slice(0, 3) : [];
  const newsVisible = newsItems.length > 0;
  $('#news').hidden = !newsVisible;
  if (newsVisible) {
    $('#news-title').textContent = t('newsTitle', local.newsVersion);
    $('#news-items').replaceChildren(...newsItems.map(line => Object.assign(document.createElement('li'), { textContent: line })));
    $('#news').classList.toggle('mini', pending.length > 0 && !newsExpanded);
  }
  $('#mode').value = settings.mode;
  $('#mode-desc').textContent = t(settings.mode === 'all' ? 'modeAllDesc' : 'modeTrustedDesc');
  $('#sites-n').textContent = settings.sites.length;
  $('#chats-n').textContent = settings.chats.length;
  $('#actions-n').textContent = settings.actions.length;
  $('#today-n').textContent = t('todayN', today);
  $('#prefer-always').checked = settings.preferAlways;
  $('#rate').hidden = !showRate();
}

// 說明這張卡為什麼沒有自動按：購買卡永遠要人工決定；「全部允許」預設不含發文這類動作
function pendingReason(item) {
  if (AAM.isPurchase(item)) return 'reasonPurchase';
  if (settings.mode === 'all' && !item.host && !item.site && !settings.includeActions) return 'reasonAction';
  return '';
}

// 結帳、購買的卡插件不會自動按，只給「只允許這一次」
function scopeOptions(item) {
  if (AAM.isPurchase(item)) return ['once'];
  const scopes = [];
  if (item.host) scopes.push('site');
  if (item.host && item.chat) scopes.push('siteChat');
  if (!item.host && item.action) scopes.push('action');
  if (!item.host && item.action && item.chat) scopes.push('actionChat');
  if (item.chat) scopes.push('chat');
  scopes.push('once');
  return scopes;
}

const pickEntry = item => AAM.onceEntry(item.onceId, item.key);

// The scope picked for this request, else the first one. "Just this once" when the picked scope is no longer offered, or
// when a picked request left the list: this may be that request, read with another id or key
function selectedScope(item, scopes, items) {
  const picked = pickedScopes.get(pickEntry(item));
  if (picked) return scopes.includes(picked) ? picked : 'once';
  const listed = new Set(items.map(pickEntry));
  return [...pickedScopes.keys()].some(entry => !listed.has(entry)) ? 'once' : scopes[0];
}

function scopeRadio(name, scope, checked) {
  const wrap = document.createElement('label');
  wrap.className = 'check';
  const input = Object.assign(document.createElement('input'), { type: 'radio', name, value: scope, checked });
  const text = document.createElement('span');
  text.textContent = t(SCOPE_TEXT[scope]);
  if (scope === 'chat') text.append(Object.assign(document.createElement('small'), { textContent: t('scopeChatWarn') }));
  wrap.append(input, text);
  return wrap;
}

function pendingCard(item, items) {
  const node = $('#tpl-pending').content.firstElementChild.cloneNode(true);
  I18N.apply(node);
  node.querySelector('.req-site').textContent = label(item);
  node.querySelector('.req-meta').textContent = `${item.chat ? t('from', item.chat) : t('fromUnknown')}・${I18N.ago(item.ts)}`;
  const reason = pendingReason(item);
  const note = node.querySelector('.req-reason');
  note.hidden = !reason;
  note.textContent = reason ? t(reason) : '';
  const scopes = scopeOptions(item);
  const selected = selectedScope(item, scopes, items);
  const scopeList = node.querySelector('.scopes');
  scopeList.append(...scopes.map(scope => scopeRadio(`scope-${item.key}`, scope, scope === selected)));
  scopeList.addEventListener('change', e => pickedScopes.set(pickEntry(item), e.target.value));
  node.querySelector('[data-act=allow]').addEventListener('click', () => {
    allowPending(item, node.querySelector('input[type=radio]:checked').value);
  });
  node.querySelector('[data-act=dismiss]').addEventListener('click', () => dismissPending(item));
  return node;
}

function renderPending() {
  const items = pendingItems();
  $('#pending-list').replaceChildren(...items.map(item => pendingCard(item, items)));
  $('#pending-empty').hidden = items.length > 0;
}

function settle(item) {
  resolved.add(item.key);
  pickedScopes.delete(pickEntry(item));
}

// 依選的範圍加進信任清單；「只允許這一次」交給 content script 按掉那張卡，但不記住
async function allowPending(item, scope) {
  settle(item);
  if (scope === 'once') {
    render();
    const entry = AAM.onceEntry(item.onceId, item.key);
    await chrome.storage.local.set({ allowOnce: [...local.allowOnce.filter(e => e !== entry), entry].slice(-AAM.ONCE_LIMIT) });
  } else if (scope === 'chat') {
    await saveSettings({ chats: AAM.addChatRule(settings.chats, item.chat) });
  } else {
    await saveSettings(AAM.ruleChange(settings, item, scope));
  }
}

async function dismissPending(item) {
  settle(item);
  render();
  const log = AAM.markConflicts(local.log.map(e => (e.key === item.key && e.result === 'pending' ? { ...e, result: 'skipped' } : e)));
  await chrome.storage.local.set({ dismissed: [...new Set([...local.dismissed, item.key])], log });
}

function row(title, sub, off, onRemove) {
  const el = document.createElement('div');
  el.className = off ? 'row off' : 'row';
  const text = document.createElement('div');
  text.textContent = title;
  text.append(Object.assign(document.createElement('small'), { textContent: sub }));
  const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '×', title: t('remove') });
  x.addEventListener('click', onRemove);
  el.append(text, x);
  return el;
}

function renderSites() {
  const rows = settings.sites.map(site => row(
    site.sub ? t('withSub', site.host) : site.host,
    site.chats.length ? t('onlyChats', site.chats.join(sep())) : t('anyChat'),
    !site.on,
    () => saveSettings({ sites: settings.sites.filter(s => s.id !== site.id) }),
  ));
  $('#site-list').replaceChildren(...rows);
  $('#site-list').hidden = !rows.length;
  $('#sites-empty').hidden = rows.length > 0;
}

function renderActions() {
  const rows = settings.actions.map(action => row(
    AAM.actionLabel(action, t) || t('fromUnknown'),
    action.chats.length ? t('onlyChats', action.chats.join(sep())) : t('anyChat'),
    !action.on,
    () => saveSettings({ actions: settings.actions.filter(a => a.id !== action.id) }),
  ));
  $('#action-list').replaceChildren(...rows);
  $('#action-list').hidden = !rows.length;
  $('#actions-empty').hidden = rows.length > 0;
}

function recentChats() {
  const names = [...local.museChats, ...pendingItems().map(i => i.chat), ...local.log.map(e => e.chat)].filter(Boolean);
  return [...new Set(names)].slice(0, 20);
}

function renderChats() {
  const rows = settings.chats.map(chat => row(chat.name, t('chatAllSites'), !chat.on,
    () => saveSettings({ chats: settings.chats.filter(c => c.id !== chat.id) })));
  $('#chat-list').replaceChildren(...rows);
  $('#chat-list').hidden = !rows.length;
  $('#chats-empty').hidden = rows.length > 0;
  const recent = recentChats();
  const addable = recent.filter(name => !settings.chats.some(c => c.name === name));
  $('#recent-chats').replaceChildren(...addable.map(name => {
    const link = Object.assign(document.createElement('a'), { textContent: `＋ ${name}` });
    link.addEventListener('click', () => saveSettings({ chats: AAM.addChatRule(settings.chats, name) }));
    return link;
  }));
  $('#recent-empty').hidden = recent.length > 0;
}

const trustControls = AAT.controls({ t, settings: () => settings, save: saveSettings, render: () => renderLog(), purchased: () => AAM.purchasePoliciesIn(local), storedPurchased: () => chrome.storage.local.get(null).then(AAM.purchasePoliciesIn) });

// The result sits under the label so the Trust button fits on the right
function logRow(entry, { state, undo, open }) {
  const el = document.createElement('div');
  el.className = 'row';
  const time = Object.assign(document.createElement('time'), { textContent: I18N.clock(entry.ts) });
  const text = document.createElement('div');
  text.textContent = AAT.rowLabel(entry, t) || t('fromUnknown');
  const sub = Object.assign(document.createElement('small'), { textContent: `${entry.chat || t('fromUnknown')}・` });
  sub.append(Object.assign(document.createElement('span'), { className: `result ${entry.result}`, textContent: t(RESULT_TEXT[entry.result] || 'resultAllowed') }));
  if (state === 'trusted') sub.append('・', Object.assign(document.createElement('span'), { className: 'now', textContent: t('trusted') }));
  text.append(sub);
  el.append(time, text);
  if (state === 'trusted' && undo) el.append(trustControls.undoButton('tb'));
  if (state === 'offer') el.append(trustControls.trustButton(entry, open));
  if (!open) return [el];
  const pick = Object.assign(document.createElement('div'), { className: 'pick' });
  pick.append(trustControls.pickButtons(entry));
  return [el, pick];
}

function renderLog() {
  const entries = local.log.slice(0, 30);
  const states = trustControls.states(settings, local.log, entries);
  $('#log-list').replaceChildren(...entries.flatMap(e => logRow(e, states.get(e))));
  $('#log-list').hidden = !entries.length;
  $('#log-empty').hidden = entries.length > 0;
  $('#clear-log').hidden = !entries.length;
}

function render() {
  renderHome();
  renderPending();
  renderSites();
  renderChats();
  renderActions();
  renderLog();
}

function go(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === id));
  $('#menu').hidden = true;
}

function openUrl(url) {
  chrome.tabs.create({ url });
  window.close();
}

function bind() {
  document.querySelectorAll('[data-go]').forEach(el => el.addEventListener('click', () => go(el.dataset.go)));
  document.querySelectorAll('.back').forEach(el => el.addEventListener('click', () => go('v-home')));
  $('#enabled').addEventListener('change', e => saveSettings({ enabled: e.target.checked }));
  $('#mode').addEventListener('change', e => saveSettings({ mode: e.target.value }));
  $('#prefer-always').addEventListener('change', e => saveSettings({ preferAlways: e.target.checked }));
  $('#site-form').addEventListener('submit', async e => {
    e.preventDefault();
    const host = AAM.normalizeHost($('#site-input').value);
    $('#site-error').hidden = !!host;
    if (!host) return;
    await saveSettings({ sites: AAM.addSiteRule(settings.sites, host, { sub: $('#site-sub').checked }) });
    $('#site-input').value = '';
    $('#site-sub').checked = false;
  });
  $('#clear-log').addEventListener('click', () => chrome.storage.local.set({ log: [] }));
  $('#open-options').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
  $('#more').addEventListener('click', () => { $('#menu').hidden = !$('#menu').hidden; });
  document.querySelectorAll('#menu [data-url]').forEach(el => el.addEventListener('click', () => openUrl(URLS[el.dataset.url])));
  $('#rate-x').addEventListener('click', () => chrome.storage.local.set({ ratingDismissed: true }));
  $('#rate-go').addEventListener('click', async () => {
    await chrome.storage.local.set({ ratingDismissed: true });
    openUrl(URLS.rate);
  });
  $('#unreadable-report').addEventListener('click', e => {
    e.preventDefault();
    openUrl(unreadableIssueUrl(local.unreadable));
  });
  $('#news-all').href = URLS.changelog;
  $('#news-all').addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    openUrl(URLS.changelog);
  });
  $('#news-x').addEventListener('click', e => {
    e.stopPropagation();
    local.newsVersion = '';
    $('#news').hidden = true;
    chrome.storage.local.set({ newsVersion: '' });
  });
  $('#news').addEventListener('click', () => {
    if (!$('#news').classList.contains('mini')) return;
    newsExpanded = true;
    $('#news').classList.remove('mini');
  });
}

(async () => {
  // Subscribed before the first load: a change landing between its reads (a purchase type stored after the local
  // snapshot, say) triggers one more load once the page is drawn
  let ready = false;
  let missed = false;
  chrome.storage.onChanged.addListener(async () => {
    if (!ready) { missed = true; return; }
    await loadState();
    render();
  });
  await I18N.load();
  await loadState();
  $('#version').textContent = `v${chrome.runtime.getManifest().version}`;
  bind();
  render();
  ready = true;
  if (missed) {
    await loadState();
    render();
  }
})();
