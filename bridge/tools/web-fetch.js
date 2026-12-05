// web_fetch：只读网页抓取，带 SSRF 防护（协议/端口/IP/重定向逐跳校验 + DNS 固定）。
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { fail } from './common.js';

const DEFAULT_PORTS = new Set([80, 443, 8080, 8443]);

function ipv4ToInt(ip) {
  const p = ip.split('.').map((x) => Number(x));
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inV4(ip, base, bits) {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

function last32ToV4(low) {
  const parts = low.split(':');
  const tail = parts[parts.length - 1];
  if (net.isIP(tail) === 4) return tail;
  const b = parseInt(tail, 16);
  const a = parseInt(parts[parts.length - 2] || '0', 16);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return `${(a >> 8) & 255}.${a & 255}.${(b >> 8) & 255}.${b & 255}`;
}

function embeddedV4FromV6(ip) {
  const low = ip.toLowerCase();
  // ::ffff:a.b.c.d / ::a.b.c.d / 64:ff9b::a.b.c.d / 2002:xxxx:xxxx::
  if (low.startsWith('::ffff:') || low.startsWith('::')) {
    const tail = low.split(':').pop();
    if (net.isIP(tail) === 4) return tail;
    return last32ToV4(low);
  }
  if (low.startsWith('64:ff9b::')) {
    return last32ToV4(low);
  }
  if (low.startsWith('2002:')) {
    const parts = low.split(':');
    if (parts.length >= 3) {
      const a = parseInt(parts[1], 16);
      const b = parseInt(parts[2], 16);
      if (Number.isFinite(a) && Number.isFinite(b)) return `${(a >> 8) & 255}.${a & 255}.${(b >> 8) & 255}.${b & 255}`;
    }
  }
  if (low.startsWith('2001:0:')) return '1.1.1.1'; // Teredo：整体拒绝，返回一个私网外地址让上层阻断
  return null;
}

export function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIP(ip) === 4) {
    return (
      inV4(ip, '0.0.0.0', 8) ||
      inV4(ip, '10.0.0.0', 8) ||
      inV4(ip, '100.64.0.0', 10) ||
      inV4(ip, '127.0.0.0', 8) ||
      inV4(ip, '169.254.0.0', 16) ||
      inV4(ip, '172.16.0.0', 12) ||
      inV4(ip, '192.0.0.0', 24) ||
      inV4(ip, '192.0.2.0', 24) ||
      inV4(ip, '192.168.0.0', 16) ||
      inV4(ip, '198.18.0.0', 15) ||
      inV4(ip, '198.51.100.0', 24) ||
      inV4(ip, '203.0.113.0', 24) ||
      inV4(ip, '224.0.0.0', 4) ||
      inV4(ip, '240.0.0.0', 4) ||
      ip === '255.255.255.255'
    );
  }
  if (net.isIP(ip) === 6) {
    const low = ip.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('fc') || low.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(low)) return true;
    if (low.startsWith('ff')) return true;
    if (low.startsWith('2001:db8')) return true;
    if (low.startsWith('100::')) return true;
    if (low.startsWith('2001:0:')) return true;
    if (low.startsWith('64:ff9b:1:')) return true;
    const v4 = embeddedV4FromV6(low);
    if (v4 && isPrivateIp(v4)) return true;
    return false;
  }
  return true;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function htmlToText(html) {
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleM ? decodeEntities(titleM[1]).trim().slice(0, 200) : '';
  const body = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(body).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text };
}

