'use strict';

importScripts('shared.js');

const BADGE_COLOR = '#dc2626';
const NEWS_DOT_COLOR = '#0866ff';
const DEFAULT_ICON = { 16: 'icons/icon16.png', 32: 'icons/icon32.png' };
let sessionQueue = Promise.resolve();
let setupRun = null;

// 1.0.0 的設定放在 local；sync 還沒有模式的話沿用「全部允許」，讓升級後行為不變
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

// 用資料判斷是新安裝還是從 1.0.0 升級，不看 onInstalled 的 reason：命令列載入的未封裝插件每次重開瀏覽器都會收到 install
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

// Draw the toolbar icon with a top-right blue dot (#0866ff) and a transparent cutout ring so it reads on light and dark toolbars.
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

// 啟動時 onInstalled 和 onStartup 可能同時觸發，共用同一次執行，免得開出兩個歡迎頁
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

// 每個分頁各自回報看到的等你決定，排隊寫入避免兩個分頁同時回報時互相蓋掉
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

// Runs in the page's isolated world and answers whether the scripts should go in. In a page still loading Chrome may run
// this a moment before the manifest's own injection, so it answers a second later, when that one has happened or never will.
// Without a copy it also leaves the note that makes content.js hold its first click (see clickFrom there)
function claimPage() {
  return new Promise(resolve => setTimeout(() => {
    const free = typeof AAM === 'undefined';
    if (free) globalThis.maaInjected = true;
    resolve(free);
  }, 1000));
}

// A second run of the same files would throw on their top-level consts, so a page that has them is left alone. documentIds
// ties the files to the page that answered: after a navigation the manifest takes care of the new one
async function injectTab(tabId, scripts) {
  const [page] = await chrome.scripting.executeScript({ target: { tabId }, func: claimPage });
  if (page?.result !== true) return;
  const target = { tabId, documentIds: [page.documentId] };
  await Promise.all(scripts.map(({ js, world = 'ISOLATED' }) => chrome.scripting.executeScript({ target, files: js, world })));
}

// Chrome runs manifest content scripts on page load only, so tabs open since before the install or update get them here.
// Nothing waits for this: a frozen tab may never answer. Discarded tabs load the scripts when they wake up
async function injectOpenTabs({ reason }) {
  if (reason !== 'install' && reason !== 'update') return;
  const scripts = chrome.runtime.getManifest().content_scripts;
  try {
    // The copy this update replaced may have clicked a "Just this once" card without getting to remove the entry, and the
    // next copy would click that card again. So no tab starts before they are gone; one not used yet has to be pressed again
    await chrome.storage.local.set({ allowOnce: [] });
    const tabs = await chrome.tabs.query({ url: [...new Set(scripts.flatMap(s => s.matches))] });
    for (const tab of tabs) {
      if (!tab.discarded) injectTab(tab.id, scripts).catch(e => console.warn('[MAA] could not start in tab', tab.id, e));
    }
  } catch (e) {
    console.error('[MAA] injectOpenTabs failed', e);
  }
}

chrome.runtime.onInstalled.addListener(runSetup);
chrome.runtime.onInstalled.addListener(injectOpenTabs);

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
