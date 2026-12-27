# FanDaiGemini 接口文档

Base URL：`http://127.0.0.1:8787`（OpenAI SDK 里填 `http://127.0.0.1:8787/v1`）

鉴权：`server/config.json` 的 `apiKey` 为空时免密；设置后 `/v1/*` 需要 `Authorization: Bearer <apiKey>`，也接受 `x-api-key: <apiKey>` 或查询参数 `?key=<apiKey>`。

通用约定：

- 请求体 `Content-Type: application/json`（`/v1/images/edits` 还支持 `multipart/form-data`）。
- 出错时 HTTP 状态码非 2xx，响应体固定为：

```json
{"error":{"message":"人类可读的说明","type":"authentication_error","param":null,"code":"gemini_auth_required"}}
```

- 生成图片同时落盘到 `D:\FanDaiGemini\output\images\YYYY-MM-DD\<id>-<序号>.<ext>`。

## 1. GET /healthz

返回服务与登录态概况（不返回任何 cookie 值）。

```json
{
  "ok": true,
  "name": "FanDaiGemini",
  "version": "1.0.0",
  "mock": false,
  "engine": "gemini-web",
  "connected": false,
  "cookie": {
    "ready": true,
    "hasLogin": true,
    "savedAt": 1798380829000,
    "savedAtIso": "2026-12-27T13:13:49.000Z",
    "ageMinutes": 1,
    "stale": false,
    "staleHours": 24,
    "syncCount": 2,
    "cookieCount": 5,
    "authuser": 0,
    "source": "chrome-extension",
    "present": { "__Secure-1PSID": true, "OSID": true, "__Secure-1PSIDTS": true, "SAPISID": true },
    "missingCritical": [],
    "missingRequired": [],
    "missingRecommended": [],
    "fingerprint": "ad774b9623"
  },
  "queue": { "active": 0, "pending": 0, "concurrency": 1, "totalOk": 1, "totalFailed": 0 },
  "uptimeSec": 42,
  "time": "2026-12-27T13:13:52.000Z"
}
```

- `cookie.ready`：关键 cookie（`__Secure-1PSID`）与必需 cookie（`OSID`）都已同步。
- `connected`：真实引擎已经用当前登录态成功初始化过；同步新 cookie 后会重置为 `false`，下次生图自动重新初始化。

## 2. POST /admin/sync（扩展专用）

只接受扩展 Origin（`chrome-extension://` 等）或无 Origin 的请求，网页 Origin 会得到 403 `forbidden_origin`。

请求：

```json
{
  "cookies": { "__Secure-1PSID": "...", "OSID": "...", "__Secure-1PSIDTS": "...", "SAPISID": "..." },
  "authuser": 0,
  "source": "chrome-extension"
}
```

响应：`{ "ok": true, "accepted": 5, "rejected": 0, "ready": true, "savedAt": 1798..., "savedAtIso": "...", "missingCritical": [], "missingRequired": [], "missingRecommended": [], "cookieCount": 5, "fingerprint": "ad774b9623" }`

cookie 存于 `server/data/cookies.json`（仅本机，仅服务端读取）。

## 3. GET /v1/models

```json
{
  "object": "list",
  "data": [
    { "id": "gemini-image", "object": "model", "created": 1798380000, "owned_by": "google-web", "type": "image", "description": "默认。Gemini 网页端图片生成（由账号当前可用的图片模型出图）" },
    { "id": "nano-banana", "...": "别名，同 gemini-image" },
    { "id": "nano-banana-pro", "...": "别名" },
    { "id": "gemini-3-pro-image", "...": "别名" },
    { "id": "gemini-2.5-flash-image", "...": "别名" }
  ]
}
```

所有模型别名都路由到同一个 Gemini 网页生图，不会切换到不同的后端模型。

## 4. POST /v1/images/generations

