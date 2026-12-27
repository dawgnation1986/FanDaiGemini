// FanDaiGemini 图片模型桥 - 后台 Service Worker
// 职责：读取本浏览器里 gemini.google.com 的登录 cookie，推送到本机 FanDaiGemini 服务（默认 http://127.0.0.1:8787）。
// 登录态只发给本机服务，不经过任何第三方服务器。

const DEFAULT_SERVER = 'http://127.0.0.1:8787';
const SYNC_ALARM = 'fandai-sync';
const SYNC_PERIOD_MIN = 1;

function normalizeServerUrl(input) {
  let s = String(input || '').trim();
  if (!s) return DEFAULT_SERVER;
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '');
}

async function getSettings() {
  const raw = await chrome.storage.local.get(['serverUrl', 'authuser']);
  const n = Number(raw.authuser);
  return {
    serverUrl: normalizeServerUrl(raw.serverUrl || DEFAULT_SERVER),
    authuser: Number.isInteger(n) && n >= 0 && n <= 9 ? n : 0,
  };
}

// 只收集会随请求发往 gemini.google.com 的 cookie：
//  - host-only 且 domain 正好是 gemini.google.com（例如 2026-11 起必需的 OSID）
//  - domain 是 .google.com 的共享 cookie（__Secure-1PSID、SAPISID 等）
// 同名时 host-only 的 gemini.google.com 版本优先。
async function collectGeminiCookies() {
  const all = await chrome.cookies.getAll({ domain: 'google.com' });
  const shared = {};
  const hostOnly = {};
  for (const c of all) {
    if (!c || !c.name || typeof c.value !== 'string') continue;
    if (c.session === false && c.expirationDate && c.expirationDate * 1000 < Date.now() - 60000) continue;
    const domain = String(c.domain || '').toLowerCase().replace(/^\./, '');
    if (c.hostOnly) {
      if (domain === 'gemini.google.com') hostOnly[c.name] = c.value;
    } else if (domain === 'google.com') {
      shared[c.name] = c.value;
    }
  }
  return Object.assign({}, shared, hostOnly);
}

