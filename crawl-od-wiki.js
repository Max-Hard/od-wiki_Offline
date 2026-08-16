#!/usr/bin/env node
/**
 * crawl-od-wiki.js
 * 抓取 https://www.od-wiki.com/（Wiki.JS 静态镜像，HTTrack 制作）全站为本地静态站点。
 *
 * 特性：
 *  - 保留原始层级结构（依据 <page path="..."> 与 URL 目录）
 *  - 页面文件名使用网页加载的名称（<page title> / <title>）
 *  - 下载的 HTML 保持原貌，仅改写 href/src/srcset/内联脚本中的站内链接为本地相对路径
 *  - 图片/字体/CSS/JS 等资源全部下载（含 CSS url() 递归），不留缺失
 *  - 内部超链接改写为相对路径，点击可跳转本地 html
 *  - 连接使用 Windows 系统代理（WinINET 注册表），可 --no-proxy 关闭
 *  - 以 Wayback CDX 列表(cdx-seeds.json)作为完整性种子
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');
const { execFileSync } = require('child_process');

// ---------------- 配置 ----------------
const OUT = path.resolve(__dirname);            // 输出根目录（脚本所在目录）
const BASE = 'https://www.od-wiki.com';
const HOSTS = new Set(['www.od-wiki.com', 'od-wiki.com']);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 ODWiki-Mirror/1.0';
const CONC_PAGES = 4;
const CONC_ASSETS = 6;
const PAGE_TIMEOUT = 60000;
const ASSET_TIMEOUT = 120000;
const ASSET_EXT = /\.(png|jpe?g|gif|svg|webp|ico|avif|bmp|css|js|mjs|json|webmanifest|woff2?|ttf|eot|otf|mp4|webm|mp3|ogg|oga|wav|pdf|zip|7z|rar|gz|txt|docx?|xlsx?|pptx?|apk)$/i;

const NO_PROXY = process.argv.includes('--no-proxy');

// ---------------- 系统代理 ----------------
function getSystemProxy() {
  try {
    const o1 = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { encoding: 'utf8' });
    const m = /0x([0-9a-fA-F]+)/.exec(o1);
    if (m && parseInt(m[1], 16)) {
      const o2 = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8' });
      const m2 = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(o2);
      if (m2) return m2[1].trim();
    }
  } catch (e) { /* ignore */ }
  return process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || null;
}

let PROXY_INFO = null;
if (!NO_PROXY) {
  const raw = getSystemProxy();
  if (raw) {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'http://' + raw);
    PROXY_INFO = { host: u.hostname, port: parseInt(u.port || (u.protocol === 'https:' ? 443 : 80), 10), raw };
  }
}
console.log('[proxy] ' + (PROXY_INFO ? `使用系统代理 http://${PROXY_INFO.host}:${PROXY_INFO.port} (${PROXY_INFO.raw})` : '直连（未启用系统代理）'));

// ---------------- HTTP 客户端（代理 CONNECT 隧道 + 重定向 + 重试 + 解压） ----------------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 自定义 https Agent：通过 HTTP 代理 CONNECT 建立隧道，再包 TLS（https.request 官方模式）
class HttpsProxyAgent extends https.Agent {
  constructor(proxy) { super({ keepAlive: false, maxSockets: 8 }); this.proxy = proxy; }
  createConnection(options, callback) {
    const targetHost = options.host || options.hostname;
    const targetPort = options.port || 443;
    const timeout = options.timeout || 30000;
    const sock = net.connect(this.proxy.port, this.proxy.host);
    let buf = Buffer.alloc(0);
    let done = false;
    let settled = false;
    const finish = (err, socket) => { if (settled) return; settled = true; callback(err, socket); };
    sock.on('connect', () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
    });
    sock.on('data', (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      done = true;
      sock.removeAllListeners('data');
      const head = buf.slice(0, idx).toString('latin1');
      const m = /^HTTP\/1\.[01]\s+(\d+)/.exec(head);
      if (m && m[1] === '200') {
        const tlsSocket = tls.connect({ socket: sock, servername: targetHost, host: targetHost });
        tlsSocket.on('secureConnect', () => finish(null, tlsSocket));
        tlsSocket.on('error', (e) => finish(e, null));
      } else {
        sock.destroy();
        finish(new Error('CONNECT ' + head.split('\r\n')[0]), null);
      }
    });
    sock.on('error', (e) => finish(e, null));
    sock.setTimeout(timeout, () => { sock.destroy(); finish(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), null); });
  }
}

