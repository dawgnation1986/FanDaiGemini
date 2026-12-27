// 生图引擎：把 gemini-web-sdk 包成“给一组参数，返回落盘图片文件”的统一接口。
// 另有 MockEngine 用于离线自检（不访问 Gemini）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Gemini, Model, GeneratedImage } from 'gemini-web-sdk';
import { BridgeError, imageInfo, nearestAspectRatio } from './util.mjs';
import { installRelayAdapter } from './relay.mjs';

const RATIO_DIMS = {
  '1:1': [1024, 1024],
  '2:3': [768, 1152],
  '3:2': [1152, 768],
  '3:4': [896, 1152],
  '4:3': [1152, 896],
  '4:5': [896, 1120],
  '5:4': [1120, 896],
  '9:16': [768, 1344],
  '16:9': [1344, 768],
  '21:9': [1344, 576],
};

export function composePrompt(job) {
  const prompt = String(job.prompt || '').trim();
  let text;
  if (job.kind === 'edit') {
    text = `基于我上传的图片，${prompt}`;
  } else {
    text = `请生成图片：${prompt}`;
  }
  if (job.aspectRatio) text += `\n\n（输出画面比例：${job.aspectRatio}）`;
  return text;
}

export function toBridgeError(e) {
  if (e instanceof BridgeError) return e;
  const name = e?.name || '';
  const code = e?.code || '';
  const msg = String(e?.message || e || '未知错误');
  if (code === 'ERR_RELAY_OFFLINE') {
    return new BridgeError(503, `扩展中继未连接。请打开 Edge，确认已加载 D:\\FanDaiGemini\\extension 里的扩展（扩展图标显示 ON），然后再试。`, 'gemini_relay_offline', 'server_error');
  }
  if (code === 'ERR_RELAY_NO_TAB') {
    return new BridgeError(409, `没有找到已打开的 gemini.google.com 标签页。请在 Edge 里打开并登录 gemini.google.com，保持这个标签页不要关，然后再试（生图请求需要从该页面内发出）。`, 'gemini_tab_required', 'invalid_request_error');
  }
  if (code === 'ERR_RELAY_TIMEOUT') {
    return new BridgeError(504, `等待 Edge 扩展回传结果超时：${msg}`, 'upstream_timeout', 'server_error');
  }
  if (code === 'ERR_RELAY_FAILED' || code === 'ERR_RELAY_CLOSED') {
    return new BridgeError(502, `Edge 扩展页内中继失败：${msg}`, 'gemini_relay_failed', 'upstream_error');
  }
  if (name === 'AuthError' || /ServiceLogin|__Secure-1PSID cookie required|Cookies invalid/i.test(msg)) {
    return new BridgeError(401, `Gemini 登录态无效或已过期（${msg}）。请在浏览器打开 gemini.google.com 重新登录，扩展会自动重新同步。`, 'gemini_auth_required', 'authentication_error');
  }
  if (name === 'UsageLimitExceeded') {
    return new BridgeError(429, `Gemini 账号生图额度已用完：${msg}`, 'gemini_quota_exceeded', 'rate_limit_error');
  }
  if (name === 'TemporarilyBlocked') {
    return new BridgeError(429, `Gemini 临时限制了该账号或出口 IP：${msg}`, 'gemini_temporarily_blocked', 'rate_limit_error');
  }
  if (name === 'ModelInvalid') {
    return new BridgeError(502, `Gemini 模型不可用：${msg}`, 'gemini_model_invalid', 'upstream_error');
  }
  if (code === 'ECONNABORTED' || /timeout of \d+ms exceeded|timeout/i.test(msg)) {
    return new BridgeError(504, `等待 Gemini 响应超时：${msg}`, 'upstream_timeout', 'server_error');
  }
  if (name === 'APIError') {
    return new BridgeError(502, `Gemini 上游返回错误：${msg}`, 'upstream_error', 'upstream_error');
  }
  return new BridgeError(500, `生图失败：${msg}`, 'internal_error', 'server_error');
}