function updateBadge(status) {
  let text = 'X';
  let color = '#c0392b';
  let title = 'FanDaiGemini：无法连接本地服务';
  if (status && status.ok && status.ready) {
    text = 'ON';
    color = '#1a9f6b';
    title = 'FanDaiGemini：登录态已同步，本地图片模型可用';
  } else if (status && status.ok && !status.ready) {
    text = '!';
    color = '#d98a00';
    title = 'FanDaiGemini：已连接本地服务，但缺少 Gemini 登录 cookie，请打开 gemini.google.com 登录';
  } else if (status && status.error) {
    title = 'FanDaiGemini：' + status.error;
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setTitle({ title });
}

let syncing = null;

async function syncNow(reason) {
  if (syncing) return syncing;
  syncing = (async () => {
    const settings = await getSettings();
    const status = {
      at: Date.now(),
      ok: false,
      ready: false,
      reason: reason || '',
      serverUrl: settings.serverUrl,
      cookieCount: 0,
      error: '',
      serverVersion: '',
      serverEngine: '',
      missingCritical: [],
      missingRequired: [],
      missingRecommended: [],
    };
    let cookies = {};
    try {
      cookies = await collectGeminiCookies();
    } catch (e) {
      status.error = '读取浏览器 cookie 失败：' + (e && e.message ? e.message : e);
    }
    status.cookieCount = Object.keys(cookies).length;

    if (!status.error) {
      try {
        const resp = await fetch(settings.serverUrl + '/admin/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cookies,
            source: 'chrome-extension',
            authuser: settings.authuser,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          status.error = (data.error && data.error.message) || ('本地服务返回 HTTP ' + resp.status);
        } else {
          status.ok = true;
          status.ready = !!data.ready;
          status.missingCritical = data.missingCritical || [];
          status.missingRequired = data.missingRequired || [];
          status.missingRecommended = data.missingRecommended || [];
          status.cookieCount = data.cookieCount || status.cookieCount;
          status.fingerprint = data.fingerprint || '';
          // 顺手取一下服务版本，失败不影响同步结果
          try {
            const h = await fetch(settings.serverUrl + '/healthz', { cache: 'no-store' });
            if (h.ok) {
              const hs = await h.json();
              status.serverVersion = hs.version || '';
              status.serverEngine = hs.engine || '';
            }
          } catch (e) { /* ignore */ }
        }
      } catch (e) {
        status.error = '无法连接本地服务 ' + settings.serverUrl + '：' + (e && e.message ? e.message : e);
      }
    }

    try {
      await chrome.storage.local.set({ lastSync: status });
    } catch (e) { /* ignore */ }
    updateBadge(status);
    return status;
  })();
  try {
    return await syncing;
  } finally {
    syncing = null;
  }
}

async function getState() {
  const settings = await getSettings();
  const raw = await chrome.storage.local.get(['lastSync']);
  let live = {};
  try { live = await collectGeminiCookies(); } catch (e) { /* ignore */ }
  return {
    settings,
    lastSync: raw.lastSync || null,
    live: {
      ready: !!live['__Secure-1PSID'] && !!live['OSID'],
      hasPsid: !!live['__Secure-1PSID'],
      hasOsid: !!live['OSID'],
      hasPsidTs: !!live['__Secure-1PSIDTS'],
      hasSapisid: !!live['SAPISID'],
      cookieCount: Object.keys(live).length,
    },
  };
}

// ==================== 页内中继 ====================
// Google 的设备绑定会话（DBSC）会让“复制到浏览器外面的 cookie”失效。
// 所以服务端不直接发 Gemini 请求，而是把 HTTP 请求交给这里：gemini.google.com 的请求在已登录的 Gemini 标签页里用页面自己的
// 登录态 fetch（通过 chrome.scripting 注入函数执行），其他 Google 域名在扩展后台 fetch，结果回传给本机服务。

const RELAY_POLL_WAIT_MS = 20000;
// 单次代发请求的硬超时。正常生图 30~60 秒，这里留足余量；超时后中止并回传错误，
// 避免一个挂死的请求把整个中继循环永远卡住（现象：之后所有生图都超时/503，只能刷新标签页）。
const RELAY_FETCH_TIMEOUT_MS = 180000;
// executeScript 注入的等待上限，略大于 fetch 超时，防止页面被冻结时 Promise 永不返回
const RELAY_INJECT_TIMEOUT_MS = RELAY_FETCH_TIMEOUT_MS + 15000;
let relayRunning = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function relayBase64ToBytes(b64) {
  const bin = atob(b64 || '');
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function relayBytesToBase64(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}

// 只保留业务需要的请求头；Cookie / Host / Content-Length / Origin / Referer 等交给浏览器自己决定
const RELAY_DROP_HEADERS = new Set([
  'cookie', 'cookie2', 'host', 'content-length', 'connection', 'accept-encoding',
  'origin', 'referer', 'user-agent', 'te', 'upgrade', 'upgrade-insecure-requests',
  'keep-alive', 'proxy-connection', 'transfer-encoding', 'sec-fetch-mode', 'sec-fetch-site',
  'sec-fetch-dest', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
]);
function filterRelayHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    const lk = String(k).toLowerCase();
    if (RELAY_DROP_HEADERS.has(lk)) continue;
    out[lk] = String(v);
  }
  return out;
}

// 给一个 Promise 加超时：超时返回 { timedOut: true }，避免页面冻结时 executeScript 永不返回
function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

async function pickGeminiTab() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }); } catch (e) { tabs = []; }
  tabs = tabs.filter((t) => t && t.id >= 0 && !t.discarded);
  if (!tabs.length) return null;
  return tabs.find((t) => t.active) || tabs[0];
}

