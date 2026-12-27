# FanDaiGemini：把 Gemini 图片网页反代成本机 OpenAI 兼容图片模型

> 版本 1.0.0　|　全部代码、依赖、缓存、输出都在 `D:\FanDaiGemini`，不写 C 盘

## 一句话结论

调研后**没有找到「装个扩展 / 跑一个程序，就能把 gemini.google.com/image 的登录态直接暴露成 `/v1/images/generations` 本地模型」的现成开源项目**：最接近的 `zexadev/gemini-web2api-go` 只把生图挂在 `/v1/chat/completions` 的 `gemini-image` 模型上，没有 OpenAI Images API，而且扩展只负责同步 cookie。

所以本项目采用 **「复用开源生图协议内核 + 自制本地桥 + 自制浏览器扩展」** 的路线：

- 内核：npm 包 `gemini-web-sdk@3.0.0`（Gemini-Reverse，MIT），负责和 `gemini.google.com` 网页协议通信（初始化、发消息、解析生成图、拉全尺寸原图）；
- 本地桥：`server/`，Node.js 零框架手写 HTTP 服务，默认监听 `127.0.0.1:8787`，对外提供 **OpenAI 兼容的** `/v1/models`、`/v1/images/generations`、`/v1/images/edits`、`/v1/chat/completions`，并带一个本机控制台；
- 浏览器扩展：`extension/`，Chrome/Edge Manifest V3，干两件事：一是定时把浏览器里登录 Gemini 后的 cookie（含 `gemini.google.com` 专属的 host-only `OSID`）同步到本机桥；二是**页内中继**——服务端需要和 Gemini 通信时，把 HTTP 请求交给扩展，由扩展在已登录的 `gemini.google.com` 标签页里用浏览器自己的登录态发出（这样不用把 cookie 搬到浏览器外面用，Google 的设备绑定会话 DBSC 也不会把它当成未登录）。

一句话用法：**Edge 登录着 Gemini（保持一个 gemini.google.com 标签页开着）+ 扩展在跑 + 本地桥在跑**，任何客户端把 Base URL 设成 `http://127.0.0.1:8787/v1`、模型填 `gemini-image`，就能像调 OpenAI 图片模型一样出图。

## 调研对比（为什么不用现成的）

| 项目 | 形态 | 生图能力 | OpenAI Images API | 结论 |
| --- | --- | --- | --- | --- |
| `zexadev/gemini-web2api-go` | Go 单文件 + 配套 cookie 同步扩展 | 有，走 `/v1/chat/completions` 的 `gemini-image` 模型 | 无 `/v1/images/*` | 最接近，但接口形态不对，且无界面 |
| `Sophomoresty/gemini-web2api` | Python 单文件 | 以聊天为主（`/v1/chat/completions`、`/v1/responses`、`/v1beta`） | 无 | 不满足图片模型形态 |
| `HanaokaYuzu/Gemini-API` | Python 逆向库 | 支持生图/改图/视频/音频 | 是库不是服务 | 语言栈不符，需自写一层 |
| npm `gemini-web-sdk`（Gemini-Reverse） | Node.js 逆向库 | 生图、改图、全尺寸原图、临时对话、错误分类 | 是库不是服务 | **被本项目选作生图内核** |
| `sedvis/gemini-image-mcp` / `amandeepintl/gemini-ui-bridge` / `auto-chat-cli` | MCP / 本地桥 + 扩展 | 各有侧重 | 无标准图片 API | 思路相近，无法直接当模型用 |

详细调研记录见 [docs/RESEARCH.md](docs/RESEARCH.md)。

## 架构与数据流

```
┌────────────────────── Edge（你平时用的那个，已登录 Gemini）──────────────┐
│  gemini.google.com 标签页（保持打开）                                    │
│    ▲ chrome.scripting 注入函数，在页面里 fetch（带页面自己的登录态/DBSC 证明）│
│  extension/（MV3）background.js                                         │
│    · POST /admin/sync  { cookies }        每分钟 / cookie 变化防抖 1.5s   │
│    · GET  /admin/relay/next?wait=20000    长轮询领取“代发请求”            │
│    · POST /admin/relay/result             回传状态码 / 响应头 / 响应体     │
└────────┼─────────────────────────────────────────────────────────────────┘
         ▼
┌──────────────────── 本机 127.0.0.1:8787（server/）────────────────────┐
│  /v1/images/generations | /v1/images/edits | /v1/chat/completions    │
│        │ 串行任务队列 JobQueue（一次只跑一个真实生图任务）           │
│        ▼                                                             │
│  GeminiEngine → gemini-web-sdk → axios 适配器（src/relay.mjs）       │
│    · relayMode=extension：所有发往 Google 的请求都经扩展中继代发      │
│    · gemini.google.com 由页面内 fetch；图片下载 / 上传 / www 由扩展后台 │
│    → GeneratedImage.save(fullSize:true) → 落盘 output/images/日期/   │
│  MockEngine（离线自检用，不访问网络）                                │
│  控制台 /  （状态、中继在线状态、最近任务）                          │
└──────────────────────────────────────────────────────────────────────┘
```

