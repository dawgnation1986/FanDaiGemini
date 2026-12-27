// 页内中继（浏览器扩展代发）：
// 把 gemini-web-sdk 发往 Google 的 HTTP 请求交给浏览器扩展，由扩展在“已登录的 gemini.google.com 标签页 / 扩展后台”里
// 用浏览器自己的登录态真正发出请求，拿到结果再回传给本机服务。
// 这样不需要把 cookie 复制到浏览器外部使用，也不会被 Google 的设备绑定会话（DBSC）当成“未登录”。
import axios from 'axios';
import { Readable } from 'node:stream';

// 需要走浏览器中继的域名：Gemini 网页、Google 账号/主页、图片与上传域名
const RELAY_HOST_RE = /(^|\.)(google\.com|googleusercontent\.com|googleapis\.com|gstatic\.com)$/i;

export function shouldRelayUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return RELAY_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

// ---------------- 中继队列（服务端侧） ----------------

export class RelayHub {
  constructor(log = () => {}) {
    this.log = log;
    this.seq = 0;
    this.queue = [];      // 已提交但还没被扩展取走的任务
    this.waiters = [];    // 正在长轮询等待任务的扩展连接
    this.pending = new Map(); // 已下发、等待扩展回传结果的任务
    this.lastPollAt = 0;
    this.lastResultAt = 0;
    this.onlineWindowMs = 45000;
    this.stats = { jobs: 0, ok: 0, failed: 0, timeouts: 0, lastError: '' };
  }

  get workerOnline() {
    return this.lastPollAt > 0 && Date.now() - this.lastPollAt < this.onlineWindowMs;
  }

  status() {
    return {
      online: this.workerOnline,
      lastPollAgoSec: this.lastPollAt ? Math.round((Date.now() - this.lastPollAt) / 1000) : null,
      lastResultAgoSec: this.lastResultAt ? Math.round((Date.now() - this.lastResultAt) / 1000) : null,
      queued: this.queue.length,
      inflight: this.pending.size,
      waitingPolls: this.waiters.length,
      jobs: this.stats.jobs,
      ok: this.stats.ok,
      failed: this.stats.failed,
      timeouts: this.stats.timeouts,
      lastError: this.stats.lastError || '',
    };
  }

  _sendJob(res, job) {
    try {
      if (res.writableEnded || res.destroyed) return false;
      const text = JSON.stringify({ job });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(text),
      });
      res.end(text);
      return true;
    } catch {
      return false;
    }
  }

  // 扩展长轮询：有任务立即下发，没有就挂起最多 waitMs 毫秒再回 {job:null}
  next(res, waitMs) {
    this.lastPollAt = Date.now();
    const job = this.queue.shift();
    if (job) { this._sendJob(res, job); return; }
    if (!(waitMs > 0) || res.writableEnded || res.destroyed) {
      try {
        const text = JSON.stringify({ job: null });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
      } catch { /* ignore */ }
      return;
    }
    const waiter = { res, timer: null };
    const cleanup = () => {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.timer = null;
      const i = this.waiters.indexOf(waiter);
      if (i !== -1) this.waiters.splice(i, 1);
    };
    waiter.timer = setTimeout(() => {
      cleanup();
      try {
        if (!res.writableEnded && !res.destroyed) {
          const text = JSON.stringify({ job: null });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
          res.end(text);
        }
      } catch { /* ignore */ }
    }, Math.min(Math.max(waitMs, 500), 25000));
    res.on('close', cleanup);
    res.on('error', cleanup);
    this.waiters.push(waiter);
  }

  // 提交一个要在浏览器里执行的 HTTP 请求，返回 Promise<扩展回传结果>
  submit(job, timeoutMs) {
    const id = `rl-${++this.seq}`;
    const full = { id, ...job };
    this.stats.jobs++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        this.stats.timeouts++;
        this.stats.lastError = 'relay timeout';
        reject({ relay: true, code: 'ERR_RELAY_TIMEOUT', message: `中继请求超时（${Math.round(timeoutMs / 1000)}s 内浏览器没有回传结果）` });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      const waiter = this.waiters.shift();
      if (waiter) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.timer = null;
        const sent = this._sendJob(waiter.res, full);
        if (!sent) this.queue.push(full);
      } else {
        this.queue.push(full);
      }
    });
  }

  // 扩展回传结果
  resolveResult(body) {
    if (!body || typeof body !== 'object' || typeof body.id !== 'string') return { ok: false, error: '缺少 id' };
    const p = this.pending.get(body.id);
    if (!p) return { ok: false, error: '没有等待中的任务（可能已超时）' };
    this.pending.delete(body.id);
    clearTimeout(p.timer);
    this.lastResultAt = Date.now();
    if (body.ok) {
      this.stats.ok++;
      p.resolve(body);
    } else {
      this.stats.failed++;
      const errText = String(body.error || 'relay failed');
      this.stats.lastError = errText.slice(0, 200);
      p.reject({
        relay: true,
        code: errText === 'no_gemini_tab' ? 'ERR_RELAY_NO_TAB' : 'ERR_RELAY_FAILED',
        message: errText,
      });
    }
    return { ok: true };
  }

  close() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject({ relay: true, code: 'ERR_RELAY_CLOSED', message: '服务关闭' });
    }
    this.pending.clear();
    for (const w of this.waiters.slice()) {
      try { if (w.timer) clearTimeout(w.timer); w.res.end(); } catch { /* ignore */ }
    }
    this.waiters.length = 0;
  }
}