const httpsProxyAgent = PROXY_INFO ? new HttpsProxyAgent(PROXY_INFO) : null;

function requestOnce(urlStr, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const host = u.hostname;
    const port = Number(u.port || (isHttps ? 443 : 80));
    const reqPath = u.pathname + u.search;
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Connection': 'close',
    };
    const collect = (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') body = zlib.gunzipSync(body);
          else if (enc === 'deflate') body = zlib.inflateSync(body);
          else if (enc === 'br') body = zlib.brotliDecompressSync(body);
        } catch (e) { /* keep raw */ }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
      res.on('error', reject);
    };
    const fail = (err) => { err.code = err.code || 'EHTTP'; reject(err); };

    let req;
    if (isHttps) {
      req = https.request({ host, port, path: reqPath, method: 'GET', headers, agent: httpsProxyAgent || undefined, timeout, servername: host }, collect);
    } else if (PROXY_INFO) {
      req = http.request({ host: PROXY_INFO.host, port: PROXY_INFO.port, path: urlStr, method: 'GET', headers: { ...headers, Host: host }, agent: false, timeout }, collect);
    } else {
      req = http.request({ host, port, path: reqPath, method: 'GET', headers, agent: false, timeout }, collect);
    }
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', fail);
    req.end();
  });
}

async function httpGet(urlStr, { timeout = PAGE_TIMEOUT, retries = 4 } = {}) {
  let url = urlStr;
  let redirects = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await requestOnce(url, timeout);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        if (++redirects > 8) throw new Error('too many redirects: ' + url);
        url = new URL(res.headers.location, url).toString();
        continue;
      }
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        await sleep(700 * attempt + Math.random() * 500);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < retries) { await sleep(600 * attempt + Math.random() * 500); continue; }
      throw err;
    }
  }
}

// ---------------- 工具 ----------------
function sanitize(name) {
  let n = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  n = n.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i, '_$1');
  if (!n) n = 'untitled';
  if (n.length > 110) n = n.slice(0, 110);
  return n;
}

function pageKey(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch (e) { return null; }
  let p = u.pathname;
  while (p.startsWith('/')) p = p.slice(1);
  if (p === '') return 'home';
  if (p.endsWith('/')) p = p.slice(0, -1);
  p = p.replace(/\.html$/i, '');
  while (p.startsWith('zh/')) p = p.slice(3);
  if (p === '' || p === 'index') return 'home';
  return p;
}

function relativeUrl(fromFile, toFile) {
  let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = './' + rel;
  return encodeURI(rel);
}