## 目录结构

```
D:\FanDaiGemini
├─ install.bat                 安装服务端依赖（npm 缓存指向 _tmp）
├─ start-server.bat            启动本地桥（可加参数 mock 走离线引擎）
├─ start-gemini-edge.bat       备用：启动独立 Edge 窗口（已不再需要，页内中继方案无需它）
├─ extension\                  浏览器扩展（MV3，未打包，直接加载目录）
│   ├─ manifest.json
│   ├─ background.js           cookie 收集与同步、状态徽标
│   ├─ popup.html / .css / .js 扩展弹窗
│   └─ icons\
├─ server\
│   ├─ server.mjs              入口
│   ├─ config.json             配置文件
│   ├─ src\config.mjs          默认值 + 配置文件 + 环境变量
│   ├─ src\cookies.mjs         CookieStore（落盘、校验关键 cookie、只给状态不回显值）
│   ├─ src\engine.mjs          GeminiEngine（真实）、MockEngine（离线）
│   ├─ src\relay.mjs           页内中继队列 RelayHub + axios 适配器（把 SDK 请求改道扩展）
│   ├─ src\jobs.mjs            串行任务队列与历史
│   ├─ src\app.mjs             路由、CORS/Origin/Host 校验、OpenAI 响应拼装
│   ├─ src\util.mjs            错误类型、图片头解析、尺寸比例换算等
│   ├─ public\index.html       本机控制台（侧边栏：概览 / 生图 / 改图 / 接入文档 / 任务记录 / 状态与配置）
│   ├─ public\app.css          控制台样式（扁平化、三态主题，无内联样式）
│   ├─ public\app.js           控制台交互（路由、轮询、生图/改图、一键复制）
│   ├─ test\smoke.mjs          离线自检（66 项，含中继链路）
│   └─ data\                   运行时生成：cookies.json、server.log
├─ output\images\YYYY-MM-DD\   生成图片落盘位置
├─ _tmp\                       所有临时文件 / npm 缓存 / 上传中转（可整个删除）
└─ docs\
    ├─ API.md                  接口文档
    ├─ RESEARCH.md             现成项目调研记录
    └─ screenshots\            界面截图
```

## 快速开始（Edge）

环境要求：Windows 10/11，Node.js 18+（本机使用 `D:\node\node.exe` v24），Microsoft Edge 116+。

### 为什么不能把 cookie 直接给 Node 用（DBSC）

2026 年起 Google 登录启用了 **设备绑定会话（DBSC，Device Bound Session Credentials）**：Edge 会把 Google 登录与这台电脑的 TPM 硬件密钥绑定，浏览器之外的进程（本项目的 Node 服务）即使拿到完整 cookie 也会被 Google 当作「未登录」——表现为 Gemini 回复「您登录了吗？……也有可能您所在的地区尚未开通图片创建功能」。实测在独立的 Edge 配置目录里用 `--disable-features=...` 重新登录，Edge 也没有真正解除绑定。

所以本项目不把 cookie 拿到浏览器外面用：生图时 SDK 发出的每个发往 Google 的 HTTP 请求都由 `src/relay.mjs` 交给扩展代发（`server/config.json` 的 `relayMode` 默认在项目配置里是 `extension`）：
- `gemini.google.com` 的请求（初始化取 token、StreamGenerate 生图、batchexecute 取全尺寸原图）→ 注入到已打开的 Gemini 标签页里用页面自己的登录态 `fetch`；
- 图片下载（`googleusercontent.com`）、上传（`content-push.googleapis.com`）、`www.google.com` → 扩展后台 `fetch`（有主机权限），失败再退回页面内 `fetch`。

### 步骤（用你平时的 Edge 即可，不需要重新登录）

