// FanDaiGemini 配置加载：默认值 -> server/config.json -> 环境变量覆盖
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SERVER_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(SERVER_DIR, '..');
export const VERSION = '1.0.0';

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  // 可选：给 /v1/* 加一层 Bearer 鉴权；留空表示本机免密（默认只接受无 Origin 或本机来源的请求）
  apiKey: '',
  // 默认模型别名；/v1/models 会列出全部别名
  defaultModel: 'gemini-image',
  // 是否使用 Gemini 的“临时对话”来生图（不写入账号的聊天记录）。默认开启。
  temporaryChat: true,
  // 单次生图任务超时（毫秒）
  jobTimeoutMs: 240000,
  // 单次请求最多生成几张（OpenAI 的 n 参数上限）
  maxImagesPerRequest: 4,
  // 扩展多久没同步 cookie 就提示“登录态可能已过期”（小时）
  cookieStaleHours: 24,
  // 可选：HTTP 代理，例如 http://127.0.0.1:7897；留空时沿用 HTTPS_PROXY / HTTP_PROXY 环境变量
  proxy: '',
  // 允许任意网页 Origin 调用 /v1/*（默认关闭，防止别的网站借你的登录态生图）
  allowAllOrigins: false,
  // 请求发送方式：
  //   extension = 必须由 Edge 扩展在已登录的 gemini.google.com 标签页内代发（不把 cookie 拿到浏览器外用，可绕过 DBSC 设备绑定）
  //   auto      = 扩展在线就走扩展中继，离线则退回 Node 直接请求
  //   off       = 始终 Node 直接请求
  relayMode: 'auto',
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadConfig(overrides = {}) {
  const cfg = { ...DEFAULTS };

  const file = process.env.FANDAI_CONFIG || path.join(SERVER_DIR, 'config.json');
  if (fs.existsSync(file)) {
    try {
      Object.assign(cfg, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      console.error(`[config] 解析 ${file} 失败，使用默认配置：${e.message}`);
    }
  }

  if (process.env.FANDAI_HOST) cfg.host = process.env.FANDAI_HOST;
  if (process.env.FANDAI_PORT) cfg.port = Number(process.env.FANDAI_PORT);
  if (process.env.FANDAI_API_KEY !== undefined) cfg.apiKey = process.env.FANDAI_API_KEY;
  if (process.env.FANDAI_MODEL) cfg.defaultModel = process.env.FANDAI_MODEL;
  if (process.env.FANDAI_TEMPORARY !== undefined) cfg.temporaryChat = /^(1|true|yes|on)$/i.test(process.env.FANDAI_TEMPORARY);
  if (process.env.FANDAI_TIMEOUT_MS) cfg.jobTimeoutMs = Number(process.env.FANDAI_TIMEOUT_MS);
  if (process.env.FANDAI_MOCK === '1') cfg.mock = true;
  if (process.env.FANDAI_RELAY_MODE) cfg.relayMode = process.env.FANDAI_RELAY_MODE;

  Object.assign(cfg, overrides);

  cfg.port = Number(cfg.port) || 8787;
  cfg.host = String(cfg.host || '127.0.0.1');
  cfg.jobTimeoutMs = Math.max(10000, Number(cfg.jobTimeoutMs) || 240000);
  cfg.maxImagesPerRequest = Math.min(8, Math.max(1, Number(cfg.maxImagesPerRequest) || 4));

  const dataDir = process.env.FANDAI_DATA_DIR || path.join(SERVER_DIR, 'data');
  const outputDir = process.env.FANDAI_OUTPUT_DIR || path.join(ROOT_DIR, 'output');
  const tmpDir = process.env.FANDAI_TMP_DIR || path.join(ROOT_DIR, '_tmp');

  cfg.paths = {
    dataDir: ensureDir(dataDir),
    outputDir: ensureDir(outputDir),
    imagesDir: ensureDir(path.join(outputDir, 'images')),
    tmpDir: ensureDir(tmpDir),
    publicDir: path.join(SERVER_DIR, 'public'),
  };

  return cfg;
}