// 镜像静态资源布局（webpack runtime s.p="/_assets/"）：
//  - js/css 分块从 /_assets/ 加载，服务器 _assets/css、_assets/js 完整存在 → 保持/归一化到 _assets/
//  - favicons/svg/fonts/manifest.json 在 _assets/ 下 404，只存在于 assets/ 下 → 归一化到 assets/
function canonAssetUrl(u) {
  const url = new URL(u);
  const p = url.pathname;
  if (/^\/assets\/(css|js)(\/|$)/.test(p)) {
    url.pathname = p.replace(/^\/assets\//, '/_assets/');
    return url;
  }
  if (/^\/_assets\/(favicons|svg|fonts)(\/|$)/.test(p) || /^\/_assets\/manifest\.json$/.test(p)) {
    url.pathname = p.replace(/^\/_assets\//, '/assets/');
    return url;
  }
  return url;
}

// ---------------- 全局状态 ----------------
const pages = new Map();       // key -> {key,url,path,title,raw,dirs,file,localPath}
const assets = new Map();      // url -> {url,localRel,status,error}
const aliases = new Map();     // 别名 key -> 规范 key
const pageQueue = [];
const assetQueue = [];
const pageKeysQueued = new Set();
const assetUrlsSeen = new Set();
const errors = [];
const missingRefs = [];

function enqueuePage(urlStr) {
  let abs;
  try { abs = new URL(urlStr, BASE); } catch (e) { return; }
  if (!HOSTS.has(abs.hostname)) return;
  abs.hash = '';
  const key = pageKey(abs.toString());
  if (!key || key === '404') return;
  if (pages.has(key) || pageKeysQueued.has(key)) return;
  pageKeysQueued.add(key);
  pageQueue.push({ url: abs.toString(), key });
}

function enqueueAsset(urlStr) {
  let abs;
  try { abs = new URL(urlStr, BASE); } catch (e) { return; }
  if (!HOSTS.has(abs.hostname)) return;
  abs.hash = '';
  const canon = canonAssetUrl(abs);
  const norm = canon.toString();
  if (assetUrlsSeen.has(norm)) return;
  assetUrlsSeen.add(norm);
  assetQueue.push(norm);
}

// ---------------- 链接提取与分类 ----------------
const ATTR_RE = /\b(href|src|srcset)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const META_RE = /<meta\b[^>]*>/gi;

function* extractRefs(html) {
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(html))) {
    const name = m[1].toLowerCase();
    let value = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : (m[5] !== undefined ? m[5] : ''));
    if (name === 'srcset') {
      for (const cand of value.split(',')) {
        const part = cand.trim().split(/\s+/)[0];
        if (part) yield part;
      }
    } else {
      yield value;
    }
  }
  META_RE.lastIndex = 0;
  while ((m = META_RE.exec(html))) {
    const tag = m[0];
    const prop = /property\s*=\s*"([^"]*)"/i.exec(tag);
    if (prop && /(:|_)?image$/i.test(prop[1])) {
      const cm = /\bcontent\s*=\s*"([^"]*)"/i.exec(tag);
      if (cm && cm[1]) yield cm[1];
    }
  }
}

function classifyRef(rawRef, baseUrl) {
  if (!rawRef) return;
  if (rawRef.startsWith('#') || rawRef.startsWith('data:') || rawRef.startsWith('blob:')) return;
  if (/^(javascript|mailto|tel):/i.test(rawRef)) return;
  let abs;
  try { abs = new URL(rawRef, baseUrl); } catch (e) { return; }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
  if (!HOSTS.has(abs.hostname)) return; // 外部链接，保持原样
  abs.hash = '';
  const p = abs.pathname;
  if (ASSET_EXT.test(p) && !p.endsWith('.html')) enqueueAsset(abs.toString());
  else enqueuePage(abs.toString());
}

// ---------------- 页面处理 ----------------
function decodeSidebar(pageTagHtml) {
  const sm = /sidebar\s*=\s*"([^"]*)"/.exec(pageTagHtml);
  if (!sm) return;
  try {
    const arr = JSON.parse(Buffer.from(sm[1], 'base64').toString('utf8'));
    for (const it of arr) {
      if (!it || typeof it.t !== 'string') continue;
      if (it.t.startsWith('/')) enqueuePage(BASE + it.t);
      else if (/^https?:\/\//i.test(it.t)) enqueuePage(it.t);
    }
  } catch (e) { /* ignore */ }
}

async function processPage(item) {
  let res;
  try {
    res = await httpGet(item.url, { timeout: PAGE_TIMEOUT });
  } catch (err) {
    errors.push({ type: 'page', url: item.url, err: String(err.message || err) });
    return;
  }
  if (res.status >= 400) {
    errors.push({ type: 'page', url: item.url, err: 'HTTP ' + res.status });
    return;
  }
  const body = res.body.toString('utf8');

  // 跳转 stub（/zh/... 或旧路径）：解析 replace 目标继续（释放本 key，让真实页面重新入队）
  const stubM = /window\.location\.replace\s*\(\s*["']([^"']+)["']/.exec(body);
  if (stubM && body.length < 1500) {
    pageKeysQueued.delete(item.key);
    enqueuePage(new URL(stubM[1], item.url).toString());
    return;
  }
  const ct = (res.headers['content-type'] || '').toLowerCase();
  const isHtml = ct.includes('html') || /<page\b/i.test(body) || /<template slot="contents"/.test(body);
  if (!isHtml) {
    enqueueAsset(item.url);
    return;
  }
  // 疑似 Cloudflare 验证/异常页
  const ptag = /<page\b[^>]*>/i.exec(body);
  if (!ptag && body.length < 3000) {
    errors.push({ type: 'page', url: item.url, err: '非 Wiki.JS 页面（可能是验证页或错误页，len=' + body.length + '）' });
    return;
  }
  let pathAttr = '';
  let title = '';
  if (ptag) {
    const pm = /path\s*=\s*"([^"]*)"/.exec(ptag[0]); if (pm) pathAttr = pm[1];
    const tm = /title\s*=\s*"([^"]*)"/.exec(ptag[0]); if (tm) title = tm[1];
    decodeSidebar(ptag[0]);
  }
  if (!title) {
    const tm2 = /<title>([^<]*)<\/title>/i.exec(body);
    if (tm2) title = tm2[1].trim();
  }
  const key = item.key;
  const canonical = pathAttr || key;
  if (canonical !== key) aliases.set(canonical, key);
  pages.set(key, {
    key, url: item.url, path: canonical, title: title || key, raw: body, status: res.status,
  });
  for (const ref of extractRefs(body)) classifyRef(ref, item.url);
}