// 这个函数会被序列化后注入到 gemini.google.com 标签页里执行，必须完全自包含（不能引用外部变量）
async function pageFetchJob(job) {
  // 这个函数会被序列化注入页面，不能引用外部变量；超时时间由调用方通过 job.timeoutMs 传入
  const timeoutMs = Number(job.timeoutMs) > 0 ? Number(job.timeoutMs) : 180000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const DROP = ['cookie', 'cookie2', 'host', 'content-length', 'connection', 'accept-encoding', 'origin', 'referer',
      'user-agent', 'te', 'upgrade', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'sec-fetch-mode',
      'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'];
    const headers = {};
    for (const [k, v] of Object.entries(job.headers || {})) {
      if (v === undefined || v === null) continue;
      if (DROP.indexOf(String(k).toLowerCase()) !== -1) continue;
      headers[k] = String(v);
    }
    const method = String(job.method || 'GET').toUpperCase();
    const init = { method, headers, credentials: 'include', cache: 'no-store', redirect: 'follow', signal: controller.signal };
    if (job.bodyBase64 && method !== 'GET' && method !== 'HEAD') {
      const bin = atob(job.bodyBase64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      init.body = arr;
    }
    const t0 = Date.now();
    const r = await fetch(job.url, init);
    const buf = new Uint8Array(await r.arrayBuffer());
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < buf.length; i += CH) s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
    const outHeaders = {};
    r.headers.forEach((v, k) => { outHeaders[k] = v; });
    return { id: job.id, ok: true, status: r.status, headers: outHeaders, bodyBase64: btoa(s), ms: Date.now() - t0 };
  } catch (e) {
    const aborted = (e && e.name === 'AbortError') || controller.signal.aborted;
    return { id: job.id, ok: false, error: aborted ? 'page_fetch_timeout_' + timeoutMs + 'ms' : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function swFetchJob(job) {
  const t0 = Date.now();
  const timeoutMs = Number(job.timeoutMs) > 0 ? Number(job.timeoutMs) : 180000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const method = String(job.method || 'GET').toUpperCase();
  const init = { method, headers: filterRelayHeaders(job.headers), credentials: 'include', cache: 'no-store', redirect: 'follow', signal: controller.signal };
  if (job.bodyBase64 && method !== 'GET' && method !== 'HEAD') init.body = relayBase64ToBytes(job.bodyBase64);
  try {
    const r = await fetch(job.url, init);
    const buf = new Uint8Array(await r.arrayBuffer());
    const outHeaders = {};
    r.headers.forEach((v, k) => { outHeaders[k] = v; });
    return { id: job.id, ok: true, status: r.status, headers: outHeaders, bodyBase64: relayBytesToBase64(buf), via: 'sw', ms: Date.now() - t0 };
  } catch (e) {
    const aborted = (e && e.name === 'AbortError') || controller.signal.aborted;
    return { id: job.id, ok: false, error: aborted ? 'sw_fetch_timeout_' + timeoutMs + 'ms' : String((e && e.message) || e), via: 'sw', ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

async function runRelayJob(job) {
  let host = '';
  try { host = new URL(job.url).hostname.toLowerCase(); } catch (e) { host = ''; }
  const jobWithTimeout = { ...job, timeoutMs: RELAY_FETCH_TIMEOUT_MS };
  // gemini.google.com 的请求必须从已登录的 Gemini 标签页里发出（带页面自己的登录态与 DBSC 证明）
  if (host === 'gemini.google.com') {
    const tab = await pickGeminiTab();
    if (!tab) return { id: job.id, ok: false, error: 'no_gemini_tab' };
    try {
      const results = await withTimeout(chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'ISOLATED',
        func: pageFetchJob,
        args: [jobWithTimeout],
      }), RELAY_INJECT_TIMEOUT_MS);
      if (results && results.timedOut) return { id: job.id, ok: false, error: 'inject_timeout', via: 'page' };
      const r = results && results[0] && results[0].result;
      if (r && r.ok) { r.via = 'page'; return r; }
      return { id: job.id, ok: false, error: (r && r.error) || 'page_fetch_failed', via: 'page' };
    } catch (e) {
      return { id: job.id, ok: false, error: 'inject_failed: ' + String((e && e.message) || e), via: 'page' };
    }
  }
  // 其他 Google 域名（图片下载 googleusercontent、上传 content-push.googleapis.com、www.google.com）：
  // 先在扩展后台 fetch（有主机权限，不受页面 CORS 限制），失败再退回 Gemini 标签页里 fetch
  let r = await swFetchJob(jobWithTimeout);
  if (r.ok) return r;
  const tab = await pickGeminiTab();
  if (tab) {
    try {
      const results = await withTimeout(chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'ISOLATED',
        func: pageFetchJob,
        args: [jobWithTimeout],
      }), RELAY_INJECT_TIMEOUT_MS);
      if (results && results.timedOut) return { id: job.id, ok: false, error: 'inject_timeout', via: 'page' };
      const r2 = results && results[0] && results[0].result;
      if (r2 && r2.ok) { r2.via = 'page'; return r2; }
    } catch (e) { /* 保留后台 fetch 的错误 */ }
  }
  return r;
}

async function relayLoop() {
  if (relayRunning) return;
  relayRunning = true;
  try {
    while (true) {
      const settings = await getSettings();
      let resp;
      try {
        resp = await fetch(settings.serverUrl + '/admin/relay/next?wait=' + RELAY_POLL_WAIT_MS + '&_=' + Date.now(), {
          cache: 'no-store',
          signal: AbortSignal.timeout(RELAY_POLL_WAIT_MS + 15000),
        });
      } catch (e) {
        await sleep(2000);
        continue;
      }
      if (!resp.ok) { await sleep(2000); continue; }
      let data = null;
      try { data = await resp.json(); } catch (e) { data = null; }
      const job = data && data.job;
      if (!job) continue;
      let result;
      try {
        result = await runRelayJob(job);
      } catch (e) {
        result = { id: job.id, ok: false, error: String((e && e.message) || e) };
      }
      try {
        await fetch(settings.serverUrl + '/admin/relay/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(result),
          signal: AbortSignal.timeout(60000),
        });
      } catch (e) {
        await sleep(500);
      }
    }
  } finally {
    relayRunning = false;
  }
}