async function requestOnce(urlObj, { timeoutMs, maxBytes, signal }) {
  const host = urlObj.hostname;
  const port = Number(urlObj.port) || (urlObj.protocol === 'https:' ? 443 : 80);
  const addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) fail('WEB_FETCH_FAILED', `无法解析域名：${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) fail('SSRF_BLOCKED', `目标解析到私网/保留地址：${a.address}`);
  }
  const pinned = addrs[0].address;
  const mod = urlObj.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: urlObj.protocol,
        hostname: host,
        port,
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'GET',
        headers: {
          Host: urlObj.host,
          'User-Agent': 'yuanbao-local-agent/4.0',
          Accept: 'text/html,text/plain,application/json,application/xml,text/markdown',
        },
        lookup: (_h, _o, cb) => cb(null, pinned, net.isIP(pinned) === 6 ? 6 : 4),
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          resolve({ redirect: res.headers.location, status });
          return;
        }
        const len = Number(res.headers['content-length'] || 0);
        if (len > maxBytes) {
          res.destroy();
          reject(Object.assign(new Error(`响应过大（${len} 字节）`), { code: 'WEB_FETCH_FAILED' }));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) {
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          resolve({
            status,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
            truncated: size >= maxBytes,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => reject(err.code ? err : Object.assign(err, { code: 'WEB_FETCH_FAILED' })));
    if (signal) {
      if (signal.aborted) return req.destroy(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      signal.addEventListener('abort', () => req.destroy(Object.assign(new Error('已取消'), { code: 'ABORTED' })), { once: true });
    }
    req.end();
  });
}

export const webFetch = {
  name: 'web_fetch',
  risk: 'read',
  description: '抓取公开网页并转为文本；拒绝私网/localhost/非白名单端口。',
  digestHint: '抓取网页正文（只读）',
  capabilities: { net: true },
  params: { url: 'string', max_chars: 'number?', timeout_ms: 'number?' },
  schema: {
    url: { type: 'string', required: true },
    max_chars: { type: 'number', required: false, min: 100, max: 16000 },
    timeout_ms: { type: 'number', required: false, min: 1000, max: 60000 },
  },
  async run(args, ctx) {
    const webCfg = ctx.cfg?.web || {};
    if (webCfg.enabled === false) fail('MODE_DENIED', 'web_fetch 已在配置中禁用');
    let urlObj;
    try {
      urlObj = new URL(String(args.url || ''));
    } catch {
      fail('BAD_ARGS', 'url 不合法');
    }
    if (!['http:', 'https:'].includes(urlObj.protocol)) fail('SSRF_BLOCKED', '只允许 http/https');
    if (urlObj.username || urlObj.password) fail('SSRF_BLOCKED', 'URL 不允许带凭据');
    const port = Number(urlObj.port) || (urlObj.protocol === 'https:' ? 443 : 80);
    const allowedPorts = new Set(webCfg.allowedPorts || [...DEFAULT_PORTS]);
    if (!allowedPorts.has(port)) fail('SSRF_BLOCKED', `端口不在白名单：${port}`);
    const allow = Array.isArray(webCfg.domainAllowlist) ? webCfg.domainAllowlist.filter(Boolean) : [];
    if (allow.length) {
      const h = urlObj.hostname.toLowerCase();
      if (!allow.some((d) => h === d || h.endsWith(`.${d}`))) fail('SSRF_BLOCKED', `域名不在白名单：${h}`);
    }
    const maxBytes = Math.min(Math.max(Number(webCfg.maxBytes) || 2097152, 1024), 4 * 1024 * 1024);
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || webCfg.timeoutMs || 20000, 1000), 60000);
    let current = urlObj;
    let last;
    for (let hop = 0; hop <= (webCfg.maxRedirects ?? 3); hop++) {
      last = await requestOnce(current, { timeoutMs, maxBytes, signal: ctx.signal });
      if (!last.redirect) break;
      if (hop === (webCfg.maxRedirects ?? 3)) fail('WEB_FETCH_FAILED', '重定向次数过多');
      try {
        current = new URL(last.redirect, current);
      } catch {
        fail('WEB_FETCH_FAILED', '重定向 URL 不合法');
      }
      if (!['http:', 'https:'].includes(current.protocol)) fail('SSRF_BLOCKED', '重定向到非 http(s)');
      if (current.username || current.password) fail('SSRF_BLOCKED', '重定向 URL 带凭据');
      const p = Number(current.port) || (current.protocol === 'https:' ? 443 : 80);
      if (!allowedPorts.has(p)) fail('SSRF_BLOCKED', `重定向端口不在白名单：${p}`);
    }
    const ctype = String(last.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const allowed = new Set(['text/html', 'text/plain', 'application/json', 'application/xml', 'text/markdown', 'text/xml']);
    if (ctype && !allowed.has(ctype)) fail('BAD_CONTENT_TYPE', `不支持的内容类型：${ctype}`);
    const raw = last.buffer.toString('utf8');
    const isHtml = ctype === 'text/html' || /<html[\s>]/i.test(raw);
    const parsed = isHtml ? htmlToText(raw) : { title: '', text: raw };
    const maxChars = Math.min(Math.max(Number(args.max_chars) || 6000, 100), 16000);
    const text = parsed.text.slice(0, maxChars);
    return {
      url: urlObj.toString(),
      final_url: current.toString(),
      status: last.status,
      title: parsed.title,
      text,
      truncated: last.truncated || parsed.text.length > maxChars,
      bytes: last.buffer.length,
      content_type: ctype || 'application/octet-stream',
    };
  },
};