请求参数：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 提示词，1–8000 字符 |
| `model` | string | 否 | 默认 `gemini-image`；任意非空字符串都会被接受 |
| `n` | integer | 否 | 1 到 `maxImagesPerRequest`（默认 4）；`n>1` 时分多轮独立生成 |
| `size` | string | 否 | 如 `1024x1024`、`1536x1024`、`1024x1536`、`1024x1792`；换算为最接近的 Gemini 比例 |
| `aspect_ratio` / `ratio` | string | 否 | 直接指定比例，优先于 `size`；支持 `1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9` |
| `response_format` | string | 否 | `url`（默认，返回 `http://127.0.0.1:8787/files/images/...`）或 `b64_json` |
| `image` / `reference_images` | string \| string[] | 否 | 参考图（data URL、http(s) 链接或纯 base64），最多 4 张；带了参考图就按「改图」处理 |

响应（200）：

```json
{
  "created": 1798380123,
  "data": [
    { "revised_prompt": "一只戴着宇航头盔的橘猫，电影感打光", "url": "http://127.0.0.1:8787/files/images/2026-12-27/img-xxxx-1.png" }
  ],
  "model": "gemini-image",
  "backend_model": "",
  "size": "1024x1024",
  "output_format": "png"
}
```

`response_format` 为 `b64_json` 时，每项是 `{ "revised_prompt", "b64_json" }`。`size` 是服务端从实际图片文件头解析出的宽高，`output_format` 为 `png` / `jpeg` / `webp`。

curl 示例（PowerShell 用 `curl.exe`）：

```powershell
curl.exe -s http://127.0.0.1:8787/v1/images/generations `
  -H "Content-Type: application/json" `
  -d "{\"model\":\"gemini-image\",\"prompt\":\"雨夜霓虹街道上的机械猫，赛博朋克风格\",\"size\":\"1024x1792\",\"response_format\":\"b64_json\"}"
```

## 5. POST /v1/images/edits

两种请求方式。

### multipart/form-data

| 字段 | 说明 |
| --- | --- |
| `image`（或 `image[]`、`images`） | 1–4 个图片文件，单张 ≤ 20MB |
| `prompt` | 必填 |
| `model` / `n` / `size` / `aspect_ratio` / `response_format` | 同 generations |
| `mask` | 收到会忽略并记日志：Gemini 网页端不支持局部重绘 |

```powershell
curl.exe -s http://127.0.0.1:8787/v1/images/edits `
  -F "model=gemini-image" `
  -F "prompt=把背景换成雪山日落" `
  -F "size=1024x1024" `
  -F "image=@D:\FanDaiGemini\output\images\2026-12-27\img-xxxx-1.png"
```

### application/json

```json
{
  "model": "gemini-image",
  "prompt": "把这张图改成水彩画风格",
  "image": "data:image/png;base64,iVBORw0KGgo...",
  "size": "1024x1024"
}
```

`image` / `images` / `image_url` 可以是单个字符串或数组，元素可以是 data URL、http(s) 链接、纯 base64，或 `{ "image_url": { "url": "..." } }` / `{ "url": "..." }` 对象。响应结构同 generations。

## 6. POST /v1/chat/completions

给只能聊天的 OpenAI 兼容客户端用：把最后一次 user 消息当成提示词去生图，结果以内联 Markdown 图片返回。

请求字段：`model`、`messages`（必填）、`stream`（可选）、`size` / `aspect_ratio`（可选）。`messages` 里最后一条 `role=user` 的 `content` 可以是字符串，也可以是数组：`{type:"text",text:"..."}` 与 `{type:"image_url", image_url:{url:"data:..."}}`（最多 4 张参考图）。

非流式响应：