// ---------------- 资源处理 ----------------
function extractCssUrls(cssText) {
  const out = [];
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)|@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)['"]?\s*\)?/g;
  let m;
  while ((m = re.exec(cssText))) {
    const ref = m[2] || m[3];
    if (ref && !ref.startsWith('data:')) out.push(ref.trim());
  }
  return out;
}

async function processAsset(urlStr) {
  if (assets.has(urlStr)) return;
  const u = new URL(urlStr);
  let p = u.pathname;
  while (p.startsWith('/')) p = p.slice(1);
  const localRel = p; // 相对站点根
  const localPath = path.join(OUT, ...p.split('/'));
  let cssText = null;
  if (fs.existsSync(localPath)) {
    assets.set(urlStr, { url: urlStr, localRel, cached: true });
    // 已缓存也继续解析 CSS 引用（保证字体/svg 等被递归下载）
    if (/\.css(\?|$)/i.test(u.pathname)) {
      try { cssText = fs.readFileSync(localPath, 'utf8'); } catch (e) { /* ignore */ }
    }
  } else {
    let res;
    try {
      res = await httpGet(urlStr, { timeout: ASSET_TIMEOUT, retries: 3 });
    } catch (err) {
      assets.set(urlStr, { url: urlStr, localRel, error: String(err.message || err) });
      errors.push({ type: 'asset', url: urlStr, err: String(err.message || err) });
      return;
    }
    if (res.status >= 400) {
      assets.set(urlStr, { url: urlStr, localRel, status: res.status });
      errors.push({ type: 'asset', url: urlStr, err: 'HTTP ' + res.status });
      return;
    }
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, res.body);
    assets.set(urlStr, { url: urlStr, localRel, size: res.body.length, ct: res.headers['content-type'] });
    const ct = (res.headers['content-type'] || '').toLowerCase();
    if (ct.includes('css') || /\.css(\?|$)/i.test(u.pathname)) cssText = res.body.toString('utf8');
  }
  if (cssText) {
    for (const ref of extractCssUrls(cssText)) {
      try {
        const a = new URL(ref, urlStr);
        if ((a.protocol === 'http:' || a.protocol === 'https:') && HOSTS.has(a.hostname)) enqueueAsset(a.toString());
      } catch (e) { /* ignore */ }
    }
  }
  // manifest.json 引用的图标
  if (/manifest\.json(\?|$)/i.test(u.pathname)) {
    let mtext;
    try { mtext = fs.readFileSync(localPath, 'utf8'); } catch (e) { mtext = null; }
    if (mtext) {
      const mre = /"src"\s*:\s*"([^"]+)"/g;
      let m;
      while ((m = mre.exec(mtext))) {
        try {
          const a = new URL(m[1], urlStr);
          if ((a.protocol === 'http:' || a.protocol === 'https:') && HOSTS.has(a.hostname)) enqueueAsset(a.toString());
        } catch (e) { /* ignore */ }
      }
    }
  }
}