1. **启动本地桥**：双击 `start-server.bat`（看到 `FanDaiGemini 本地桥 v1.0.0 已启动：http://127.0.0.1:8787`，窗口保持打开；关闭即停止服务）。不想留窗口时也可以让我在后台启动。依赖已在 `server\node_modules`，需要重装时双击 `install.bat`（缓存固定在 `D:\FanDaiGemini\_tmp\npm-cache`）。
2. **在平时用的 Edge 里加载扩展**：`edge://extensions` → 打开「开发人员模式」→「加载解压缩的扩展」→ 选 `D:\FanDaiGemini\extension`。之后改过扩展代码，在这一页对它点「重新加载」即可。
3. **保持一个已登录的 `gemini.google.com` 标签页开着**（建议固定成标签页）：生图请求从这个页面里发出。标签页关掉时接口会返回 409 `gemini_tab_required`。
4. 第一次用不需要手动同步 cookie；若在控制台看到「登录态未就绪」，点一下扩展图标的「立即同步」。
5. **试一张图**（在控制台点「生成」，或命令行）：

```powershell
curl.exe -s http://127.0.0.1:8787/v1/images/generations `
  -H "Content-Type: application/json" `
  -d "{\"model\":\"gemini-image\",\"prompt\":\"一只戴宇航员头盔的橘猫，电影感打光\",\"size\":\"1024x1024\"}"
```

返回 `data[0].url` 指向本机 `http://127.0.0.1:8787/files/images/...`，图片本体同时保存在 `D:\FanDaiGemini\output\images\YYYY-MM-DD\`。控制台和 `/healthz` 里的 `relay.online` 表示扩展中继是否在线。

### 界面截图

![Edge 扩展弹窗（尚未登录 Gemini 时的状态）](docs/screenshots/extension-popup.png)

![本机控制台](docs/screenshots/local-dashboard.png)

> 截图是控制台概览页（已登录状态）：左侧边栏切换六个视图，顶栏显示中继 / 引擎 / 登录态。

## 接入客户端

所有兼容 OpenAI 的客户端都按下面两项填写：

| 配置项 | 值 |
| --- | --- |
| Base URL / API Host | `http://127.0.0.1:8787/v1` |
| API Key | 任意非空字符串（`config.json` 里 `apiKey` 为空时本机免密） |
| 模型 | `gemini-image`（默认） |

- **Cherry Studio**：设置 → 模型服务 → 添加「OpenAI」类型 → API 地址填上面的 Base URL，添加模型 `gemini-image`，类型选图片；在「绘画」里选该模型。
- **Chatbox / LobeChat / Open WebUI / NextChat**：同样新增 OpenAI 兼容提供方，Base URL 加 `/v1`，模型填 `gemini-image`；这类聊天客户端走 `/v1/chat/completions`，模型回复内容里会内联 `![image](data:image/png;base64,...)` 的图片。
- **OpenAI 官方 SDK**：`client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="sk-local")`，然后 `client.images.generate(model="gemini-image", prompt=...)` 或 `client.images.edit(...)`。完整参数和 Python / Node / curl 示例见 [docs/API.md](docs/API.md)。
- **仅监听本机的服务**：默认只接受无 `Origin`（curl、SDK、本地程序）或本机 / 扩展来源；若某个网页版前端（如部署在局域网或浏览器的 WebUI）需要直接跨域调用，把 `allowAllOrigins` 改为 `true`（会带来任何网页都能借你登录态生图的风险，建议同时设置 `apiKey`）。

## 接口一览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /healthz` | 健康检查：引擎是否就绪、cookie 状态（只报缺失项与指纹）、队列情况 |
| `GET /admin/status` | 控制台数据：配置、模型列表、最近 20 条任务 |
| `POST /admin/sync` | 扩展专用：同步 cookie，仅接受扩展 Origin 或无 Origin 的请求 |
| `GET /v1/models` | OpenAI 风格模型列表（5 个别名都走同一个 Gemini 网页生图） |
| `POST /v1/images/generations` | 文生图 / 带参考图生图。参数：`prompt`（必填）、`model`、`n`（1–4）、`size` 或 `aspect_ratio`、`response_format`（`url` 默认 / `b64_json`）、可选 `image` / `reference_images` |
| `POST /v1/images/edits` | 改图。支持 `multipart/form-data`（`image` 1–4 张、`prompt`、`size`、`response_format`、`n`）和 JSON（`image` 为 data URL / http 链接 / base64）；`mask` 字段会被忽略 |
| `POST /v1/chat/completions` | 聊天式生图，支持 `stream: true`（SSE），图片以内联 Markdown data URL 返回；最后一条 user 消息可带 `image_url` 参考图 |
| `GET /files/images/...` | 访问已生成的图片 |
| `GET /` | 本机控制台 |

