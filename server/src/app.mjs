// FanDaiGemini 本地桥 HTTP 服务：OpenAI 兼容图片接口 + 扩展登录态同步 + 本机控制台
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, VERSION } from './config.mjs';
import { CookieStore } from './cookies.mjs';
import { GeminiEngine, MockEngine, toBridgeError } from './engine.mjs';
import { JobQueue } from './jobs.mjs';
import { RelayHub } from './relay.mjs';
import {
  BridgeError, json, errorBody, readRawBody, readJsonBody, newId, dateFolder,
  decodeDataUrl, extFromMime, mimeFromExt, safeJoin, parseSizeToRatio, nowIso,
} from './util.mjs';

const MODEL_LIST = [
  { id: 'gemini-image', owned_by: 'google-web', description: '默认。Gemini 网页端图片生成（由账号当前可用的图片模型出图）' },
  { id: 'nano-banana', owned_by: 'google-web', description: '别名，同 gemini-image' },
  { id: 'nano-banana-pro', owned_by: 'google-web', description: '别名，同 gemini-image（提示词按更高质量描述）' },
  { id: 'gemini-3-pro-image', owned_by: 'google-web', description: '别名，同 gemini-image' },
  { id: 'gemini-2.5-flash-image', owned_by: 'google-web', description: '别名，同 gemini-image' },
];
const MODEL_IDS = new Set(MODEL_LIST.map((m) => m.id));

function logLine(msg) {
  const line = `[${nowIso()}] ${msg}`;
  console.log(line);
}

function makeLogger(cfg) {
  const logFile = path.join(cfg.paths.dataDir, 'server.log');
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    try {
      // 简单轮转：超过 2MB 截断为最近 1MB
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
        const buf = fs.readFileSync(logFile);
        fs.writeFileSync(logFile, buf.subarray(buf.length - 1024 * 1024));
      }
      fs.appendFileSync(logFile, line + '\n');
    } catch { /* 日志写失败不影响服务 */ }
  };
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).split(':')[0].toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isExtensionOrigin(origin) {
  return /^(chrome|moz|safari-web|edge)-extension:\/\//i.test(origin);
}

function originAllowed(req, cfg, { admin = false } = {}) {
  const origin = req.headers.origin || '';
  if (!origin) return true; // curl / OpenAI SDK / 原生客户端
  if (isExtensionOrigin(origin)) return true;
  if (cfg.allowAllOrigins && !admin) return true;
  try {
    const u = new URL(origin);
    if (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) return true;
  } catch { /* ignore */ }
  return false;
}

function apiKeyOk(req, cfg, url) {
  if (!cfg.apiKey) return true;
  const auth = req.headers.authorization || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const candidates = [bearer, req.headers['x-api-key'], url.searchParams.get('key')].filter(Boolean).map(String);
  return candidates.some((c) => c === cfg.apiKey);
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

// 把 data URL / http(s) URL / 纯 base64 统一读成 {mime, data}
async function readImageInput(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new BridgeError(400, `${label} 不是有效的图片数据`, 'invalid_image');
  const s = value.trim();
  const d = decodeDataUrl(s);
  if (d) {
    if (!d.mime.startsWith('image/')) throw new BridgeError(400, `${label} 不是图片 MIME：${d.mime}`, 'invalid_image');
    return d;
  }
  if (/^https?:\/\//i.test(s)) {
    let res;
    try {
      res = await fetch(s, { signal: AbortSignal.timeout(30000), redirect: 'follow' });
    } catch (e) {
      throw new BridgeError(400, `${label} 下载失败：${e.message}`, 'invalid_image');
    }
    if (!res.ok) throw new BridgeError(400, `${label} 下载失败：HTTP ${res.status}`, 'invalid_image');
    const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct && !ct.startsWith('image/')) throw new BridgeError(400, `${label} 不是图片（${ct}）`, 'invalid_image');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) throw new BridgeError(400, `${label} 超过 20MB`, 'invalid_image');
    return { mime: ct || 'image/png', data: buf };
  }
  // 纯 base64
  const cleaned = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned) && cleaned.length > 32) {
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length > 32) return { mime: 'image/png', data: buf };
  }
  throw new BridgeError(400, `${label} 需要是 data URL、http(s) 链接或 base64`, 'invalid_image');
}