```json
{
  "id": "chatcmpl-xxxx",
  "object": "chat.completion",
  "created": 1798380200,
  "model": "gemini-image",
  "backend_model": "",
  "choices": [
    { "index": 0, "message": { "role": "assistant", "content": "![image](data:image/png;base64,iVBORw0KGgo...)\n\n（Gemini 附带的文字说明，如有）" }, "finish_reason": "stop" }
  ],
  "usage": { "prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20 },
  "images": [ { "url": "http://127.0.0.1:8787/files/images/2026-12-27/img-xxxx-1.png", "mime": "image/png", "width": 1024, "height": 1024, "bytes": 1523456 } ],
  "elapsed_ms": 18500
}
```

`stream: true` 时返回 `text/event-stream`：先发一条包含完整 `content` 的 `chat.completion.chunk`，再发 `finish_reason: "stop"` 的空增量、带 `usage` 的空 choices 块，最后 `data: [DONE]`。图片本身要等生成完才出现，所以是「一次性」而不是逐字流。

`usage` 是按字符数估算的近似值。

## 7. GET /files/images/<日期>/<文件名>

返回已落盘的图片，`Cache-Control: public, max-age=3600`，支持 `HEAD`。做了路径穿越校验，只允许访问 `output/images` 内的文件。

## 8. GET / 与 GET /admin/status

`/` 是本机控制台（侧边栏切换：概览 / 生图 / 改图 / 接入文档 / 任务记录 / 状态与配置；样式与脚本在 `/app.css`、`/app.js`，状态每 4 秒刷新）。接入文档页带一键复制：Base URL、curl / Python / Node / chat 示例，以及整段可复制给 AI 编程助手的接入提示词。`/admin/status` 返回控制台使用的 JSON：`/healthz` 字段 + `config` + `models` + `jobs`（最近 20 条，含状态、耗时、错误信息、图片访问路径）。

## 错误码表

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `missing_prompt` / `prompt_too_long` / `invalid_n` / `invalid_response_format` / `invalid_image` / `missing_image` / `too_many_images` / `image_too_large` / `invalid_multipart` / `invalid_json` | 请求参数问题 |
| 401 | `gemini_auth_required` | 未同步登录态，或 cookie 已失效（Gemini 初始化失败，或下载产物时被 401/403 拒绝） |
| 401 | `invalid_api_key` | 配置了 `apiKey` 但请求没带或带错 |
| 403 | `forbidden_host` | Host 不是本机（防 DNS rebinding） |
| 403 | `forbidden_origin` | 被网页跨域调用，或非扩展调用 `/admin/*` |
| 404 | `not_found` | 没有该接口 / 文件 |
| 422 | `image_generation_refused` | Gemini 没有返回图片（内容策略拒绝、账号不支持、回复里没有图片） |
| 429 | `gemini_quota_exceeded` / `gemini_temporarily_blocked` | 账号生图额度用尽、被临时限制 |
| 500 | `internal_error` | 未预期的错误 |
| 502 | `image_download_failed` / `upstream_error` / `gemini_model_invalid` | 图片下载失败、Gemini 上游返回错误或模型不可用 |
| 504 | `job_timeout` / `upstream_timeout` | 任务超过 `jobTimeoutMs`，或上游请求超时 |

## OpenAI SDK 示例

Python：

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="sk-local")

r = client.images.generate(
    model="gemini-image",
    prompt="一杯放在木桌上的拿铁，清晨窗边光线，浅景深",
    size="1024x1024",
    n=1,
)
print(r.data[0].url)

with open(r"D:\FanDaiGemini\output\images\2026-12-27\img-xxxx-1.png", "rb") as f:
    r2 = client.images.edit(
        model="gemini-image",
        image=f,
        prompt="把背景换成雪山日落",
        size="1024x1024",
    )
print(r2.data[0].url)
```

Node.js：

```js
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://127.0.0.1:8787/v1', apiKey: 'sk-local' });
const r = await client.images.generate({ model: 'gemini-image', prompt: '一只橘猫宇航员', size: '1024x1024' });
console.log(r.data[0].url);
```

注意：`client.images.edit` 对 `size` 的合法值有客户端侧校验时，可以直接用 `fetch` 按第 5 节传任意合法 `size` 或 `aspect_ratio`。