失败时返回 OpenAI 风格错误体：`{"error":{"message","type","param","code"}}`。常见 `code`：`gemini_auth_required`（401，缺少或失效的 Gemini 登录态）、`image_generation_refused`（422，Gemini 没返回图片，通常是内容策略或账号不支持）、`image_download_failed`（502）、`missing_prompt` / `invalid_n` / `too_many_images`（400）、`forbidden_origin`（403）。

## 配置项（`server/config.json`）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 监听地址。只给本机用不要改；改成 `0.0.0.0` 前务必设置 `apiKey` |
| `port` | `8787` | 监听端口，被占用可换 |
| `apiKey` | 空 | 设置后 `/v1/*` 需要 `Authorization: Bearer <key>`（或 `x-api-key`、`?key=`） |
| `defaultModel` | `gemini-image` | 请求未带 `model` 时使用的名字 |
| `temporaryChat` | `true` | 用 Gemini 的「临时对话」生图，不污染账号聊天记录。如果线上发现临时对话里出图异常，改为 `false`（任务结束会自动删会话） |
| `jobTimeoutMs` | `240000` | 单个生图任务超时（毫秒） |
| `maxImagesPerRequest` | `4` | `n` 上限（1–8） |
| `cookieStaleHours` | `24` | 扩展超过这么久没同步就提示登录态可能过期 |
| `proxy` | 空 | HTTP 代理，如 `http://127.0.0.1:7897`；留空时沿用 `HTTPS_PROXY` / `HTTP_PROXY` |
| `allowAllOrigins` | `false` | 允许任意网页 Origin 调用 `/v1/*` |
| `relayMode` | `auto`（项目 `config.json` 里是 `extension`） | `extension`：请求必须由 Edge 扩展在已登录的 Gemini 标签页内代发；`auto`：扩展在线走中继，离线退回 Node 直连；`off`：始终 Node 直连 |

环境变量覆盖（便于临时排查）：`FANDAI_PORT`、`FANDAI_HOST`、`FANDAI_API_KEY`、`FANDAI_MODEL`、`FANDAI_TEMPORARY`、`FANDAI_TIMEOUT_MS`、`FANDAI_RELAY_MODE`、`FANDAI_MOCK=1`、`FANDAI_CONFIG`（配置文件路径）、`FANDAI_DATA_DIR` / `FANDAI_OUTPUT_DIR` / `FANDAI_TMP_DIR`。

## 工作原理要点