// ---------------- 链接改写 ----------------
function rewriteRef(value, pg) {
  if (!value) return null;
  if (value.startsWith('#') || value.startsWith('data:') || value.startsWith('blob:')) return null;
  if (/^(javascript|mailto|tel):/i.test(value)) return null;
  let abs;
  try { abs = new URL(value, pg.url); } catch (e) { return null; }
  if (!HOSTS.has(abs.hostname)) return null; // 外部域名保持原样
  const hash = abs.hash;
  abs.hash = '';
  const key = pageKey(abs.toString());
  const tkey = key ? (pages.has(key) ? key : (aliases.get(key) || null)) : null;
  if (tkey) {
    const target = pages.get(tkey);
    if (target && target.localPath) return relativeUrl(pg.localPath, target.localPath) + hash;
  }
  const norm = canonAssetUrl(abs).toString();
  const ast = assets.get(norm);
  if (ast && ast.localRel) {
    return relativeUrl(pg.localPath, path.join(OUT, ...ast.localRel.split('/'))) + hash;
  }
  missingRefs.push({ page: pg.key, ref: value, resolved: norm });
  return null;
}

function rewriteHtml(html, pg) {
  let out = html.replace(ATTR_RE, (whole, name, q, dq, sq, bare) => {
    const attr = name.toLowerCase();
    let value = dq !== undefined ? dq : (sq !== undefined ? sq : (bare !== undefined ? bare : ''));
    const quote = dq !== undefined ? '"' : (sq !== undefined ? "'" : '');
    if (attr === 'srcset') {
      const parts = value.split(',');
      const rewritten = parts.map(cand => {
        const seg = cand.trim();
        const sp = seg.split(/\s+/);
        const first = sp[0];
        if (!first) return cand;
        const r = rewriteRef(first, pg);
        if (r === null) return cand;
        return [r, ...sp.slice(1)].join(' ');
      });
      return `srcset=${quote}${rewritten.join(', ')}${quote}`;
    }
    const r = rewriteRef(value, pg);
    if (r === null) return whole;
    return `${attr}=${quote}${r}${quote}`;
  });
  // 内联 siteConfig 中的 logoUrl
  out = out.replace(/"logoUrl"\s*:\s*"([^"]*)"/g, (whole, val) => {
    const r = rewriteRef(val, pg);
    return r === null ? whole : `"logoUrl": "${r}"`;
  });
  // meta og:image / twitter:image / msapplication 图标 的 content
  out = out.replace(META_RE, (whole) => {
    const prop = /property\s*=\s*"([^"]*)"/i.exec(whole);
    const name = /name\s*=\s*"([^"]*)"/i.exec(whole);
    const isImageMeta = prop && /(:|_)?image$/i.test(prop[1]);
    const isMsapp = name && /^msapplication-/i.test(name[1]);
    if (!isImageMeta && !isMsapp) return whole;
    return whole.replace(/\bcontent\s*=\s*"([^"]*)"/i, (w2, val) => {
      const r = rewriteRef(val, pg);
      return r === null ? w2 : `content="${r}"`;
    });
  });
  // 侧边栏导航：把 sidebar base64 JSON 里的 /zh/... 绝对路径改为本页到目标页的相对路径
  out = out.replace(/sidebar="([^"]*)"/, (whole, b64) => {
    let arr;
    try { arr = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch (e) { return whole; }
    if (!Array.isArray(arr)) return whole;
    let changed = false;
    for (const item of arr) {
      if (!item || typeof item.t !== 'string') continue;
      const t = item.t.trim();
      if (!t.startsWith('/')) continue;
      let key;
      try { key = pageKey(BASE + t); } catch (e) { continue; }
      const target = pages.get(key) || (aliases.get(key) ? pages.get(aliases.get(key)) : null);
      if (!target || !target.localPath) continue;
      item.t = relativeUrl(pg.localPath, target.localPath);
      changed = true;
    }
    if (!changed) return whole;
    return `sidebar="${Buffer.from(JSON.stringify(arr), 'utf8').toString('base64')}"`;
  });
  return out;
}

