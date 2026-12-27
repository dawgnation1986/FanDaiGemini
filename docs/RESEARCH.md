# 现成方案调研记录（2026-12-27）

目标：找到「浏览器扩展 + 本地服务」形态的开源项目，把 `https://gemini.google.com/image` 的网页登录态反代成本机 OpenAI 兼容的**图片模型**（`/v1/images/generations`、`/v1/images/edits`），且所有文件只落 D 盘。

## 检索到的候选

| 名称 | 地址 | 形态 | 能力 | 不足 |
| --- | --- | --- | --- | --- |
| gemini-web2api-go | `github.com/zexadev/gemini-web2api-go` | Go 单二进制服务 + 配套 Chrome 扩展 | OpenAI 兼容 `/v1/chat/completions`、`/v1/models`；生图通过 `gemini-image` 模型走 chat 接口；扩展把 cookie 同步到 `/admin/api/cookies/sync` | 没有 `/v1/images/generations`、`/v1/images/edits`，多数绘画客户端无法直接接入；无本机控制台 |
| gemini-web2api | `github.com/Sophomoresty/gemini-web2api` | Python 单文件 | `/v1/chat/completions`、`/v1/responses`、`/v1beta/models`（Gemini CLI 兼容）、工具调用、思考深度、SSE | 定位是文本聊天 API，图片仅作为回复内容出现；无扩展、无独立图片接口 |
| Gemini-API | `github.com/HanaokaYuzu/Gemini-API` | Python 异步库 | 生图/改图/视频/音频、cookie 后台自动刷新、Deep Research、Gems、流式 | 是库不是服务，需自己写 HTTP 层；技术栈（Python）与本机 Node 环境不一致 |
| gemini-web-sdk（Gemini-Reverse） | npm `gemini-web-sdk`（MIT，本次安装 3.0.0） | Node.js 库，Gemini-API 的 Node 移植 | 生图/改图、全尺寸原图 RPC（`GeneratedImage.save({fullSize:true})`）、临时对话、错误分类（AuthError / UsageLimitExceeded / TemporarilyBlocked / ModelInvalid / APIError）、代理、流式 | 是库不是服务；2026-11-20 起 cookie 契约要求同时带 host-only `OSID` 与 `.google.com` 共享 cookie |
| @8-/gemini-web-api | npm | Node.js 库 | 网页聊天封装 | 无图片 API、维护不如前者活跃 |
| gemini-image-mcp | `github.com/sedvis/gemini-image-mcp` | MCP 服务器 | 面向支持 MCP 的客户端生图 | 面向 MCP 客户端，不提供 OpenAI Images API；无法在普通绘画客户端里当模型用 |
| gemini-ui-bridge | `github.com/amandeepintl/gemini-ui-bridge` | 本地桥 | 让本地工具调用网页 Gemini | 非 OpenAI 兼容图片模型形态 |
| auto-chat-cli | 本地端口 17321 + 扩展 | 本地桥 + 浏览器扩展 | 思路与目标最像：扩展采集网页会话供本地程序调用 | 是聊天/自动化工具，不是图片模型 API，需要自写图片接口 |

## 结论

没有开箱即用、同时满足「扩展自动同步登录态 + OpenAI Images API（generations/edits）+ 本地控制台 + 全部落 D 盘」的现成项目。

选型：**`gemini-web-sdk@3.0.0` 做协议内核 + 自写本地桥 `server/` + 自写 MV3 扩展 `extension/`**。

理由：

1. SDK 已实现当前最难的协议部分：带完整 cookie jar（含 host-only `OSID`）的初始化、`StreamGenerate` 请求、从响应里区分真正的生成图、全尺寸原图拉取、临时对话、错误类型分类；且是 MIT 许可、纯 Node、本机已有 Node 24。
2. 本地桥和扩展按需求自由定制：只做「图片模型」一件事，接口对齐 OpenAI Images API，同时兼容 `/v1/chat/completions` 让聊天客户端也能用。
3. cookie 只存在本机 `server/data/cookies.json`，由扩展在浏览器侧读取，不依赖读取 Chrome SQLite（新版 Chrome 的 app-bound 加密跨 profile 无法解密）。

## 已知风险

- Gemini 网页协议随时可能改版，SDK 需要跟进升级；本地桥已把解析/下载类错误映射成明确的错误码与中文提示。
- `temporaryChat: true` 默认开启，若线上临时对话取图异常可改为 `false`。
- 非官方接入存在账号额度与风控限制，仅适合个人自用。