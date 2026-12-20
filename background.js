'use strict';

importScripts('shared.js');

const BADGE_COLOR = '#dc2626';
const NEWS_DOT_COLOR = '#0866ff';
const DEFAULT_ICON = { 16: 'icons/icon16.png', 32: 'icons/icon32.png' };
let sessionQueue = Promise.resolve();
let setupRun = null;

// 1.0.0 の設定は local に置く。sync にまだモードがなければ「すべて許可」のままにし、アップグレード後も動作が変わらないようにする
async function migrateFromV1(local, mode) {
  if (!mode) await chrome.storage.sync.set({ mode: 'all', enabled: local.enabled ?? true, preferAlways: local.preferAlways ?? true });
  const log = (local.log || []).map(e => {
    if (e.result) return e;
    const card = AAM.parseCard(e.summary);
    return { ts: e.ts, key: AAM.cardKey(card), ...card, result: 'allowed', kind: e.kind };
  });
  await chrome.storage.local.set({ log, approvals: (local.approvals || 0) + (local.count || 0), installedAt: local.installedAt || Date.now(), welcomeShown: true });
  await chrome.storage.local.remove(['enabled', 'preferAlways', 'count']);
}

// onInstalled の reason ではなくデータで、新規インストールか 1.0.0 からのアップグレードかを判断する：コマンドラインから読み込んだ未パッケージ拡張は、ブラウザを再起動するたびに install を受け取るため
async function ensureSetup() {
  const [{ mode }, local] = await Promise.all([chrome.storage.sync.get('mode'), chrome.storage.local.get(null)]);
  const legacy = ['count', 'enabled', 'preferAlways'].some(k => k in local) || (local.log || []).some(e => !e.result);
  const existingUser = legacy || Boolean(local.installedAt || local.welcomeShown);
  if (legacy) {
    await migrateFromV1(local, mode);
  } else if (!mode && !local.welcomeShown) {
    await chrome.storage.sync.set({ mode: 'trusted' });
    await chrome.storage.local.set({ installedAt: Date.now(), welcomeShown: true });
    chrome.tabs.create({ url: 'welcome.html' });
  }
  await checkVersionNews(local, existingUser);
}

async function checkVersionNews(local, existingUser) {
  const currentVersion = chrome.runtime.getManifest().version;
  const key = AAM.newsKey(currentVersion);
  const hasNotes = Boolean(key && chrome.i18n?.getMessage?.(key));
  const show = AAM.shouldShowNews({
    currentVersion,
    lastVersion: local.lastVersion || '',
    existingUser,
    hasNotes,
  });
  const patch = {};
  if (show) patch.newsVersion = currentVersion;
  if (local.lastVersion !== currentVersion) patch.lastVersion = currentVersion;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

// ツールバーアイコンを描く。右上に青いドット（#0866ff）と透明な切り抜きリングを付け、ライト／ダークどちらのツールバーでも読めるようにする。
async function iconWithDot(size) {
  const res = await fetch(chrome.runtime.getURL(DEFAULT_ICON[size]));
  const bmp = await createImageBitmap(await res.blob());
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0, size, size);
  bmp.close();
  const r = size === 16 ? 3 : 6;
  const ring = size === 16 ? 1 : 2;
  const cx = size - r - ring;
  const cy = r + ring;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath();
  ctx.arc(cx, cy, r + ring, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = NEWS_DOT_COLOR;
  ctx.fill();
  return ctx.getImageData(0, 0, size, size);
}

async function refreshIcon() {
  const { newsVersion } = await chrome.storage.local.get({ newsVersion: '' });
  if (!newsVersion) {
    await chrome.action.setIcon({ path: DEFAULT_ICON });
    return;
  }
  const [img16, img32] = await Promise.all([iconWithDot(16), iconWithDot(32)]);
  await chrome.action.setIcon({ imageData: { 16: img16, 32: img32 } });
}

// 起動時に onInstalled と onStartup が同時に発火することがあるため、同じ実行を共有し、ようこそページが2つ開かないようにする
function runSetup() {
  setupRun = setupRun || ensureSetup().finally(() => { setupRun = null; });
  return setupRun.then(() => Promise.all([refreshBadge(), refreshIcon()])).catch(e => console.error('[MAA] setup failed', e));
}

async function refreshBadge() {
  const [{ pendingByTab }, { dismissed }, { enabled }] = await Promise.all([
    chrome.storage.session.get({ pendingByTab: {} }),
    chrome.storage.local.get({ dismissed: [] }),
    chrome.storage.sync.get({ enabled: true }),
  ]);
  const count = enabled ? AAM.mergePending(pendingByTab, dismissed).length : 0;
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text: count ? String(count) : '' });
}

// 各タブが「あなたの判断待ち」として見た分をそれぞれ報告する。書き込みはキューに入れ、2つのタブが同時に報告しても互いに上書きしないようにする
function setTabPending(tabId, items) {
  sessionQueue = sessionQueue
    .then(async () => {
      const { pendingByTab } = await chrome.storage.session.get({ pendingByTab: {} });
      if (items.length) pendingByTab[tabId] = items;
      else if (pendingByTab[tabId]) delete pendingByTab[tabId];
      else return;
      await chrome.storage.session.set({ pendingByTab });
    })
    .then(refreshBadge)
    .catch(e => console.error('[MAA] setTabPending failed', e));
}

chrome.runtime.onInstalled.addListener(runSetup);

chrome.runtime.onStartup.addListener(runSetup);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'pending' && sender.tab) setTabPending(sender.tab.id, Array.isArray(msg.items) ? msg.items : []);
});

chrome.tabs.onRemoved.addListener(tabId => setTabPending(tabId, []));

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') setTabPending(tabId, []);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'sync' && (changes.enabled || changes.mode)) || (area === 'local' && changes.dismissed)) refreshBadge();
  if (area === 'local' && changes.newsVersion) refreshIcon().catch(e => console.error('[MAA] refreshIcon failed', e));
});