- **扩展代发（`src/relay.mjs`）**：`GeminiEngine` 创建时把 axios 默认适配器换成中继适配器；SDK 发往 Google 的每个请求（`/app` 取 token、`StreamGenerate`、`batchexecute`、上传、下载）被打包成任务放进 `RelayHub`，扩展用 `GET /admin/relay/next?wait=20000` 长轮询领取、在浏览器里真正发出后 `POST /admin/relay/result` 回传（状态码、响应头、base64 响应体）。cookie 头不下发（由浏览器自己附带），响应体按 SDK 期望还原成字符串 / `Buffer` / `Readable` 流。
- **中继错误码**：扩展没连上 → 503 `gemini_relay_offline`；没有打开的 gemini.google.com 标签页 → 409 `gemini_tab_required`；扩展回传超时 → 504；扩展执行失败 → 502 `gemini_relay_failed`。
- **cookie 收集**：`background.js` 合并两类 cookie：`.google.com` 共享域下的（`__Secure-1PSID`、`__Secure-1PSIDTS`、`SAPISID`、`APISID`、`LSID`、`HSID`、`SSID`、`SID`、`__Secure-3PSID` 等）以及 `gemini.google.com` 这个 host-only 的 `OSID`（Gemini 网页协议必需）。所以**扩展需要安装在登录 Gemini 的同一个浏览器**。
- **cookie 轮换**：`__Secure-1PSIDTS` 会几分钟变一次，`chrome.cookies.onChanged` 触发防抖同步，加上每分钟闹钟兜底，本地桥始终持有最新值；登录态每次同步都会重置 SDK 客户端，下一次生图自动重新初始化。
- **不落 C 盘**：服务端所有路径都基于项目根目录：数据 `server/data`，输出 `output/images`，临时 `_tmp`；`start-server.bat` / `install.bat` 把 `TEMP`、`TMP`、`NPM_CONFIG_CACHE` 都指向 `_tmp`。
- **串行队列**：真实引擎同时只跑一个生图任务（Gemini 网页对并发敏感），其余请求排队并受 `jobTimeoutMs` 限制；mock 引擎可并发 4。
- **提示词拼装**：文生图前缀「请生成图片：」，改图前缀「基于我上传的图片，」，并按 `size` 换算出最接近的 Gemini 比例，在末尾追加「（输出画面比例：X）」。
- **取图**：SDK 先用全尺寸 RPC 取原图，失败则退回 `=s2048-rj` 尺寸；落盘前按内容去重、按文件头修正扩展名，宽高和 mime 从图片头解析。
- **安全**：只接受 Host 为 `127.0.0.1 / localhost / ::1` 的请求（防 DNS rebinding）；带 Origin 的请求必须来自本机或扩展；`/admin/sync` 只收扩展；cookie 接口永不回显 cookie 值，只返回是否存在和 10 位指纹；`/files/` 做路径穿越校验；上传中转图用完即删。
- **额度与限制错误**：SDK 的 `AuthError` 映射为 401，`UsageLimitExceeded`、`TemporarilyBlocked` 映射为 429，`ModelInvalid` 映射为 502，`APIError` 映射为 502，超时映射为 504；下载图片被 401/403 拒绝会提示登录态失效。

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 生图返回 409 `gemini_tab_required` | Edge 里没有打开 gemini.google.com 标签页。打开并登录 `https://gemini.google.com/image`，保持标签页不要关（建议固定） |
| 生图返回 503 `gemini_relay_offline` | 扩展中继没连上：确认 Edge 开着、`edge://extensions` 里扩展已启用（刚才更新过代码要在这页点一次「重新加载」）、本地桥在跑 |
| 生图返回 422，Gemini 回复「您登录了吗？……也有可能您所在的地区尚未开通图片创建功能」 | 只有在 `relayMode` 被改成 `off` 或 `auto` 且中继离线（Node 直接拿 cookie 去请求，被 Google 设备绑定会话 DBSC 当成未登录）时才会出现。把 `relayMode` 设回 `extension`，并让 Edge 保持运行、扩展在线 |
| 生图返回 401 `gemini_auth_required`，提示缺少 `__Secure-1PSID` / `OSID` | 扩展还没同步到登录态。确认扩展装在专用 Edge 窗口里，且已打开过 `https://gemini.google.com/image`；点扩展弹窗的「立即同步」。若浏览器登录已过期，重新登录 Google |
| 生图返回 401，提示下载被 HTTP 403 拒绝 | cookie 存在但已失效（例如你在浏览器退出登录而扩展未感知）。在浏览器重新登录 Gemini，扩展会自动同步 |
| 扩展弹窗显示「服务未启动 / 连接失败」 | 先运行 `start-server.bat`；若改过端口，在弹窗「高级设置」里同步修改服务地址 |
| 端口 8787 被占用 | 改 `server/config.json` 的 `port`，同步改扩展高级设置里的服务地址后，在 `edge://extensions`（Chrome 为 `chrome://extensions`）里点该扩展的「重新加载」按钮 |
| 双击 `install.bat` / `start-server.bat` 闪退或报 `'XXX' 不是内部或外部命令` | 批处理里含中文，请保持原文件的 GBK 编码和 CRLF 换行；不要用记事本改完后另存为 UTF-8。重新覆盖这两个 bat 即可 |
| 生图返回 422 `image_generation_refused` | Gemini 文本回复拒绝了请求（内容策略）或该账号当前没有生图能力；看返回 message 里摘录的 Gemini 原文。也可把 `temporaryChat` 设为 `false` 再试 |
| 返回 429 | 账号额度用尽或被临时限流，等一段时间或换账号（扩展弹窗「高级设置」里切换 `authuser` 账号序号） |
| 网页前端跨域调用报 `forbidden_origin` | 在 `server/config.json` 设 `allowAllOrigins: true` 并配置 `apiKey`，重启本地桥 |
| 所有请求超时 | 检查网络能否直连 Google；需要代理时填 `proxy` 或设置 `HTTPS_PROXY` 后重启 |
| Google 改了网页协议，SDK 报解析/字段类错误 | 升级内核：`cd server && npm install gemini-web-sdk@latest`，或关注 SDK 仓库更新 |