function saveTmpImage(cfg, jobId, index, mime, data) {
  const dir = path.join(cfg.paths.tmpDir, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  const ext = extFromMime(mime);
  const file = path.join(dir, `${jobId}-${index}${ext}`);
  fs.writeFileSync(file, data);
  return file;
}

function cleanupFiles(files) {
  for (const f of files || []) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
}

export function createApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const log = makeLogger(cfg);
  const cookies = new CookieStore(cfg, log);
  const relay = new RelayHub(log);
  const engine = cfg.mock ? new MockEngine(cfg, cookies, log) : new GeminiEngine(cfg, cookies, log, relay);
  const queue = new JobQueue({ cfg, engine, log, concurrency: cfg.mock ? 4 : 1 });
  const startedAt = Date.now();
  let server = null;

  const baseUrlOf = (req) => {
    if (req && isLoopbackHost(req.headers.host) && req.headers.host) return `http://${req.headers.host}`;
    const h = cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host;
    return `http://${h}:${cfg.port}`;
  };

  const engineConnected = () => {
    if (cfg.mock) return true;
    return !!engine.ready && engine.clientVersion === cookies.version;
  };

  function healthSnapshot() {
    return {
      ok: true,
      name: 'FanDaiGemini',
      version: VERSION,
      mock: !!cfg.mock,
      engine: engine.name,
      connected: engineConnected(),
      cookie: cookies.status(),
      relay: relay.status(),
      queue: queue.stats(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      time: nowIso(),
    };
  }

  async function runImageJob({ kind, prompt, n, aspectRatio, files, model }) {
    const id = newId(kind === 'edit' ? 'edit' : 'img');
    const relDir = dateFolder();
    const outDir = path.join(cfg.paths.imagesDir, relDir);
    const { promise } = queue.enqueue({
      id, kind, prompt, n, aspectRatio, files, model, outDir, relDir,
    });
    const result = await promise;
    return { id, result };
  }

  function buildImagesPayload(req, result, responseFormat, model, prompt) {
    const base = baseUrlOf(req);
    const data = result.images.map((im) => {
      const item = { revised_prompt: prompt };
      if (responseFormat === 'b64_json') {
        item.b64_json = fs.readFileSync(im.path).toString('base64');
      } else {
        item.url = base + im.urlPath;
      }
      return item;
    });
    const first = result.images[0] || {};
    return {
      created: Math.floor(Date.now() / 1000),
      data,
      model,
      backend_model: result.backendModel || '',
      size: first.width && first.height ? `${first.width}x${first.height}` : 'auto',
      output_format: first.mime === 'image/png' ? 'png' : first.mime === 'image/jpeg' ? 'jpeg' : (first.mime || 'png').split('/').pop(),
    };
  }

  // ---------------- 各路由处理 ----------------

  async function handleHealth(req, res) {
    json(res, 200, healthSnapshot(), corsHeaders(req));
  }

  async function handleAdminStatus(req, res) {
    json(res, 200, {
      ...healthSnapshot(),
      config: {
        host: cfg.host,
        port: cfg.port,
        defaultModel: cfg.defaultModel,
        temporaryChat: !!cfg.temporaryChat,
        apiKeyRequired: !!cfg.apiKey,
        maxImagesPerRequest: cfg.maxImagesPerRequest,
        jobTimeoutMs: cfg.jobTimeoutMs,
        allowAllOrigins: !!cfg.allowAllOrigins,
        relayMode: String(cfg.relayMode || 'auto'),
        mock: !!cfg.mock,
      },
      models: MODEL_LIST,
      jobs: queue.recent(20),
    }, corsHeaders(req));
  }

  async function handleAdminSync(req, res) {
    if (req.headers.origin && !isExtensionOrigin(req.headers.origin)) {
      throw new BridgeError(403, '拒绝：/admin/sync 只接受浏览器扩展或无 Origin 的请求', 'forbidden_origin');
    }
    const raw = await readRawBody(req, 256 * 1024);
    let body;
    try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new BridgeError(400, 'JSON 解析失败', 'invalid_json'); }
    if (!body || typeof body !== 'object' || !body.cookies || typeof body.cookies !== 'object') {
      throw new BridgeError(400, '请求体需要包含 cookies 对象（{name: value}）', 'invalid_cookies');
    }
    let saved;
    try {
      saved = cookies.save(body.cookies, { source: body.source || 'extension', authuser: body.authuser });
    } catch (e) {
      throw new BridgeError(400, e.message, 'invalid_cookies');
    }
    // 登录态真的变了才重置客户端；内容没变的重复同步不动引擎
    if (saved.changed) engine.ready = false;
    const st = cookies.status();
    if (saved.changed) log(`[sync] 收到扩展同步：${saved.accepted} 个 cookie（有变化），ready=${st.ready}，缺 ${[...st.missingCritical, ...st.missingRequired].join('、') || '无'}`);
    json(res, 200, {
      ok: true,
      accepted: saved.accepted,
      rejected: saved.rejected,
      ready: st.ready,
      savedAt: st.savedAt,
      savedAtIso: st.savedAtIso,
      missingCritical: st.missingCritical,
      missingRequired: st.missingRequired,
      missingRecommended: st.missingRecommended,
      cookieCount: st.cookieCount,
      fingerprint: st.fingerprint,
    });
  }

  // 扩展长轮询领取“需要在浏览器里代发”的 HTTP 请求
  async function handleRelayNext(req, res, url) {
    if (req.headers.origin && !isExtensionOrigin(req.headers.origin)) {
      throw new BridgeError(403, '拒绝：/admin/relay/next 只接受浏览器扩展的请求', 'forbidden_origin');
    }
    const waitMs = Math.min(25000, Math.max(0, Number(url.searchParams.get('wait')) || 0));
    relay.next(res, waitMs);
  }

  // 扩展回传代发结果
  async function handleRelayResult(req, res) {
    if (req.headers.origin && !isExtensionOrigin(req.headers.origin)) {
      throw new BridgeError(403, '拒绝：/admin/relay/result 只接受浏览器扩展的请求', 'forbidden_origin');
    }
    const raw = await readRawBody(req, 160 * 1024 * 1024);
    let body;
    try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new BridgeError(400, 'JSON 解析失败', 'invalid_json'); }
    const r = relay.resolveResult(body);
    json(res, 200, { ok: true, accepted: !!r.ok, note: r.ok ? '' : String(r.error || '') });
  }

  async function handleModels(req, res) {
    const created = Math.floor(startedAt / 1000);
    json(res, 200, {
      object: 'list',
      data: MODEL_LIST.map((m) => ({
        id: m.id,
        object: 'model',
        created,
        owned_by: m.owned_by,
        type: 'image',
        description: m.description,
      })),
    }, corsHeaders(req));
  }

  async function handleGenerations(req, res) {
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      throw new BridgeError(400, 'prompt 不能为空', 'missing_prompt');
    }
    if (body.prompt.length > 8000) throw new BridgeError(400, 'prompt 过长（上限 8000 字符）', 'prompt_too_long');
    const prompt = body.prompt.trim();
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cfg.defaultModel;
    const n = body.n === undefined ? 1 : Number(body.n);
    if (!Number.isInteger(n) || n < 1 || n > cfg.maxImagesPerRequest) {
      throw new BridgeError(400, `n 必须是 1 到 ${cfg.maxImagesPerRequest} 的整数`, 'invalid_n');
    }
    const responseFormat = body.response_format === undefined ? 'url' : body.response_format;
    if (!['url', 'b64_json'].includes(responseFormat)) {
      throw new BridgeError(400, 'response_format 只支持 url 或 b64_json', 'invalid_response_format');
    }
    const aspectRatio = parseSizeToRatio(body.aspect_ratio || body.ratio || body.size);

    // 兼容：有些客户端把参考图放进 generations 的 image / reference_images 字段
    const refs = [];
    if (body.image) refs.push(...(Array.isArray(body.image) ? body.image : [body.image]));
    if (Array.isArray(body.reference_images)) refs.push(...body.reference_images);
    const tmpFiles = [];
    try {
      if (refs.length > 4) throw new BridgeError(400, '参考图最多 4 张', 'too_many_images');
      const jobId = newId('img');
      for (let i = 0; i < refs.length; i++) {
        const { mime, data } = await readImageInput(refs[i], `image[${i}]`);
        tmpFiles.push(saveTmpImage(cfg, jobId, i, mime, data));
      }
      log(`[api] /v1/images/generations model=${model} n=${n} ratio=${aspectRatio || '-'} format=${responseFormat} refs=${refs.length} prompt=${JSON.stringify(prompt.slice(0, 80))}`);
      const { result } = await runImageJob({
        kind: tmpFiles.length ? 'edit' : 'generation',
        prompt, n, aspectRatio, files: tmpFiles, model, id: jobId,
      });
      json(res, 200, buildImagesPayload(req, result, responseFormat, model, prompt), corsHeaders(req));
    } finally {
      cleanupFiles(tmpFiles);
    }
  }

  async function handleEdits(req, res) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let prompt = '';
    let model = '';
    let n = 1;
    let responseFormat = 'url';
    let sizeRaw = null;
    const collected = []; // {mime, data, name}
    const tmpFiles = [];

    if (ct.startsWith('multipart/form-data')) {
      const raw = await readRawBody(req, 60 * 1024 * 1024);
      let fd;
      try {
        fd = await new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: { 'content-type': req.headers['content-type'] },
          body: raw,
        }).formData();
      } catch (e) {
        throw new BridgeError(400, `multipart 解析失败：${e.message}`, 'invalid_multipart');
      }
      prompt = String(fd.get('prompt') || '').trim();
      model = String(fd.get('model') || '').trim();
      if (fd.get('n') !== null) n = Number(fd.get('n'));
      if (fd.get('response_format') !== null) responseFormat = String(fd.get('response_format'));
      sizeRaw = fd.get('size') || fd.get('aspect_ratio') || null;
      if (fd.get('mask')) {
        // Gemini 网页端不支持局部重绘 mask，这里显式忽略，避免用户误以为生效
        log('[api] /v1/images/edits 收到 mask 字段：Gemini 网页端不支持局部重绘，已忽略 mask');
      }
      const files = [...fd.getAll('image'), ...fd.getAll('image[]'), ...fd.getAll('images')].filter((f) => typeof f === 'object' && f !== null);
      if (!files.length) throw new BridgeError(400, '缺少 image 文件字段（multipart/form-data）', 'missing_image');
      if (files.length > 4) throw new BridgeError(400, '参考图最多 4 张', 'too_many_images');
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const buf = Buffer.from(await f.arrayBuffer());
        if (buf.length > 20 * 1024 * 1024) throw new BridgeError(400, `图片 ${i + 1} 超过 20MB`, 'image_too_large');
        const mime = String(f.type || '').toLowerCase();
        if (mime && !mime.startsWith('image/')) throw new BridgeError(400, `image[${i}] 不是图片（${mime}）`, 'invalid_image');
        collected.push({ mime: mime || 'image/png', data: buf });
      }
    } else if (ct.startsWith('application/json')) {
      const body = await readJsonBody(req, 60 * 1024 * 1024);
      prompt = String(body.prompt || '').trim();
      model = String(body.model || '').trim();
      if (body.n !== undefined) n = Number(body.n);
      if (body.response_format !== undefined) responseFormat = String(body.response_format);
      sizeRaw = body.size || body.aspect_ratio || body.ratio || null;
      let imgs = body.image ?? body.images ?? body.image_url ?? null;
      if (imgs === null) throw new BridgeError(400, '缺少 image 字段（data URL、http(s) 链接或 base64）', 'missing_image');
      if (!Array.isArray(imgs)) imgs = [imgs];
      if (!imgs.length) throw new BridgeError(400, '缺少 image 字段', 'missing_image');
      if (imgs.length > 4) throw new BridgeError(400, '参考图最多 4 张', 'too_many_images');
      for (let i = 0; i < imgs.length; i++) {
        const v = typeof imgs[i] === 'object' && imgs[i] !== null ? (imgs[i].image_url?.url || imgs[i].url || imgs[i].data || '') : imgs[i];
        collected.push(await readImageInput(typeof v === 'string' ? v : '', `image[${i}]`));
      }
    } else {
      throw new BridgeError(415, '/v1/images/edits 需要 multipart/form-data 或 application/json', 'unsupported_media_type');
    }

    if (!prompt) throw new BridgeError(400, 'prompt 不能为空', 'missing_prompt');
    if (prompt.length > 8000) throw new BridgeError(400, 'prompt 过长（上限 8000 字符）', 'prompt_too_long');
    if (!Number.isInteger(n) || n < 1 || n > cfg.maxImagesPerRequest) {
      throw new BridgeError(400, `n 必须是 1 到 ${cfg.maxImagesPerRequest} 的整数`, 'invalid_n');
    }
    if (!['url', 'b64_json'].includes(responseFormat)) throw new BridgeError(400, 'response_format 只支持 url 或 b64_json', 'invalid_response_format');
    const modelName = model || cfg.defaultModel;
    const aspectRatio = parseSizeToRatio(sizeRaw);

    try {
      const jobId = newId('edit');
      for (let i = 0; i < collected.length; i++) {
        tmpFiles.push(saveTmpImage(cfg, jobId, i, collected[i].mime, collected[i].data));
      }
      log(`[api] /v1/images/edits model=${modelName} n=${n} ratio=${aspectRatio || '-'} images=${collected.length} prompt=${JSON.stringify(prompt.slice(0, 80))}`);
      const { result } = await runImageJob({
        kind: 'edit', prompt, n, aspectRatio, files: tmpFiles, model: modelName, id: jobId,
      });
      json(res, 200, buildImagesPayload(req, result, responseFormat, modelName, prompt), corsHeaders(req));
    } finally {
      cleanupFiles(tmpFiles);
    }
  }

  async function handleChatCompletions(req, res) {
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    if (!Array.isArray(body.messages) || !body.messages.length) {
      throw new BridgeError(400, 'messages 不能为空', 'missing_messages');
    }
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cfg.defaultModel;
    // 取最后一条 user 消息
    let msg = null;
    for (let i = body.messages.length - 1; i >= 0; i--) {
      if (body.messages[i]?.role === 'user') { msg = body.messages[i]; break; }
    }
    if (!msg) throw new BridgeError(400, 'messages 里没有 role=user 的消息', 'missing_user_message');

    const texts = [];
    const imageInputs = [];
    if (typeof msg.content === 'string') {
      texts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' || part.type === 'input_text') {
          if (typeof part.text === 'string') texts.push(part.text);
        } else if (part.type === 'image_url') {
          const u = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
          if (u) imageInputs.push(u);
        } else if (part.type === 'input_image') {
          if (part.image_url) imageInputs.push(typeof part.image_url === 'string' ? part.image_url : part.image_url.url);
        }
      }
    }
    const prompt = texts.join('\n').trim();
    if (!prompt) throw new BridgeError(400, '用户消息里没有文本内容', 'missing_prompt');
    if (prompt.length > 8000) throw new BridgeError(400, 'prompt 过长（上限 8000 字符）', 'prompt_too_long');
    if (imageInputs.length > 4) throw new BridgeError(400, '参考图最多 4 张', 'too_many_images');

    const tmpFiles = [];
    const started = Date.now();
    try {
      const jobId = newId('img');
      for (let i = 0; i < imageInputs.length; i++) {
        const { mime, data } = await readImageInput(imageInputs[i], `image[${i}]`);
        tmpFiles.push(saveTmpImage(cfg, jobId, i, mime, data));
      }
      const aspectRatio = parseSizeToRatio(body.aspect_ratio || body.size || null);
      log(`[api] /v1/chat/completions model=${model} images=${tmpFiles.length} stream=${!!body.stream} prompt=${JSON.stringify(prompt.slice(0, 80))}`);
      const { result } = await runImageJob({
        kind: tmpFiles.length ? 'edit' : 'generation',
        prompt, n: 1, aspectRatio, files: tmpFiles, model, id: jobId,
      });
      const base = baseUrlOf(req);
      const parts = result.images.map((im) => {
        const b64 = fs.readFileSync(im.path).toString('base64');
        return `![image](data:${im.mime};base64,${b64})`;
      });
      let content = parts.join('\n\n');
      if (result.text && result.text.trim()) content += `\n\n${result.text.trim()}`;

      const chatId = newId('chatcmpl');
      const created = Math.floor(Date.now() / 1000);
      const usage = {
        prompt_tokens: estimateTokens(prompt),
        completion_tokens: estimateTokens(result.text || ''),
        total_tokens: estimateTokens(prompt) + estimateTokens(result.text || ''),
      };
      const imagesMeta = result.images.map((im) => ({
        url: base + im.urlPath, mime: im.mime, width: im.width, height: im.height, bytes: im.bytes,
      }));

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...corsHeaders(req),
        });
        const chunk = (delta, finish = null) => `data: ${JSON.stringify({
          id: chatId, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        res.write(chunk({ role: 'assistant', content }));
        res.write(chunk({}, 'stop'));
        res.write(`data: ${JSON.stringify({ id: chatId, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      json(res, 200, {
        id: chatId,
        object: 'chat.completion',
        created,
        model,
        backend_model: result.backendModel || '',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
        images: imagesMeta,
        elapsed_ms: Date.now() - started,
      }, corsHeaders(req));
    } finally {
      cleanupFiles(tmpFiles);
    }
  }

  function corsHeaders(req) {
    const origin = req.headers.origin || '';
    if (!origin) return {};
    if (!originAllowed(req, cfg)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }

  function serveStatic(req, res, file, cacheControl = 'no-store') {
    let st;
    try { st = fs.statSync(file); } catch { throw new BridgeError(404, '文件不存在', 'not_found'); }
    if (!st.isFile()) throw new BridgeError(404, '文件不存在', 'not_found');
    res.writeHead(200, {
      'Content-Type': mimeFromExt(file),
      'Content-Length': st.size,
      'Cache-Control': cacheControl,
      ...corsHeaders(req),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // 防 DNS rebinding：只接受本机 Host
    if (!isLoopbackHost(req.headers.host)) {
      json(res, 403, errorBody(403, '只接受来自本机（127.0.0.1 / localhost）的请求', 'forbidden_host', 'invalid_request_error'));
      return;
    }

    if (method === 'OPTIONS') {
      if (!originAllowed(req, cfg, { admin: pathname.startsWith('/admin') })) {
        json(res, 403, errorBody(403, '来源不被允许', 'forbidden_origin', 'invalid_request_error'));
        return;
      }
      res.writeHead(204, { ...corsHeaders(req), 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }

    // 来源检查
    const isApi = pathname.startsWith('/v1/');
    const isAdmin = pathname.startsWith('/admin');
    if (isApi && !originAllowed(req, cfg)) {
      json(res, 403, errorBody(403, '拒绝跨站网页调用本机图片接口。如确需允许，请在 server/config.json 把 allowAllOrigins 设为 true。', 'forbidden_origin', 'invalid_request_error'));
      return;
    }
    if (isAdmin && method !== 'GET' && req.headers.origin && !isExtensionOrigin(req.headers.origin)) {
      json(res, 403, errorBody(403, '管理接口只接受浏览器扩展的请求', 'forbidden_origin', 'invalid_request_error'));
      return;
    }

    // 鉴权（/v1/* 可选 API Key）
    if (isApi && !apiKeyOk(req, cfg, url)) {
      json(res, 401, errorBody(401, 'API Key 无效或缺失（Authorization: Bearer <key>）', 'invalid_api_key', 'authentication_error'), corsHeaders(req));
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStatic(req, res, path.join(cfg.paths.publicDir, 'index.html'));
    }
    if (method === 'GET' && (pathname === '/app.css' || pathname === '/app.js')) {
      return serveStatic(req, res, path.join(cfg.paths.publicDir, pathname === '/app.css' ? 'app.css' : 'app.js'));
    }
    if (method === 'GET' && pathname === '/healthz') return handleHealth(req, res);
    if (method === 'GET' && pathname === '/admin/status') return handleAdminStatus(req, res);
    if (method === 'POST' && pathname === '/admin/sync') return handleAdminSync(req, res);
    if (method === 'GET' && pathname === '/admin/relay/next') return handleRelayNext(req, res, url);
    if (method === 'POST' && pathname === '/admin/relay/result') return handleRelayResult(req, res);
    if (method === 'GET' && pathname === '/v1/models') return handleModels(req, res);
    if (method === 'POST' && pathname === '/v1/images/generations') return handleGenerations(req, res);
    if (method === 'POST' && pathname === '/v1/images/edits') return handleEdits(req, res);
    if (method === 'POST' && pathname === '/v1/chat/completions') return handleChatCompletions(req, res);
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/files/')) {
      const rel = pathname.slice('/files/'.length);
      if (rel.startsWith('images/')) {
        const target = safeJoin(cfg.paths.imagesDir, rel.slice('images/'.length));
        if (!target) throw new BridgeError(400, '非法路径', 'invalid_path');
        return serveStatic(req, res, target, 'public, max-age=3600');
      }
      throw new BridgeError(404, '文件不存在', 'not_found');
    }
    throw new BridgeError(404, `没有这个接口：${method} ${pathname}`, 'not_found');
  }

  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      const err = e instanceof BridgeError ? e : toBridgeError(e);
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      if (err.status >= 500 && !(e instanceof BridgeError)) log(`[error] ${req.method} ${req.url} -> ${err.status} ${err.code}: ${err.message}`);
      json(res, err.status || 500, errorBody(err.status || 500, err.message, err.code, err.type), corsHeaders(req));
    });
  });

  return {
    cfg, cookies, engine, queue, relay, server, log,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, () => {
          server.off('error', reject);
          log(`FanDaiGemini 本地桥 v${VERSION} 已启动：http://${cfg.host}:${cfg.port}（引擎：${engine.name}${cfg.mock ? '，离线自检模式' : ''}）`);
          resolve();
        });
      });
    },
    async stop() {
      try { relay.close(); } catch { /* ignore */ }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}