function startRelay() {
  relayLoop().catch(() => { relayRunning = false; });
}

function ensureAlarm() {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_PERIOD_MIN, delayInMinutes: SYNC_PERIOD_MIN });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  syncNow('installed');
  startRelay();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  syncNow('startup');
  startRelay();
});

// Service Worker 被唤醒时也保证闹钟存在，并把页内中继循环拉起来
ensureAlarm();
startRelay();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === SYNC_ALARM) {
    syncNow('alarm');
    startRelay();
  }
});

// 浏览器里 Gemini 登录 cookie 变化（登录、续期、退出）时尽快同步一次。
// 只对我们采集的 cookie 名或 gemini.google.com 下的 cookie 变化做出反应，
// 避免 NID / AEC / __Secure-ENID 等无关 google.com cookie 抖动导致每几秒就同步一次。
const SYNC_COOKIE_RE = /^(__Secure-1PSID|__Secure-1PSIDTS|__Secure-3PSID|__Secure-3PSIDTS|__Secure-1PSIDCC|__Secure-3PSIDCC|__Secure-OSID|OSID|SAPISID|APISID|__Secure-1PAPISID|__Secure-3PAPISID|LSID|SSID|HSID|SID|COMPASS|__Secure-STRP)$/;
let debounceTimer = null;
chrome.cookies.onChanged.addListener((info) => {
  const ck = info && info.cookie;
  const domain = String((ck && ck.domain) || '').toLowerCase();
  if (!/(^|\.)google\.com$/.test(domain)) return;
  const isGeminiHost = domain === '.gemini.google.com' || domain === 'gemini.google.com';
  if (!isGeminiHost && !SYNC_COOKIE_RE.test(String(ck.name || ''))) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    syncNow('cookie-changed');
  }, 1500);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  startRelay();
  if (msg.type === 'sync-now') {
    syncNow('manual').then(sendResponse);
    return true;
  }
  if (msg.type === 'get-state') {
    getState().then(sendResponse);
    return true;
  }
  if (msg.type === 'save-settings') {
    const serverUrl = normalizeServerUrl(msg.serverUrl);
    const n = Number(msg.authuser);
    const authuser = Number.isInteger(n) && n >= 0 && n <= 9 ? n : 0;
    chrome.storage.local.set({ serverUrl, authuser }).then(() => syncNow('settings')).then(sendResponse);
    return true;
  }
  return undefined;
});