// ---------------- 文件名分配（标题命名 + 层级目录） ----------------
function assignFileNames() {
  const used = new Set();
  const sorted = [...pages.values()].sort((a, b) => a.key.localeCompare(b.key));
  for (const pg of sorted) {
    const dirs = pg.key === 'home' ? [] : pg.key.split('/').slice(0, -1).map(sanitize);
    const base = sanitize(pg.title || pg.key.split('/').pop() || 'untitled');
    let file = base + '.html';
    let lp = path.join(OUT, ...dirs, file);
    let n = 2;
    while (used.has(lp)) { file = `${base}-${n}.html`; lp = path.join(OUT, ...dirs, file); n++; }
    used.add(lp);
    pg.dirs = dirs;
    pg.file = file;
    pg.localPath = lp;
  }
}

// ---------------- 写入 ----------------
function writePages() {
  let written = 0;
  for (const pg of pages.values()) {
    fs.mkdirSync(path.dirname(pg.localPath), { recursive: true });
    const html = rewriteHtml(pg.raw, pg);
    fs.writeFileSync(pg.localPath, Buffer.from(html, 'utf8'));
    pg.written = true;
    written++;
  }
  return written;
}

function writeRedirectStubs() {
  let n = 0;
  const writeStub = (stubPath, targetFile, label) => {
    fs.mkdirSync(path.dirname(stubPath), { recursive: true });
    const rel = relativeUrl(stubPath, targetFile);
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${rel}"><title>${label}</title></head><body><p>跳转到 <a href="${rel}">${label}</a></p></body></html>`;
    fs.writeFileSync(stubPath, Buffer.from(html, 'utf8'));
    n++;
  };
  for (const pg of pages.values()) {
    const parts = pg.key.split('/');
    // 1) /zh/<key>.html —— 兼容镜像中 .html 形式的链接
    writeStub(path.join(OUT, 'zh', ...parts) + '.html', pg.localPath, pg.title);
    // 2) /zh/<key>/index.html —— 兼容侧边栏 /zh/<key>（无扩展名）导航
    writeStub(path.join(OUT, 'zh', ...parts, 'index.html'), pg.localPath, pg.title);
  }
  // 首页 index.html
  const home = pages.get('home');
  if (home) {
    const rel = relativeUrl(path.join(OUT, 'index.html'), home.localPath);
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${rel}"><title>ODWiki 首页</title></head><body><p>跳转到 <a href="${rel}">${home.title}</a></p></body></html>`;
    fs.writeFileSync(path.join(OUT, 'index.html'), Buffer.from(html, 'utf8'));
  }
  return n;
}

// ---------------- CSS url() 重写（绝对路径 /_assets/... → 本地相对路径） ----------------
function rewriteCssFiles() {
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  let n = 0;
  for (const a of assets.values()) {
    if (!a.localRel || !/\.css(\?|$)/i.test(a.localRel)) continue;
    const cssLocal = path.join(OUT, ...a.localRel.split('/'));
    let text;
    try { text = fs.readFileSync(cssLocal, 'utf8'); } catch (e) { continue; }
    let changed = false;
    const out = text.replace(re, (whole, q, val) => {
      if (!val || val.startsWith('data:')) return whole;
      let abs;
      try { abs = new URL(val, a.url); } catch (e) { return whole; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return whole;
      if (!HOSTS.has(abs.hostname)) return whole;
      const hash = abs.hash;
      abs.hash = '';
      const norm = canonAssetUrl(abs).toString();
      const ast = assets.get(norm);
      if (ast && ast.localRel) {
        const rel = relativeUrl(cssLocal, path.join(OUT, ...ast.localRel.split('/'))) + hash;
        changed = true;
        n++;
        return `url(${q}${rel}${q})`;
      }
      return whole;
    });
    if (changed) fs.writeFileSync(cssLocal, Buffer.from(out, 'utf8'));
  }
  return n;
}

// ---------------- webpack runtime publicPath 修补（支持 file:// 双击打开） ----------------
// 原 runtime.js 里 s.p="/_assets/" 为绝对路径，file:// 下分块(chunk)会加载失败导致空白页。
// 改为按 runtime.js 自身位置动态计算，http:// 与 file:// 均可用。
function patchRuntime() {
  let n = 0;
  const from = 's.p="/_assets/"';
  const to = 's.p=(document.currentScript?new URL("../",document.currentScript.src).href:"/_assets/")';
  for (const a of assets.values()) {
    if (!a.localRel || !/^_assets\/js\/runtime[^/]*\.js(\?|$)/i.test(a.localRel)) continue;
    const f = path.join(OUT, ...a.localRel.split('/'));
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
    if (text.includes(from)) {
      fs.writeFileSync(f, text.split(from).join(to), 'utf8');
      n++;
    }
  }
  return n;
}

// ---------------- manifest.json 图标路径重写 ----------------
function rewriteManifest() {
  let n = 0;
  for (const a of assets.values()) {
    if (!a.localRel || !/manifest\.json(\?|$)/i.test(a.localRel)) continue;
    const mf = path.join(OUT, ...a.localRel.split('/'));
    let text;
    try { text = fs.readFileSync(mf, 'utf8'); } catch (e) { continue; }
    const out = text.replace(/"src"\s*:\s*"([^"]+)"/g, (whole, val) => {
      let abs;
      try { abs = new URL(val, a.url); } catch (e) { return whole; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return whole;
      if (!HOSTS.has(abs.hostname)) return whole;
      abs.hash = '';
      const norm = canonAssetUrl(abs).toString();
      const ast = assets.get(norm);
      if (ast && ast.localRel) {
        const rel = relativeUrl(mf, path.join(OUT, ...ast.localRel.split('/')));
        n++;
        return `"src": "${rel}"`;
      }
      return whole;
    });
    if (n) fs.writeFileSync(mf, Buffer.from(out, 'utf8'));
  }
  return n;
}

