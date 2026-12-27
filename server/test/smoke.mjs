// 离线自检：FANDAI_MOCK 引擎下验证所有接口、校验逻辑与安全边界（不访问 Gemini，不写 C 盘）
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const sandbox = path.join(root, '_tmp', `smoke-${Date.now()}`);
process.env.FANDAI_DATA_DIR = path.join(sandbox, 'data');
process.env.FANDAI_OUTPUT_DIR = path.join(sandbox, 'output');
process.env.FANDAI_TMP_DIR = path.join(sandbox, 'tmp');
process.env.FANDAI_MOCK = '1';

const { createApp } = await import('../src/app.mjs');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const app = createApp({ port: PORT, mock: true });
await app.start();
const base = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
function ok(cond, name, extra = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? ' -> ' + extra : ''}`); }
}
async function req(method, p, { body, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  let payload = body;
  if (body !== undefined && !raw && typeof body !== 'string' && !(body instanceof FormData) && !Buffer.isBuffer(body)) {
    payload = JSON.stringify(body);
    if (!h['Content-Type']) h['Content-Type'] = 'application/json';
  }
  const res = await fetch(base + p, { method, headers: h, body: payload });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers };
}
function rawHttp(method, p, headers) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });
}

const SECRET = 'SUPER_SECRET_PSID_VALUE_9f3a';
const SECRET2 = 'SUPER_SECRET_OSID_VALUE_71c2';

try {
  console.log('\n[1] 基础状态与模型列表');
  let r = await req('GET', '/healthz');
  ok(r.status === 200 && r.data.ok === true && r.data.engine === 'mock', 'GET /healthz 返回 ok 且为 mock 引擎');
  ok(r.data.cookie.ready === false && r.data.cookie.cookieCount === 0, '未同步登录态时 ready=false');

  r = await req('GET', '/v1/models');
  ok(r.status === 200 && r.data.object === 'list' && r.data.data.some((m) => m.id === 'gemini-image'), 'GET /v1/models 列出 gemini-image');
  ok(r.data.data.every((m) => m.type === 'image'), '/v1/models 全部标记为 image 类型');

  console.log('\n[2] 文生图 /v1/images/generations');
  r = await req('POST', '/v1/images/generations', { body: { model: 'gemini-image', prompt: '一只戴宇航员头盔的橘猫', size: '1024x1024' } });
  ok(r.status === 200 && Array.isArray(r.data.data) && r.data.data.length === 1, '默认返回 1 张 url 形式图片', JSON.stringify(r.data).slice(0, 200));
  ok(typeof r.data.data[0].url === 'string' && r.data.data[0].url.startsWith(base + '/files/images/'), 'url 指向本机 /files/images/');
  ok(r.data.size === '1024x1024' && r.data.output_format === 'png', '返回真实尺寸 1024x1024 与 png 格式');
  ok(r.data.data[0].b64_json === undefined, 'url 模式下不返回 b64_json');
  let img = await req('GET', r.data.data[0].url.replace(base, ''));
  ok(img.status === 200 && img.data.subarray(1, 4).toString() === 'PNG', '图片 URL 可下载且内容是 PNG');

  r = await req('POST', '/v1/images/generations', { body: { prompt: '竖版海报', n: 2, size: '1024x1792', response_format: 'b64_json' } });
  ok(r.status === 200 && r.data.data.length === 2, 'n=2 返回 2 张图');
  ok(r.data.data.every((d) => typeof d.b64_json === 'string' && d.b64_json.length > 100 && d.url === undefined), 'b64_json 模式只返回 base64');
  ok(r.data.size === '768x1344', '1024x1792 映射到最接近的 9:16 比例（mock 768x1344）', r.data.size);
  const b1 = Buffer.from(r.data.data[0].b64_json, 'base64');
  ok(b1.subarray(1, 4).toString() === 'PNG', 'b64_json 解码后是 PNG');

  r = await req('POST', '/v1/images/generations', { body: { prompt: '16:9 直接用比例', size: '16:9' } });
  ok(r.status === 200 && r.data.size === '1344x768', 'size 可直接写比例 16:9');

  console.log('\n[3] 参数校验');
  r = await req('POST', '/v1/images/generations', { body: { prompt: '' } });
  ok(r.status === 400 && r.data.error.code === 'missing_prompt', '空 prompt 返回 400 missing_prompt');
  r = await req('POST', '/v1/images/generations', { body: { prompt: 'x', n: 9 } });
  ok(r.status === 400 && r.data.error.code === 'invalid_n', 'n 超限返回 400 invalid_n');
  r = await req('POST', '/v1/images/generations', { body: { prompt: 'x', response_format: 'webp' } });
  ok(r.status === 400 && r.data.error.code === 'invalid_response_format', '非法 response_format 返回 400');
  r = await req('POST', '/v1/images/generations', { body: '{bad json', raw: true, headers: { 'Content-Type': 'application/json' } });
  ok(r.status === 400 && r.data.error.code === 'invalid_json', '非法 JSON 返回 400');
  r = await req('POST', '/v1/unknown', { body: {} });
  ok(r.status === 404 && r.data.error.code === 'not_found', '未知接口返回 404 JSON');

  console.log('\n[4] 改图 /v1/images/edits（multipart 与 JSON）');
  const pngBytes = Buffer.from((await req('POST', '/v1/images/generations', { body: { prompt: '参考图', response_format: 'b64_json' } })).data.data[0].b64_json, 'base64');
  const fd = new FormData();
  fd.append('prompt', '把背景换成雪山日出');
  fd.append('image', new File([pngBytes], 'ref.png', { type: 'image/png' }));
  fd.append('size', '1536x1024');
  r = await req('POST', '/v1/images/edits', { body: fd });
  ok(r.status === 200 && r.data.data.length === 1 && r.data.data[0].url, 'multipart 改图返回图片', JSON.stringify(r.data).slice(0, 200));
  ok(r.data.size === '1152x768', 'multipart size=1536x1024 映射到 3:2（mock 1152x768）', r.data.size);
  ok(fs.readdirSync(path.join(sandbox, 'tmp', 'uploads')).length === 0, '改图完成后临时上传文件已清理');

  r = await req('POST', '/v1/images/edits', { body: { prompt: '把天空换成晚霞', image: 'data:image/png;base64,' + pngBytes.toString('base64') } });
  ok(r.status === 200 && r.data.data[0].url, 'JSON 改图（data URL）返回图片');
  r = await req('POST', '/v1/images/edits', { body: { prompt: '没有图', image: 'not-an-image' } });
  ok(r.status === 400 && r.data.error.code === 'invalid_image', '非法图片输入返回 400 invalid_image');
  r = await req('POST', '/v1/images/edits', { body: 'plain', raw: true, headers: { 'Content-Type': 'text/plain' } });
  ok(r.status === 415, '不支持的 Content-Type 返回 415');

  console.log('\n[5] 对话式生图 /v1/chat/completions');
  r = await req('POST', '/v1/chat/completions', { body: { model: 'gemini-image', messages: [{ role: 'user', content: '画一只柴犬' }] } });
  ok(r.status === 200 && r.data.object === 'chat.completion', '非流式返回 chat.completion');
  ok(r.data.choices[0].message.content.startsWith('![image](data:image/png;base64,'), 'content 是内联 base64 的 Markdown 图片');
  ok(Array.isArray(r.data.images) && r.data.images[0].url.startsWith(base + '/files/images/'), '同时附带本机 url 的 images 元数据');
  r = await req('POST', '/v1/chat/completions', { body: { model: 'gemini-image', stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: '画一只猫' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + pngBytes.toString('base64') } }] }] } });
  const sse = r.data.toString('utf8');
  ok(r.status === 200 && sse.includes('"chat.completion.chunk"') && sse.includes('data: [DONE]') && sse.includes('finish_reason":"stop"'), 'stream=true 返回合法 SSE 分块并以 [DONE] 结束');
  r = await req('POST', '/v1/chat/completions', { body: { messages: [{ role: 'assistant', content: 'hi' }] } });
  ok(r.status === 400 && r.data.error.code === 'missing_user_message', '没有 user 消息返回 400');

  console.log('\n[6] 扩展登录态同步与敏感信息不外泄');
  r = await req('POST', '/admin/sync', { body: { cookies: { foo: 'bar' }, source: 'unit-test' } });
  ok(r.status === 200 && r.data.ok === true && r.data.ready === false && r.data.missingCritical.includes('__Secure-1PSID'), '缺少关键 cookie 时 ready=false 并列出缺项');
  r = await req('POST', '/admin/sync', { body: { cookies: { '__Secure-1PSID': SECRET, OSID: SECRET2, SAPISID: 'sapisid-value', 'bad name': 'x' }, source: 'unit-test', authuser: 0 } });
  ok(r.status === 200 && r.data.ready === true && r.data.rejected.length === 1, '同步完整关键 cookie 后 ready=true，非法项被拒绝');
  ok(!JSON.stringify(r.data).includes(SECRET) && !JSON.stringify(r.data).includes(SECRET2), 'sync 响应不回显 cookie 值');
  r = await req('GET', '/healthz');
  ok(!JSON.stringify(r.data).includes(SECRET), 'healthz 不回显 cookie 值');
  r = await req('GET', '/admin/status');
  ok(!JSON.stringify(r.data).includes(SECRET) && r.data.cookie.present.OSID === true, 'admin/status 只暴露 cookie 是否存在');
  const storeText = fs.readFileSync(path.join(sandbox, 'data', 'cookies.json'), 'utf8');
  const logText = fs.readFileSync(path.join(sandbox, 'data', 'server.log'), 'utf8');
  ok(storeText.includes(SECRET), 'cookies.json 已落盘在 D 盘测试数据目录');
  ok(!logText.includes(SECRET) && !logText.includes(SECRET2), 'server.log 不含 cookie 值');

  console.log('\n[7] 来源与 Host 防护');
  r = await req('POST', '/admin/sync', { body: { cookies: { a: 'b' } }, headers: { Origin: 'https://evil.example' } });
  ok(r.status === 403, '普通网页 Origin 调 /admin/sync 被拒绝（403）');
  r = await req('POST', '/admin/sync', { body: { cookies: { '__Secure-1PSID': SECRET, OSID: SECRET2 } }, headers: { Origin: 'chrome-extension://abcdefghijklmnop' } });
  ok(r.status === 200, '扩展 Origin 调 /admin/sync 被允许');
  r = await req('POST', '/v1/images/generations', { body: { prompt: '跨站测试' }, headers: { Origin: 'https://evil.example' } });
  ok(r.status === 403 && r.data.error.code === 'forbidden_origin', '普通网页 Origin 调 /v1 被拒绝（防 CSRF）');
  r = await req('POST', '/v1/images/generations', { body: { prompt: '本机页面测试' }, headers: { Origin: 'http://localhost:3000' } });
  ok(r.status === 200 && r.headers.get('access-control-allow-origin') === 'http://localhost:3000', '本机 localhost 页面允许调用并返回 CORS 头');
  r = await req('POST', '/v1/images/generations', { body: { prompt: '外部页面测试' }, headers: { Origin: 'https://evil.example' } });
  const opt = await fetch(base + '/v1/images/generations', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  ok(opt.status === 403, '外部页面预检 OPTIONS 被拒绝');
  let raw = await rawHttp('GET', '/healthz', { Host: 'evil.example' });
  ok(raw.status === 403 && raw.body.includes('forbidden_host'), '非本机 Host 被拒绝（防 DNS rebinding）');
  raw = await rawHttp('GET', '/files/images/%2e%2e/%2e%2e/server/config.json', { Host: `127.0.0.1:${PORT}` });
  ok(raw.status === 400 || raw.status === 404, '路径穿越请求被拒绝', String(raw.status));
  raw = await rawHttp('GET', '/files/images/%2e%2e/%2e%2e/server/config.json', { Host: `127.0.0.1:${PORT}`, Origin: 'https://evil.example' });
  ok(!raw.body.includes('defaultModel'), '路径穿越没有泄露文件内容');

  console.log('\n[8] 并发排队');
  const t0 = Date.now();
  const both = await Promise.all([
    req('POST', '/v1/images/generations', { body: { prompt: '并发任务一' } }),
    req('POST', '/v1/images/generations', { body: { prompt: '并发任务二' } }),
  ]);
  ok(both.every((x) => x.status === 200 && x.data.data.length === 1), '两个并发请求都成功返回');
  const st = await req('GET', '/admin/status');
  ok(st.data.queue.totalOk >= 9 && st.data.queue.active === 0 && st.data.queue.pending === 0, '队列统计正确且已清空', JSON.stringify(st.data.queue));
  ok(Array.isArray(st.data.jobs) && st.data.jobs.length >= 5, 'admin/status 返回最近任务列表');

  console.log('\n[9] 控制台页面');
  r = await req('GET', '/');
  ok(r.status === 200 && r.data.toString('utf8').includes('FanDaiGemini 本地图片模型桥'), 'GET / 返回控制台 HTML');

  console.log('\n[10] 扩展页内中继（/admin/relay/* 与 axios 适配器）');
  {
    const { installRelayAdapter } = await import('../src/relay.mjs');
    const { default: axios } = await import('axios');

    r = await req('GET', '/admin/status');
    ok(r.data.relay && r.data.relay.online === false && r.data.relay.jobs === 0, '未连接扩展时 relay.online=false');

    r = await req('GET', '/admin/relay/next?wait=100', { headers: { Origin: 'https://evil.example' } });
    ok(r.status === 403, '普通网页 Origin 调 /admin/relay/next 被拒绝（403）');
    r = await req('POST', '/admin/relay/result', { body: { id: 'x', ok: true }, headers: { Origin: 'https://evil.example' } });
    ok(r.status === 403, '普通网页 Origin 调 /admin/relay/result 被拒绝（403）');
    r = await req('GET', '/admin/relay/next?wait=0');
    ok(r.status === 200 && r.data.job === null, '没有任务时轮询立即返回 {job:null}');

    // 模拟扩展：长轮询领取任务并按 URL 规则回传结果
    const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnop';
    const seenJobs = [];
    let workerStop = false;
    const IMG_BYTES = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    const workerDone = (async () => {
      while (!workerStop) {
        let d;
        try {
          const wr = await fetch(base + '/admin/relay/next?wait=1200', { headers: { Origin: EXT_ORIGIN } });
          d = await wr.json();
        } catch { break; }
        const j = d && d.job;
        if (!j) continue;
        seenJobs.push(j);
        let result;
        if (j.url.endsWith('/app')) {
          result = { id: j.id, ok: true, status: 200, headers: { 'content-type': 'text/html' }, bodyBase64: Buffer.from('<html>"SNlM0e":"tok" "cfb2h":"bl"</html>').toString('base64'), via: 'page' };
        } else if (j.url.includes('StreamGenerate')) {
          result = { id: j.id, ok: true, status: 200, headers: { 'content-type': 'text/plain' }, bodyBase64: Buffer.from('stream-body-数据').toString('base64'), via: 'page' };
        } else if (j.url.includes('googleusercontent.com/img')) {
          result = { id: j.id, ok: true, status: 200, headers: { 'content-type': 'image/png' }, bodyBase64: IMG_BYTES.toString('base64'), via: 'sw' };
        } else if (j.url.includes('/reply-500')) {
          result = { id: j.id, ok: true, status: 500, headers: {}, bodyBase64: Buffer.from('boom').toString('base64'), via: 'page' };
        } else if (j.url.includes('/no-tab')) {
          result = { id: j.id, ok: false, error: 'no_gemini_tab' };
        } else {
          result = { id: j.id, ok: false, error: 'unexpected url ' + j.url };
        }
        await fetch(base + '/admin/relay/result', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: EXT_ORIGIN }, body: JSON.stringify(result) }).catch(() => {});
      }
    })();
    for (let i = 0; i < 40; i++) {
      const s = await req('GET', '/healthz');
      if (s.data.relay.online) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    r = await req('GET', '/healthz');
    ok(r.data.relay.online === true && r.data.relay.lastPollAgoSec <= 2, '扩展轮询后 relay.online=true');

    installRelayAdapter(app.relay, { relayMode: 'extension' });

    // 1) GET：cookie 头不会下发给扩展，业务头照常转发
    let ax = await axios.get('https://gemini.google.com/app', { headers: { Cookie: 'SECRET=1', 'X-Same-Domain': '1', 'x-goog-ext-1-jspb': '[0]' } });
    const lastAppJob = seenJobs.filter((j) => j.url.endsWith('/app')).pop() || {};
    ok(ax.status === 200 && String(ax.data).includes('SNlM0e'), 'axios GET 经中继返回页面 HTML');
    ok(lastAppJob.method === 'GET' && lastAppJob.headers && lastAppJob.headers.cookie === undefined && lastAppJob.headers['x-same-domain'] === '1' && lastAppJob.headers['x-goog-ext-1-jspb'] === '[0]', '转发给扩展的请求不含 Cookie，保留业务请求头');
    ok(!JSON.stringify(lastAppJob).includes('SECRET=1'), '中继任务里不包含 cookie 值');

    // 2) POST 表单 + responseType stream + validateStatus null
    ax = await axios.post('https://gemini.google.com/_/BardChatUi/data/StreamGenerate?hl=en', 'at=tok&f.req=%5B%5D', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, responseType: 'stream', validateStatus: null,
    });
    let streamed = '';
    await new Promise((resolve, reject) => {
      ax.data.on('data', (c) => { streamed += c.toString('utf8'); });
      ax.data.on('end', resolve);
      ax.data.on('error', reject);
    });
    ok(ax.status === 200 && streamed === 'stream-body-数据', 'StreamGenerate 的 POST 表单经中继返回，data 是可用事件读取的流');
    const sgJob = seenJobs.find((j) => j.url.includes('StreamGenerate')) || {};
    ok(sgJob.method === 'POST' && Buffer.from(sgJob.bodyBase64 || '', 'base64').toString('utf8') === 'at=tok&f.req=%5B%5D' && /x-www-form-urlencoded/.test(sgJob.headers['content-type'] || ''), 'POST 表单体完整转发并带 content-type');

    // 3) arraybuffer 下载（图片域名）
    ax = await axios.get('https://lh3.googleusercontent.com/img', { responseType: 'arraybuffer' });
    ok(Buffer.isBuffer(ax.data) && Buffer.compare(ax.data, IMG_BYTES) === 0 && ax.headers['content-type'] === 'image/png', '图片按 arraybuffer 经中继下载，字节一致');

    // 4) 非 2xx 行为：validateStatus null 放行，默认拒绝并带 response
    ax = await axios.get('https://gemini.google.com/reply-500', { validateStatus: null });
    ok(ax.status === 500 && ax.data === 'boom', 'validateStatus:null 时 500 也正常返回给 SDK');
    let threw = null;
    try { await axios.get('https://gemini.google.com/reply-500'); } catch (e) { threw = e; }
    ok(threw && threw.response && threw.response.status === 500 && threw.code === 'ERR_BAD_RESPONSE', '默认校验下 500 抛出 AxiosError 并带 response.status');

    // 5) 扩展报告没有 Gemini 标签页
    threw = null;
    try { await axios.get('https://gemini.google.com/no-tab'); } catch (e) { threw = e; }
    ok(threw && threw.code === 'ERR_RELAY_NO_TAB', '没有 gemini 标签页时抛出 ERR_RELAY_NO_TAB');

    // 6) 扩展离线（extension 模式）快速失败
    workerStop = true;
    await workerDone;
    app.relay.lastPollAt = Date.now() - 60000;
    threw = null;
    try { await axios.get('https://gemini.google.com/app'); } catch (e) { threw = e; }
    ok(threw && threw.code === 'ERR_RELAY_OFFLINE', '扩展离线且 relayMode=extension 时抛出 ERR_RELAY_OFFLINE');
    r = await req('GET', '/admin/status');
    ok(r.data.relay.ok >= 3 && r.data.relay.failed >= 1 && r.data.relay.online === false, '中继统计正确（ok/failed/online）', JSON.stringify(r.data.relay));
    ok(!JSON.stringify(r.data).includes('SECRET=1'), '中继统计与状态不回显任何 cookie 或请求体');
  }

  console.log(`\n结果：通过 ${passed} 项，失败 ${failed} 项，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s（并发段）`);
} catch (e) {
  failed++;
  console.error('测试异常：', e);
} finally {
  await app.stop();
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(failed ? 1 : 0);