// ---------------- axios 适配器（把 SDK 的 HTTP 调用改道浏览器） ----------------

let activeHub = null;
let activeCfg = null;
let adapterInstalled = false;
let directAdapter = null;

// 去掉只能由浏览器自己决定的请求头（cookie 由浏览器附带；Content-Length / Host 等由浏览器重新计算）
const DROP_HEADERS = new Set([
  'cookie', 'cookie2', 'host', 'content-length', 'connection', 'accept-encoding',
  'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'keep-alive',
]);

function sanitizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  let entries;
  try {
    entries = typeof rawHeaders.toJSON === 'function' ? Object.entries(rawHeaders.toJSON()) : Object.entries(rawHeaders);
  } catch {
    entries = [];
  }
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const lk = String(k).toLowerCase();
    if (DROP_HEADERS.has(lk)) continue;
    out[lk] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function encodeBody(config, headers) {
  const data = config.data;
  if (data === undefined || data === null) return null;
  if (typeof data === 'string') {
    if (!headers['content-type']) headers['content-type'] = 'application/x-www-form-urlencoded;charset=utf-8';
    return Buffer.from(data, 'utf8').toString('base64');
  }
  if (Buffer.isBuffer(data)) return data.toString('base64');
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('base64');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  // form-data（SDK 上传参考图时使用）：先序列化成完整的 multipart 字节，带 boundary 的 content-type 在 headers 里
  if (typeof data.getBuffer === 'function') {
    try {
      const fh = typeof data.getHeaders === 'function' ? data.getHeaders() : {};
      if (fh['content-type']) headers['content-type'] = fh['content-type'];
      return data.getBuffer().toString('base64');
    } catch { /* fallthrough */ }
  }
  try {
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    return Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
  } catch {
    return null;
  }
}

function relayAxiosError(code, message, config) {
  const err = new axios.AxiosError(message, code, config);
  err.relay = true;
  return err;
}

async function relayAdapter(config) {
  let fullUrl = String(config.url || '');
  try { fullUrl = axios.getUri(config); } catch { /* 保留原样 */ }
  const hub = activeHub;
  const cfg = activeCfg || {};
  const mode = String(cfg.relayMode || 'auto').toLowerCase();
  if (mode === 'off' || !hub || !shouldRelayUrl(fullUrl)) return directAdapter(config);
  if (!hub.workerOnline) {
    if (mode === 'extension') {
      throw relayAxiosError('ERR_RELAY_OFFLINE', '扩展中继未连接：请在 Edge 里启用 FanDaiGemini 扩展并保持浏览器打开', config);
    }
    return directAdapter(config);
  }

  const headers = sanitizeHeaders(config.headers);
  const bodyBase64 = encodeBody(config, headers);
  const method = String(config.method || 'get').toUpperCase();
  const timeoutMs = Math.min(300000, Math.max(15000, Number(config.timeout) > 0 ? Number(config.timeout) + 5000 : 240000));

  let res;
  try {
    res = await hub.submit({ url: fullUrl, method, headers, bodyBase64, timeoutMs }, timeoutMs);
  } catch (e) {
    if (e && e.relay) {
      const code = e.code || 'ERR_RELAY_FAILED';
      let msg = e.message || '扩展中继失败';
      if (code === 'ERR_RELAY_NO_TAB') {
        msg = '没有找到已打开的 gemini.google.com 标签页：请在 Edge 里打开并登录 gemini.google.com（保持这个标签页不要关），扩展会在页面内代发生图请求';
      } else if (code === 'ERR_RELAY_OFFLINE') {
        msg = '扩展中继未连接：请在 Edge 里启用 FanDaiGemini 扩展并保持浏览器打开';
      }
      throw relayAxiosError(code, msg, config);
    }
    throw e;
  }

  const buf = res.bodyBase64 ? Buffer.from(res.bodyBase64, 'base64') : Buffer.alloc(0);
  const responseType = config.responseType;
  let data;
  if (responseType === 'arraybuffer') data = buf;
  else if (responseType === 'stream') data = Readable.from([buf]);
  else data = buf.toString('utf8');

  const responseHeaders = {};
  for (const [k, v] of Object.entries(res.headers || {})) responseHeaders[String(k).toLowerCase()] = v;

  const response = {
    data,
    status: Number(res.status) || 0,
    statusText: String(res.status || ''),
    headers: responseHeaders,
    config,
    request: { relayVia: res.via || '' },
  };

  const validate = config.validateStatus;
  const okStatus = validate === null
    ? true
    : (typeof validate === 'function' ? validate(response.status) : (response.status >= 200 && response.status < 300));
  if (!okStatus) {
    throw new axios.AxiosError(
      `Request failed with status code ${response.status}`,
      response.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
      config,
      response.request,
      response,
    );
  }
  return response;
}

// 安装（全局只装一次）：设置当前生效的中继队列与配置，接管 axios 默认适配器
export function installRelayAdapter(hub, cfg) {
  activeHub = hub;
  activeCfg = cfg;
  if (adapterInstalled) return;
  const rawDefault = axios.defaults.adapter;
  directAdapter = typeof axios.getAdapter === 'function' ? axios.getAdapter(rawDefault) : rawDefault;
  axios.defaults.adapter = relayAdapter;
  adapterInstalled = true;
}