// ---------------- 审计（本地文件系统校验） ----------------
function auditLocal() {
  const issues = [];
  const scanHtml = (filePath, baseLocal) => {
    let html;
    try { html = fs.readFileSync(filePath, 'utf8'); } catch (e) { return; }
    for (const ref of extractRefs(html)) {
      if (!ref) continue;
      if (ref.startsWith('#') || ref.startsWith('data:') || ref.startsWith('blob:')) continue;
      if (/^(javascript|mailto|tel):/i.test(ref)) continue;
      if (/^https?:\/\//i.test(ref)) {
        try {
          const h = new URL(ref);
          if (HOSTS.has(h.hostname)) issues.push({ file: filePath, ref, reason: '残留站内绝对链接' });
        } catch (e) { /* ignore */ }
        continue;
      }
      // 相对引用：在本地解析
      let target;
      try { target = path.resolve(path.dirname(baseLocal || filePath), decodeURIComponent(ref.split('#')[0])); } catch (e) { continue; }
      if (!fs.existsSync(target)) issues.push({ file: filePath, ref, reason: '目标不存在: ' + target });
    }
  };
  for (const pg of pages.values()) scanHtml(pg.localPath, pg.localPath);
  // CSS 内 url() 引用
  const cssFiles = [];
  for (const a of assets.values()) {
    if (a.localRel && /\.css(\?|$)/i.test(a.localRel)) cssFiles.push(path.join(OUT, ...a.localRel.split('/')));
  }
  for (const cf of cssFiles) {
    let text;
    try { text = fs.readFileSync(cf, 'utf8'); } catch (e) { continue; }
    for (const ref of extractCssUrls(text)) {
      if (!ref || ref.startsWith('data:')) continue;
      let target;
      try { target = path.resolve(path.dirname(cf), decodeURIComponent(ref.split('#')[0].split('?')[0])); } catch (e) { continue; }
      if (!fs.existsSync(target)) issues.push({ file: cf, ref, reason: 'CSS 引用目标不存在' });
    }
  }
  return issues;
}

// ---------------- 种子 ----------------
function loadCdxSeeds() {
  const seedFile = path.join(OUT, 'cdx-seeds.json');
  if (!fs.existsSync(seedFile)) return 0;
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(seedFile, 'utf8')); } catch (e) { return 0; }
  let n = 0;
  let nAsset = 0;
  for (const row of arr) {
    if (!Array.isArray(row) || !row[0]) continue;
    const u = row[0];
    try {
      const url = new URL(u);
      if (!HOSTS.has(url.hostname)) continue;
      // 资源（图片/字体/CSS/JS/svg 等）作为资源种子，保证 assets/ 完整树被下载
      if (ASSET_EXT.test(url.pathname) && !url.pathname.endsWith('.html')) { enqueueAsset(url.toString()); nAsset++; continue; }
      enqueuePage(url.toString());
      n++;
    } catch (e) { /* ignore */ }
  }
  console.log('[seed] Wayback CDX 种子页面: ' + n + '，资源: ' + nAsset);
  return n;
}

