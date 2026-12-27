// Gemini 登录态存储：只由本机浏览器扩展推送到 127.0.0.1，落盘在 D:\FanDaiGemini\server\data\cookies.json
// 任何日志、接口响应都不回显 cookie 值。
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic, shortHash, nowIso } from './util.mjs';

// 必须项：缺了无法以登录态调用 Gemini RPC
export const CRITICAL_COOKIES = ['__Secure-1PSID'];
// 2026-11-20 起必需：gemini.google.com 的 host-only OSID
export const REQUIRED_COOKIES = ['OSID'];
// 建议项：用于次级绑定与自动续期
export const RECOMMENDED_COOKIES = ['__Secure-1PSIDTS', 'SAPISID', 'APISID', 'LSID', 'HSID', 'SSID', 'SID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID'];

const NAME_RE = /^[A-Za-z0-9_\-.]+$/;
const MAX_COOKIES = 80;
const MAX_VALUE_LEN = 8192;

export class CookieStore {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.file = path.join(cfg.paths.dataDir, 'cookies.json');
    this.version = 0;
    this.state = { cookies: {}, savedAt: 0, source: '', authuser: 0, syncCount: 0 };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.cookies && typeof raw.cookies === 'object') {
        this.state = {
          cookies: raw.cookies,
          savedAt: Number(raw.savedAt) || 0,
          source: String(raw.source || ''),
          authuser: Number(raw.authuser) || 0,
          syncCount: Number(raw.syncCount) || 0,
        };
        this.version = 1;
      }
    } catch (e) {
      this.log(`[cookies] 读取 ${this.file} 失败：${e.message}`);
    }
  }

  // 返回 {accepted, rejected: string[]}
  save(input, meta = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('cookies 必须是 {name: value} 形式的对象');
    }
    const clean = {};
    const rejected = [];
    let count = 0;
    for (const [name, value] of Object.entries(input)) {
      if (name.startsWith('__diag')) continue; // 诊断类临时字段不入库
      if (count >= MAX_COOKIES) { rejected.push(`${name}(超出数量上限)`); continue; }
      if (!NAME_RE.test(name) || name.length > 80) { rejected.push(`${String(name).slice(0, 20)}(名称非法)`); continue; }
      if (typeof value !== 'string' || value.length > MAX_VALUE_LEN) { rejected.push(`${name}(值非法)`); continue; }
      if (/[\r\n\0]/.test(value)) { rejected.push(`${name}(含控制字符)`); continue; }
      clean[name] = value;
      count++;
    }
    const authuser = Number.isInteger(meta.authuser) ? meta.authuser : 0;
    const prev = this.state.cookies;
    const same = Object.keys(clean).length === Object.keys(prev).length
      && Object.keys(clean).every((k) => prev[k] === clean[k]);
    this.state = {
      cookies: clean,
      savedAt: Date.now(),
      source: String(meta.source || '').slice(0, 40),
      authuser: authuser || 0,
      syncCount: this.state.syncCount + 1,
    };
    writeFileAtomic(this.file, JSON.stringify({ ...this.state, savedAtIso: nowIso() }, null, 2));
    // 只有 cookie 集合实际发生变化才递增版本号，避免扩展重复同步导致引擎反复重建
    if (!same || this.version === 0) this.version++;
    return { accepted: Object.keys(clean).length, rejected, changed: !same };
  }

  get hasLogin() {
    return !!this.state.cookies[CRITICAL_COOKIES[0]];
  }

  status() {
    const c = this.state.cookies;
    const has = (name) => typeof c[name] === 'string' && c[name].length > 0;
    const missingCritical = CRITICAL_COOKIES.filter((n) => !has(n));
    const missingRequired = REQUIRED_COOKIES.filter((n) => !has(n));
    const missingRecommended = RECOMMENDED_COOKIES.filter((n) => !has(n));
    const savedAt = this.state.savedAt;
    const ageHours = savedAt ? (Date.now() - savedAt) / 3600000 : null;
    const stale = ageHours === null ? true : ageHours > this.cfg.cookieStaleHours;
    return {
      ready: missingCritical.length === 0 && missingRequired.length === 0,
      hasLogin: this.hasLogin,
      savedAt: savedAt || null,
      savedAtIso: savedAt ? new Date(savedAt).toISOString() : null,
      ageMinutes: ageHours === null ? null : Math.round(ageHours * 60),
      stale,
      staleHours: this.cfg.cookieStaleHours,
      syncCount: this.state.syncCount,
      cookieCount: Object.keys(c).length,
      authuser: this.state.authuser || 0,
      source: this.state.source || '',
      // 只暴露“有没有”，永远不暴露值
      present: Object.fromEntries([...CRITICAL_COOKIES, ...REQUIRED_COOKIES, ...RECOMMENDED_COOKIES].map((n) => [n, has(n)])),
      missingCritical,
      missingRequired,
      missingRecommended,
      fingerprint: Object.keys(c).length ? shortHash(Object.entries(c).sort().map(([k, v]) => `${k}=${v}`).join(';')) : '',
    };
  }

  // 给 SDK 用的纯 {name: value} 拷贝
  toSdkCookies() {
    return { ...this.state.cookies };
  }
}