export class GeminiEngine {
  constructor(cfg, cookieStore, log, relay = null) {
    this.cfg = cfg;
    this.cookies = cookieStore;
    this.log = log;
    this.name = 'gemini-web';
    this.client = null;
    this.clientVersion = -1;
    this.ready = false;
    this.relay = relay;
    // 让 gemini-web-sdk 内部所有 axios 请求都先交给扩展中继（是否真的走中继由 relayMode 与扩展在线状态决定）
    if (relay) installRelayAdapter(relay, cfg);
  }

  clientStatus() {
    return { connected: this.ready, engine: this.name, cookieVersion: this.clientVersion };
  }

  ensureClient() {
    const st = this.cookies.status();
    if (!st.ready) {
      const missing = [...st.missingCritical, ...st.missingRequired].join('、') || '关键登录 cookie';
      throw new BridgeError(401, `尚未同步 Gemini 登录态（缺少 ${missing}）。请在浏览器里打开 gemini.google.com 并登录，扩展会自动把登录态同步到本机服务。`, 'gemini_auth_required', 'authentication_error');
    }
    if (!this.client || this.clientVersion !== this.cookies.version) {
      this.client = new Gemini({
        cookies: this.cookies.toSdkCookies(),
        timeout: this.cfg.jobTimeoutMs,
        verbose: process.env.FANDAI_DEBUG === '1',
        proxy: this.cfg.proxy || null,
      });
      this.clientVersion = this.cookies.version;
      this.ready = false;
    }
    return this.client;
  }

  async initClient() {
    const client = this.ensureClient();
    if (!this.ready) {
      try {
        await client.init();
        this.ready = true;
        this.log(`[engine] Gemini 客户端初始化成功（cookie 指纹 ${this.cookies.status().fingerprint}）`);
      } catch (e) {
        this.client = null;
        this.clientVersion = -1;
        this.ready = false;
        throw toBridgeError(e);
      }
    }
    return client;
  }

  async generate(job, onStage = () => {}) {
    const client = await this.initClient();
    const prompt = composePrompt(job);
    const rounds = Math.max(1, Number(job.n) || 1);
    fs.mkdirSync(job.outDir, { recursive: true });

    const out = [];
    const seen = new Set();
    let text = '';
    let backendModel = '';
    let cid = '';
    let lastError = null;
    let fileSeq = 0;

    for (let round = 0; round < rounds; round++) {
      const chat = client.newChat({ model: Model.UNSPECIFIED, temporary: !!this.cfg.temporaryChat });
      onStage(rounds > 1 ? `generating ${round + 1}/${rounds}` : 'generating');

      let res;
      try {
        res = await chat.generateContent({
          prompt,
          files: job.files && job.files.length ? job.files : undefined,
        });
      } catch (e) {
        lastError = toBridgeError(e);
        if (!out.length) throw lastError;
        break;
      }

      const all = Array.isArray(res?.images) ? res.images : [];
      // 优先取真正的生成图（GeneratedImage），避免把“联网搜到的网页图片”当成生成结果
      let images = all.filter((img) => img instanceof GeneratedImage || (img && img.image_id));
      if (!images.length) images = all.filter((img) => img && typeof img.save === 'function');

      if (!images.length) {
        const txt = String(res?.text || '').trim();
        const hint = txt ? `Gemini 的回复：${txt.slice(0, 600)}` : 'Gemini 没有返回任何图片（可能被内容策略拒绝，或该账号当前不支持生图）';
        lastError = new BridgeError(422, `没有生成出图片。${hint}`, 'image_generation_refused', 'invalid_request_error');
        if (!out.length) throw lastError;
        break;
      }

      if (res?.text) text = String(res.text);
      if (res?.model) backendModel = String(res.model);
      if (res?.cid) cid = String(res.cid);

      onStage('downloading');
      for (const img of images) {
        fileSeq++;
        let saved;
        try {
          saved = await img.save({
            path: job.outDir,
            filename: `${job.id}-${fileSeq}`,
            fullSize: true,
          });
        } catch (e) {
          const status = e?.response?.status || e?.status;
          if (status === 401 || status === 403) {
            // 初始化时用假/过期 cookie 可能仍能拿到页面 token，真正下载产物时才会被拒
            throw new BridgeError(401, `下载生成图被拒绝（HTTP ${status}）：Gemini 登录态可能已失效，请在浏览器重新登录 gemini.google.com 后重试。`, 'gemini_auth_required', 'authentication_error');
          }
          throw new BridgeError(502, `下载生成图失败：${e.message}`, 'image_download_failed', 'upstream_error');
        }
        const buf = fs.readFileSync(saved);
        // 按内容去重（同一张图可能以不同缩略尺寸出现）
        const key = `${buf.length}:${buf.subarray(0, 64).toString('hex')}:${buf.subarray(-64).toString('hex')}`;
        if (seen.has(key)) {
          try { fs.unlinkSync(saved); } catch { /* ignore */ }
          continue;
        }
        seen.add(key);
        const info = imageInfo(buf);
        const finalPath = info.ext !== '.bin' && path.extname(saved).toLowerCase() !== info.ext
          ? (() => { const p = saved.slice(0, saved.length - path.extname(saved).length) + info.ext; fs.renameSync(saved, p); return p; })()
          : saved;
        out.push({
          path: finalPath,
          mime: info.mime,
          width: info.width,
          height: info.height,
          bytes: buf.length,
        });
      }

      // 非临时对话：每一轮完成后删掉聊天记录，避免账号里堆积
      if (!this.cfg.temporaryChat && chat.cid) {
        try { await client.deleteChat(chat.cid); } catch (e) { this.log(`[engine] 清理会话失败（忽略）：${e.message}`); }
      }
    }

    if (!out.length) {
      throw lastError || new BridgeError(422, 'Gemini 没有返回可保存的图片', 'image_generation_refused', 'invalid_request_error');
    }

    return { images: out, text, backendModel, cid };
  }
}