// ---------------- 主流程 ----------------
async function main() {
  console.log('[start] 输出目录: ' + OUT);
  enqueuePage(BASE + '/');
  loadCdxSeeds();

  // 页面 BFS
  let iter = 0;
  while (pageQueue.length) {
    const batch = pageQueue.splice(0, CONC_PAGES);
    iter += batch.length;
    await Promise.all(batch.map(processPage));
    if (iter % 20 < CONC_PAGES) console.log(`[pages] 已处理 ${pages.size} 个页面（队列 ${pageQueue.length}）`);
  }
  console.log('[pages] 页面爬取完成: ' + pages.size);

  // 资源下载
  let aDone = 0;
  while (assetQueue.length) {
    const batch = assetQueue.splice(0, CONC_ASSETS);
    await Promise.all(batch.map(processAsset));
    aDone += batch.length;
    console.log(`[assets] 已处理 ${aDone}/${assetUrlsSeen.size}`);
  }
  console.log('[assets] 资源下载完成: ' + assets.size);

  // 分配文件名并写入
  assignFileNames();
  const written = writePages();
  const cssRewritten = rewriteCssFiles();
  const manifestRewritten = rewriteManifest();
  const runtimePatched = patchRuntime();
  const stubs = writeRedirectStubs();
  console.log('[write] 页面文件: ' + written + '，CSS 重写: ' + cssRewritten + '，manifest 重写: ' + manifestRewritten + '，runtime 修补: ' + runtimePatched + '，跳转 stub: ' + stubs);

  // 审计
  const issues = auditLocal();
  console.log('[audit] 本地引用问题: ' + issues.length);

  // 报告
  const report = {
    base: BASE,
    generatedAt: new Date().toISOString(),
    proxy: PROXY_INFO ? `http://${PROXY_INFO.host}:${PROXY_INFO.port}` : 'direct',
    counts: {
      pages: pages.size,
      assets: assets.size,
      redirectStubs: stubs,
      errors: errors.length,
      auditIssues: issues.length,
    },
    pages: [...pages.values()].sort((a, b) => a.key.localeCompare(b.key)).map(p => ({
      key: p.key, path: p.path, title: p.title, url: p.url, file: path.relative(OUT, p.localPath),
    })),
    assets: [...assets.values()].map(a => ({ url: a.url, localRel: a.localRel, size: a.size || 0, status: a.status || 200, error: a.error || null })),
    errors,
    auditIssues: issues,
    missingRefs,
  };
  fs.writeFileSync(path.join(OUT, 'crawl-report.json'), JSON.stringify(report, null, 2), 'utf8');

  let txt = `# ODWiki 全站镜像爬取报告\n\n`;
  txt += `生成时间: ${report.generatedAt}\n代理: ${report.proxy}\n\n`;
  txt += `## 统计\n- 页面数: ${report.counts.pages}\n- 资源数: ${report.counts.assets}\n- 跳转 stub 数: ${report.counts.redirectStubs}\n- 错误数: ${report.counts.errors}\n- 审计问题数: ${report.counts.auditIssues}\n\n`;
  txt += `## 页面列表（层级 / 标题 / 本地文件）\n`;
  for (const p of report.pages) txt += `${p.key}\t${p.title}\t${p.file}\n`;
  if (errors.length) {
    txt += `\n## 错误\n`;
    for (const e of errors) txt += `- [${e.type}] ${e.url}: ${e.err}\n`;
  }
  if (issues.length) {
    txt += `\n## 审计问题\n`;
    for (const i of issues) txt += `- ${i.file}: ${i.ref} — ${i.reason}\n`;
  }
  if (missingRefs.length) {
    txt += `\n## 未解析的站内引用（保持原样）\n`;
    for (const m of missingRefs) txt += `- ${m.page}: ${m.ref} -> ${m.resolved}\n`;
  }
  fs.writeFileSync(path.join(OUT, 'crawl-report.txt'), txt, 'utf8');
  console.log('[done] 报告: crawl-report.json / crawl-report.txt');
}

main().catch(err => { console.error('[fatal]', err); process.exit(1); });
