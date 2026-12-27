# FanDaiGemini 现状记录（2026-12-27）

项目已经端到端跑通：从控制台/接口发起生图，请求经 Edge 扩展在已登录的 Gemini 标签页里代发，图片落盘到 `output/images/`。

## 实测记录

| 时间 | 请求 | 结果 |
| --- | --- | --- |
| 21:54:17 | 「一只戴着宇航员头盔的橘猫，扁平插画风格，柔和配色」 | 21:54:45 完成，1 张，用时 27.9s，162,428 字节 JPG |
| 21:55:54 | 「生成一个灭霸」 | 21:56:15 返回 422，Gemini 原文：由于涉及第三方内容提供商的权益，我目前无法生成你请求的图片。请修改提示，然后重试 |

产出文件：`output/images/2026-12-27/20261227135437_d869d09202_img-20261227-215417-f6d4b880-1.jpg`

第二条是内容策略拒绝（第三方 IP），不是链路故障，不用当 bug 修。

跑完这两次后的 `/healthz`：

- `relay.online = true`，`jobs = 8 / ok = 8 / failed = 0 / timeouts = 0`
- cookie 16 个，`ready = true`；缺 4 个 recommended（APISID、LSID、HSID、SID），不影响——请求由浏览器自己带 cookie
- 离线自检 `server/test/smoke.mjs`：66 项通过，0 项失败

## 截图里那个 422 是怎么回事

截图时（21:49）跑的还是旧链路，服务端用 Node 直接带着 cookie 去请求 Google，被 Google 当成了游客。

证据：

1. 当时运行的 server 是 21:48:33 启动的旧进程，`/healthz` 里没有 `relay` 字段。
2. 用当时的 `cookies.json` 在 Node 里只读探针访问 `gemini.google.com/app`：返回 200，但 `S06Grb` 为空、`SNlM0e` 不存在（游客页）；`myaccount.google.com` 302 跳到 `accounts.google.com/ServiceLogin`。Google 不认浏览器外这套 cookie。
3. SDK 的 `init()` 只校验 `cfb2h`、`fdrfje`、`language` 三个字段，游客页里也有，所以不报错，日志还打印"客户端初始化成功"——这是假阳性。此时 `accessToken` 为 null，生图请求里 `at` 是空字符串，Gemini 按游客回复"您登录了吗？我可以搜索图片，但目前似乎无法为您创建任何图片"。
4. `start-gemini-edge.bat` 关 DBSC 的尝试没起作用（独立配置重新登录后 Node 侧仍被当游客），所以后来换成了页内中继。

## 现在的链路

```
客户端 / 控制台
  → 127.0.0.1:8787 (/v1/images/generations 等)
  → JobQueue（串行）
  → GeminiEngine → gemini-web-sdk
  → relay.mjs 的 axios 适配器（接管所有发往 Google 的请求）
  → RelayHub 队列 → 扩展长轮询 /admin/relay/next
  → gemini.google.com：chrome.scripting.executeScript 注入已登录标签页，页面内 fetch
     其他 Google 域（图片下载、上传、www）：扩展后台 fetch，失败再退回页面内 fetch
  → 扩展 POST /admin/relay/result 回传
```

`server/config.json` 里 `relayMode` 是 `extension`：扩展不在线直接返回 503 `gemini_relay_offline`，没有 Gemini 标签页返回 409 `gemini_tab_required`，不会再悄悄退回 Node 直连。

## 使用前提

1. 平时用的 Edge 里加载 `D:\FanDaiGemini\extension`（改过扩展代码要在 `edge://extensions` 点重新加载）。
2. 保持一个已登录的 `gemini.google.com` 标签页开着。
3. `start-server.bat` 在跑；控制台 `http://127.0.0.1:8787/`。

快速验证：

```powershell
curl.exe -s http://127.0.0.1:8787/v1/images/generations -H "Content-Type: application/json" -d "{\"model\":\"gemini-image\",\"prompt\":\"一只戴宇航员头盔的橘猫\",\"size\":\"1024x1024\"}"
```

## 后续说明

- README 已按中继方案对齐：故障排查、验证进度、离线自检 66 项都已更新；`start-gemini-edge.bat` 仅作备用保留。
- 排查遗留的临时脚本（`probe-app.mjs`、`inspect-profile-cookies.mjs`、`cookies-copy.sqlite`）已删除。
- 整个项目仍不写 C 盘：`TEMP/TMP/NODE_COMPILE_CACHE/NPM_CONFIG_CACHE` 都指向 `_tmp`。