日志位置：`D:\FanDaiGemini\server\data\server.log`；控制台 `http://127.0.0.1:8787/` 可查看最近任务的成功/失败原因。

## 离线自检

不依赖网络和 Google 账号，验证路由、参数校验、mock 生图/改图、SSE、cookie 脱敏、Origin/Host 防护、路径穿越、并发队列和控制台：

```powershell
cd D:\FanDaiGemini\server
$env:TEMP='D:\FanDaiGemini\_tmp'; $env:TMP='D:\FanDaiGemini\_tmp'
& D:\node\node.exe test\smoke.mjs
```

当前结果：66 项通过、0 项失败（含中继队列、任务下发/回传、axios 适配器的流与 arraybuffer 还原、无标签页/离线的错误码、Origin 防护）。也可以用 `start-server.bat mock` 以 mock 引擎启动服务，配合任意客户端联调界面。

## 验证进度说明

- 离线自检 66 项全部通过（mock 引擎），其中 17 项覆盖扩展页内中继。
- 扩展在 Chrome 148 中通过 `Extensions.loadUnpacked` 成功加载，并在测试浏览器里自动/手动同步 cookie；注入测试 cookie 后弹窗正确显示「已同步 / 已就绪」，控制台显示登录态就绪。
- 扩展也在 Edge 159.0.4402.78 中加载成功（`Edg/159`，扩展 ID 与 Chrome 一致），弹窗正常渲染并连上本地服务；弹窗宽度已从 372px 调到 360px，避免 Edge 的经典滚动条占位导致横向滚动条。
- 用无效 cookie 调用真实引擎：SDK 能走完初始化与发送请求，直到下载生成图时被 Google 拒绝（HTTP 403），本地桥返回 401 并提示登录态失效，符合预期。
- DBSC 排查记录：用你平时 Edge 里已登录的账号，cookie 同步成功（ready=true）但 Node 直接请求返回 422「您登录了吗」。排查确认是 Google 设备绑定会话（DBSC）导致：Edge 默认配置 `Default\Network\Device Bound Sessions` 存在，同一份 cookie 在全新 Edge 配置里打开 gemini.google.com 也是未登录；在独立配置目录加 `--disable-features=EnableBoundSessionCredentials,DeviceBoundSessions` 重新登录后，Node 拿这份 cookie 仍然被当成未登录。因此改为**页内中继**（不把 cookie 拿到浏览器外用）。
- 端到端实测：2026-12-27 21:54 在平时用的 Edge（无需重新登录）中，用页面内中继调用 `/v1/images/generations`（提示词「一只戴着宇航员头盔的橘猫，扁平插画风格，柔和配色」）成功出图，用时 27.9 秒，返回 864x1152 JPEG（162 KB），落盘在 `output\images\2026-12-27\`。

## 已知限制与合规提示

- 这是对 Gemini 网页端协议的**非官方逆向接入**，不是 Google 官方 API；Gemini 网页改版后可能随时失效，只能等内核 SDK 更新或调整参数。
- 一个请求实际由你账号当前可用的 Gemini 网页图片模型完成；`gemini-image`、`nano-banana`、`nano-banana-pro`、`gemini-3-pro-image`、`gemini-2.5-flash-image` 都只是**别名**，不会切换到不同的后端。
- 不支持 `mask` 局部重绘（字段会被忽略）；参考图最多 4 张，每张不超过 20MB；比例只支持 `1:1、2:3、3:2、3:4、4:3、4:5、5:4、9:16、16:9、21:9`，`size` 会自动取最接近的比例，最终像素由 Gemini 决定。
- 生成图片会落盘在 `output\images`，不会自动清理；`_tmp\uploads` 的上传中转图在请求结束时删除。
- 仅供个人自用和小范围内部使用；请遵守 Google 服务条款，不要在公开服务中共享你的账号登录态，注意账号风控与额度限制。

## 致谢

- [Gemini-Reverse / `gemini-web-sdk`](https://www.npmjs.com/package/gemini-web-sdk)（MIT）：网页协议与生图内核
- [HanaokaYuzu/Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)、[zexadev/gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)、[Sophomoresty/gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)：思路参考与调研对象