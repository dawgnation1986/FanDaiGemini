// 通用小工具：HTTP 读取、ID、图片头解析、路径安全检查
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class BridgeError extends Error {
  constructor(status, message, code = 'bridge_error', type = 'invalid_request_error') {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

export function json(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function errorBody(status, message, code, type) {
  return { error: { message, type: type || (status >= 500 ? 'server_error' : 'invalid_request_error'), param: null, code: code || 'error' } };
}

export function readRawBody(req, limitBytes = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new BridgeError(413, `请求体超过上限 ${Math.round(limitBytes / 1024 / 1024)}MB`, 'payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (e) => reject(new BridgeError(400, `读取请求体失败：${e.message}`, 'bad_request')));
  });
}

export async function readJsonBody(req, limitBytes) {
  const raw = await readRawBody(req, limitBytes);
  if (!raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BridgeError(400, 'JSON 请求体必须是一个对象', 'invalid_json');
    }
    return parsed;
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError(400, `JSON 解析失败：${e.message}`, 'invalid_json');
  }
}

export function newId(prefix = 'id') {
  const d = new Date();
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${prefix}-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

export function dateFolder(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function shortHash(s, n = 10) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, n);
}

// 解析 data URL 或纯 base64
export function decodeDataUrl(input) {
  if (typeof input !== 'string') return null;
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(input);
  if (!m) return null;
  const mime = (m[1] || 'application/octet-stream').toLowerCase();
  const isB64 = !!m[2];
  const data = isB64 ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  return { mime, data };
}

export function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  return '.bin';
}

export function mimeFromExt(file) {
  const e = path.extname(file).toLowerCase();
  switch (e) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.json': return 'application/json; charset=utf-8';
    case '.html': return 'text/html; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.js': return 'text/javascript; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    default: return 'application/octet-stream';
  }
}

// 读取 PNG / JPEG / WebP / GIF 文件头，拿到真实宽高与 MIME
export function imageInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { mime: 'application/octet-stream', ext: '.bin', width: 0, height: 0 };
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.slice(0, 6).toString('ascii') === 'GIF89a' || buf.slice(0, 6).toString('ascii') === 'GIF87a') {
    return { mime: 'image/gif', ext: '.gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.slice(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      return { mime: 'image/webp', ext: '.webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { mime: 'image/webp', ext: '.webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { mime: 'image/webp', ext: '.webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSOF && i + 9 < buf.length) {
        return { mime: 'image/jpeg', ext: '.jpg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
    return { mime: 'image/jpeg', ext: '.jpg', width: 0, height: 0 };
  }
  return { mime: 'application/octet-stream', ext: '.bin', width: 0, height: 0 };
}

// 防路径穿越：把相对路径安全地拼到 root 下，越界返回 null
export function safeJoin(root, rel) {
  const decoded = decodeURIComponent(rel).replace(/\\/g, '/');
  if (decoded.includes('\0')) return null;
  const target = path.resolve(root, '.' + path.sep + decoded.replace(/^\/+/, ''));
  const rootWithSep = path.resolve(root) + path.sep;
  if (target !== path.resolve(root) && !target.startsWith(rootWithSep)) return null;
  return target;
}

export function nowIso() {
  return new Date().toISOString();
}

export function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// 根据宽高算最接近的 Gemini 支持比例
const GEMINI_RATIOS = [
  ['1:1', 1], ['2:3', 2 / 3], ['3:2', 3 / 2], ['3:4', 3 / 4], ['4:3', 4 / 3],
  ['4:5', 4 / 5], ['5:4', 5 / 4], ['9:16', 9 / 16], ['16:9', 16 / 9], ['21:9', 21 / 9],
];
export function nearestAspectRatio(width, height) {
  if (!width || !height) return null;
  const target = Math.log(width / height);
  let best = null;
  let bestDiff = Infinity;
  for (const [name, v] of GEMINI_RATIOS) {
    const diff = Math.abs(Math.log(v) - target);
    if (diff < bestDiff) { bestDiff = diff; best = name; }
  }
  return best;
}

export function parseSizeToRatio(size) {
  if (!size || typeof size !== 'string') return null;
  const s = size.trim().toLowerCase();
  if (s === 'auto' || s === '') return null;
  // 直接给比例，如 "16:9" / "3:4"
  let m = /^(\d{1,2})\s*[:/]\s*(\d{1,2})$/.exec(s);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    return w > 0 && h > 0 ? nearestAspectRatio(w, h) : null;
  }
  m = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/.exec(s);
  if (m) return nearestAspectRatio(Number(m[1]), Number(m[2]));
  return null;
}