// ---------------- Mock 引擎：离线自检用 ----------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

// 生成一张渐变 + 对角条纹的 PNG，用来离线验证接口链路
export function makeMockPng(width, height, seed, index = 0) {
  const h = [...String(seed)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7 + index * 97);
  const r0 = 60 + (h & 0x7f);
  const g0 = 80 + ((h >> 7) & 0x7f);
  const b0 = 140 + ((h >> 14) & 0x7f);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0;
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2;
      const band = ((x + y + index * 37) % 96) < 6 ? 46 : 0;
      raw[o++] = Math.max(0, Math.min(255, Math.round(r0 * (1 - t) + 240 * t) - band));
      raw[o++] = Math.max(0, Math.min(255, Math.round(g0 * (1 - t) + 170 * t) - band));
      raw[o++] = Math.max(0, Math.min(255, Math.round(b0 * (1 - t) + 90 * t) - band));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export class MockEngine {
  constructor(cfg, cookieStore, log) {
    this.cfg = cfg;
    this.cookies = cookieStore;
    this.log = log;
    this.name = 'mock';
    this.ready = true;
  }

  clientStatus() {
    return { connected: true, engine: this.name, cookieVersion: 0 };
  }

  async initClient() {
    return null;
  }

  async generate(job, onStage = () => {}) {
    onStage('generating');
    await new Promise((r) => setTimeout(r, 60));
    onStage('downloading');
    fs.mkdirSync(job.outDir, { recursive: true });
    const [w, h] = RATIO_DIMS[job.aspectRatio] || [768, 768];
    const out = [];
    for (let i = 0; i < job.n; i++) {
      const png = makeMockPng(w, h, job.prompt, i);
      const file = path.join(job.outDir, `${job.id}-${i + 1}.png`);
      fs.writeFileSync(file, png);
      out.push({ path: file, mime: 'image/png', width: w, height: h, bytes: png.length });
    }
    return { images: out, text: '', backendModel: 'mock-engine', cid: '' };
  }
}

export { nearestAspectRatio };