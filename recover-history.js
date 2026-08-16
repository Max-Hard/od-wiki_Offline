'use strict';
/**
 * recover-history.js —— 从 overdose.wiki 的 Wayback 存档恢复历史页面到「历史存档/」文件夹。
 * 仅恢复 overdose.wiki 有 200 存档、且不在当前主站(www.od-wiki.com)中的页面。
 * 输出自包含：复制当前站点渲染资产到 历史存档/_assets 与 历史存档/assets。
 * 用法: node recover-history.js
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');
const { execFileSync } = require('child_process');

const OUT = __dirname;
const HISTORY = path.join(OUT, '历史存档');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 ODWiki-History/1.0';
const HOSTS = new Set(['overdose.wiki', 'www.overdose.wiki', 'od-wiki.com', 'www.od-wiki.com']);
const ASSET_EXT = /\.(png|jpe?g|gif|svg|webp|ico|avif|bmp|css|js|mjs|json|webmanifest|woff2?|ttf|eot|otf|mp4|webm|mp3|pdf|txt)$/i;

// ---------------- 系统代理 + HTTP ----------------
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
const _raw = getSystemProxy();
const PROXY_INFO = _raw ? (() => { const u = new URL(/^https?:\/\//i.test(_raw) ? _raw : 'http://' + _raw); return { host: u.hostname, port: parseInt(u.port || 80, 10) }; })() : null;
console.log('[proxy] ' + (PROXY_INFO ? `http://${PROXY_INFO.host}:${PROXY_INFO.port}` : 'direct'));

class HttpsProxyAgent extends https.Agent {
  constructor(proxy) { super({ keepAlive: false, maxSockets: 6 }); this.proxy = proxy; }
  createConnection(options, callback) {
    const targetHost = options.host || options.hostname;
    const targetPort = options.port || 443;
    const timeout = options.timeout || 30000;
    const sock = net.connect(this.proxy.port, this.proxy.host);
    let buf = Buffer.alloc(0), done = false, settled = false;
    const finish = (err, socket) => { if (settled) return; settled = true; callback(err, socket); };
    sock.on('connect', () => sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`));
    sock.on('data', (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      done = true; sock.removeAllListeners('data');
      const head = buf.slice(0, idx).toString('latin1');
      const m = /^HTTP\/1\.[01]\s+(\d+)/.exec(head);
      if (m && m[1] === '200') { const tlsSocket = tls.connect({ socket: sock, servername: targetHost, host: targetHost }); tlsSocket.on('secureConnect', () => finish(null, tlsSocket)); tlsSocket.on('error', (e) => finish(e, null)); }
      else { sock.destroy(); finish(new Error('CONNECT ' + head.split('\r\n')[0]), null); }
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
    const host = u.hostname, port = Number(u.port || (isHttps ? 443 : 80)), reqPath = u.pathname + u.search;
    const headers = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'gzip, deflate, br', 'Connection': 'close' };
    const collect = (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try { if (enc === 'gzip') body = zlib.gunzipSync(body); else if (enc === 'deflate') body = zlib.inflateSync(body); else if (enc === 'br') body = zlib.brotliDecompressSync(body); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
      res.on('error', reject);
    };
    const fail = (err) => { err.code = err.code || 'EHTTP'; reject(err); };
    let req;
    if (isHttps) req = https.request({ host, port, path: reqPath, method: 'GET', headers, agent: httpsProxyAgent || undefined, timeout, servername: host }, collect);
    else if (PROXY_INFO) req = http.request({ host: PROXY_INFO.host, port: PROXY_INFO.port, path: urlStr, method: 'GET', headers: { ...headers, Host: host }, agent: false, timeout }, collect);
    else req = http.request({ host, port, path: reqPath, method: 'GET', headers, agent: false, timeout }, collect);
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', fail);
    req.end();
  });
}
async function httpGet(urlStr, { timeout = 120000, retries = 8 } = {}) {
  let url = urlStr, redirects = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await requestOnce(url, timeout);
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) { if (++redirects > 8) throw new Error('too many redirects'); url = new URL(res.headers.location, url).toString(); continue; }
      if ((res.status >= 500 || res.status === 429) && attempt < retries) { await new Promise(r => setTimeout(r, 3000 * attempt)); continue; }
      return res;
    } catch (err) {
      if (attempt < retries) { await new Promise(r => setTimeout(r, 3000 * attempt)); continue; }
      throw err;
    }
  }
}

// ---------------- 工具 ----------------
function sanitize(name) {
  let n = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim();
  n = n.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i, '_$1');
  if (!n) n = 'untitled';
  if (n.length > 110) n = n.slice(0, 110);
  return n;
}
function pageKey(urlStr) {
  let u; try { u = new URL(urlStr); } catch (e) { return null; }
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

// ---------------- 加载数据 ----------------
const cdx = JSON.parse(fs.readFileSync(path.join(OUT, 'overdose-wiki-cdx.json'), 'utf8'));
const report = JSON.parse(fs.readFileSync(path.join(OUT, 'crawl-report.json'), 'utf8'));

const cdxIdx = new Map(); // lowercase pageKey -> { url, ts } (最早时间戳)
for (const row of cdx) {
  if (!Array.isArray(row) || !row[0] || String(row[1]) !== '200') continue;
  const ts = row[2];
  const k = pageKey(row[0]);
  if (!k) continue;
  const key = k.toLowerCase();
  const c = { url: row[0], ts };
  if (!cdxIdx.has(key) || ts < cdxIdx.get(key).ts) cdxIdx.set(key, c);
}

const mainKeys = new Set();
for (const p of report.pages || []) mainKeys.add(p.key.toLowerCase());

// 历史页面集合：overdose.wiki 200 且不在主站，且非资源、非编辑器/登录/标签路由
const SKIP_PREFIX = ['e/', 't/', 'graphql', 'login', '404', 'feed', 'sitemap', 'robots', 'favicon', '.well-known', 'cdn-cgi'];
const histCandidates = new Map(); // lowercase key -> { key(canonical case), url, ts }
for (const [key, c] of cdxIdx) {
  const p = new URL(c.url).pathname; // 去查询串，避免 .js?xxx 误判
  if (ASSET_EXT.test(p) && !p.endsWith('.html')) continue;
  if (mainKeys.has(key)) continue;
  if (SKIP_PREFIX.some(pr => key.startsWith(pr))) continue;
  if (key === 'home' || key === 'index' || key === 't') continue;
  if (key.includes('%0a') || key.includes('%0d')) continue; // 换行符垃圾 URL
  if (key.endsWith('/index')) continue; // X/index 与 X 重复
  histCandidates.set(key, { key: pageKey(c.url), url: c.url, ts: c.ts });
}
console.log('历史页面候选: ' + histCandidates.size);

// ---------------- 复制渲染资产到 历史存档 ----------------
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) { if (!fs.existsSync(d)) fs.copyFileSync(s, d); }
  }
}
if (!fs.existsSync(path.join(HISTORY, '_assets'))) copyDir(path.join(OUT, '_assets'), path.join(HISTORY, '_assets'));
if (!fs.existsSync(path.join(HISTORY, 'assets'))) copyDir(path.join(OUT, 'assets'), path.join(HISTORY, 'assets'));
console.log('[assets] 已复制到 历史存档');

// 历史存档内资产映射
const cssByName = new Map(), jsByName = new Map(), fontByName = new Map(), svgByName = new Map(), favByName = new Map();
for (const f of fs.readdirSync(path.join(HISTORY, '_assets', 'css'))) if (/\.css$/i.test(f)) cssByName.set(f.split('.')[0].toLowerCase(), f);
for (const f of fs.readdirSync(path.join(HISTORY, '_assets', 'js'))) if (/\.js$/i.test(f)) jsByName.set(f.replace(/\.js$/i, '').toLowerCase(), f);
for (const f of fs.readdirSync(path.join(HISTORY, 'assets', 'fonts'))) fontByName.set(f.toLowerCase(), f);
for (const f of fs.readdirSync(path.join(HISTORY, 'assets', 'svg'))) svgByName.set(f.toLowerCase(), f);
for (const f of fs.readdirSync(path.join(HISTORY, 'assets', 'favicons'))) favByName.set(f.toLowerCase(), f);

// 历史页面 key -> { key, title, url, localPath, raw }
const histPages = new Map();

// ---------------- 第一遍：下载 + 分配文件名（并发 + 断点续传） ----------------
function normKey(s) {
  let p = String(s || '');
  while (p.startsWith('/')) p = p.slice(1);
  if (p.endsWith('/')) p = p.slice(0, -1);
  p = p.replace(/\.html$/i, '');
  while (p.startsWith('zh/')) p = p.slice(3);
  try { p = decodeURIComponent(p); } catch (e) { /* ignore */ }
  p = encodeURI(p);
  return p.toLowerCase();
}
async function pass1() {
  const used = new Set();
  // 断点续传：扫描磁盘已有页面的 <page path> 作为已完成集合
  const doneSet = new Set();
  const scanExisting = (dir) => {
    let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name === '_assets' || e.name === 'assets') continue; scanExisting(p); }
      else if (/\.html$/i.test(e.name) && e.name.toLowerCase() !== 'index.html') {
        used.add(p.toLowerCase());
        try {
          const raw = fs.readFileSync(p, 'utf8');
          const pt = /<page\b[^>]*>/i.exec(raw);
          if (pt) { const km = /path\s*=\s*"([^"]*)"/.exec(pt[0]); if (km) doneSet.add(normKey(km[1])); }
        } catch (e) {}
      }
    }
  };
  scanExisting(HISTORY);
  let done = 0, fail = 0;
  const items = [...histCandidates.entries()].filter(([k]) => !doneSet.has(k));
  console.log('待下载: ' + items.length + '（已完成 ' + doneSet.size + '）');
  let idx = 0;
  const downloadOne = async (lkey, cand) => {
    const c = { url: cand.url, ts: cand.ts };
    let res = null;
    try { res = await httpGet(`http://web.archive.org/web/${c.ts}id_/${c.url}`, { timeout: 120000 }); } catch (e) { res = null; }
    if (!res || res.status >= 400) {
      try { res = await httpGet(`http://web.archive.org/web/${c.ts}if_/${c.url}`, { timeout: 120000 }); } catch (e) { res = null; }
    }
    if (!res || res.status >= 400) { console.log('[fail] HTTP ' + (res ? res.status : 'ERR') + ': ' + cand.key); fail++; return; }
    const html = res.body.toString('utf8');
    const ptag = /<page\b[^>]*>/i.exec(html);
    let pathAttr = '', title = '';
    if (ptag) {
      const pm = /path\s*=\s*"([^"]*)"/.exec(ptag[0]); if (pm) pathAttr = pm[1];
      const tm = /title\s*=\s*"([^"]*)"/.exec(ptag[0]); if (tm) title = tm[1];
    }
    const key = pathAttr || cand.key;
    if (!title) { const tm2 = /<title>([^<]*)<\/title>/i.exec(html); if (tm2) title = tm2[1].trim(); }
    const dirs = key === 'home' ? [] : key.split('/').slice(0, -1).map(sanitize);
    const base = sanitize(title || key.split('/').pop() || 'untitled');
    let file = base + '.html';
    let lp = path.join(HISTORY, ...dirs, file);
    let n = 2;
    while (used.has(lp.toLowerCase())) { file = `${base}-${n}.html`; lp = path.join(HISTORY, ...dirs, file); n++; }
    used.add(lp.toLowerCase());
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    fs.writeFileSync(lp, Buffer.from(html, 'utf8')); // 先存原文，第二遍再重写
    histPages.set(key.toLowerCase(), { key, title, url: c.url, localPath: lp, raw: html });
    console.log('[ok] ' + key + ' -> ' + path.relative(HISTORY, lp));
    done++;
  };
  const CONC = 3;
  const workers = Array.from({ length: Math.min(CONC, items.length) }, async () => {
    while (idx < items.length) {
      const [lkey, cand] = items[idx++];
      await downloadOne(lkey, cand);
      await new Promise(r => setTimeout(r, 1500));
    }
  });
  await Promise.all(workers);
  console.log(`\n第一遍完成：成功 ${done}，失败 ${fail}`);
}

// ---------------- 第二遍：重写链接/资产 ----------------
function rewriteHistHtml(html, pg) {
  const resolveTarget = (key) => {
    const lk = key.toLowerCase();
    if (histPages.has(lk)) return histPages.get(lk).localPath;
    return null;
  };
  const resolveAsset = (ref) => {
    let abs; try { abs = new URL(ref, pg.url); } catch (e) { return null; }
    const bn = decodeURIComponent(abs.pathname.split('/').pop() || '').toLowerCase();
    const p = abs.pathname;
    if (/\.css$/i.test(p)) { const name = bn.split('.')[0]; if (cssByName.has(name)) return path.join(HISTORY, '_assets', 'css', cssByName.get(name)); return null; }
    if (/\.js$/i.test(p)) { const name = bn.replace(/\.js$/i, ''); if (jsByName.has(name)) return path.join(HISTORY, '_assets', 'js', jsByName.get(name)); for (const [k, v] of jsByName) if (k.startsWith(name) || name.startsWith(k)) return path.join(HISTORY, '_assets', 'js', v); return null; }
    if (/fonts\//i.test(p)) { if (fontByName.has(bn)) return path.join(HISTORY, 'assets', 'fonts', fontByName.get(bn)); return null; }
    if (/svg\//i.test(p)) { if (svgByName.has(bn)) return path.join(HISTORY, 'assets', 'svg', svgByName.get(bn)); return null; }
    if (/favicons?\//i.test(p)) { if (favByName.has(bn)) return path.join(HISTORY, 'assets', 'favicons', favByName.get(bn)); return null; }
    if (/manifest\.json$/i.test(p)) { return path.join(HISTORY, 'assets', 'manifest.json'); }
    // 历史存档内已下载的内容图片
    const imgLocal = path.join(HISTORY, ...abs.pathname.split('/').filter(Boolean));
    if (/\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i.test(p) && fs.existsSync(imgLocal)) return imgLocal;
    return null;
  };
  const rewriteRef = (value) => {
    if (!value) return null;
    if (value.startsWith('#') || value.startsWith('data:') || value.startsWith('blob:')) return null;
    if (/^(javascript|mailto|tel):/i.test(value)) return null;
    let abs; try { abs = new URL(value, pg.url); } catch (e) { return null; }
    if (!HOSTS.has(abs.hostname)) return null;
    const hash = abs.hash; abs.hash = '';
    const key = pageKey(abs.toString());
    if (key) { const t = resolveTarget(key); if (t) return relativeUrl(pg.localPath, t) + hash; }
    const ap = resolveAsset(abs.toString());
    if (ap) return relativeUrl(pg.localPath, ap) + hash;
    return null;
  };

  const ATTR_RE = /\b(href|src|srcset)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let out = html.replace(ATTR_RE, (whole, name, q, dq, sq, bare) => {
    const attr = name.toLowerCase();
    let value = dq !== undefined ? dq : (sq !== undefined ? sq : (bare !== undefined ? bare : ''));
    const quote = dq !== undefined ? '"' : (sq !== undefined ? "'" : '');
    if (attr === 'srcset') {
      const parts = value.split(',');
      const rewritten = parts.map(cand => { const seg = cand.trim(); const sp = seg.split(/\s+/); if (!sp[0]) return cand; const r = rewriteRef(sp[0]); return r === null ? cand : [r, ...sp.slice(1)].join(' '); });
      return `srcset=${quote}${rewritten.join(', ')}${quote}`;
    }
    const r = rewriteRef(value);
    if (r === null) return whole;
    return `${attr}=${quote}${r}${quote}`;
  });
  // 侧边栏
  out = out.replace(/sidebar="([^"]*)"/, (whole, b64) => {
    let arr; try { arr = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch (e) { return whole; }
    if (!Array.isArray(arr)) return whole;
    let changed = false;
    for (const item of arr) {
      if (!item || typeof item.t !== 'string' || !item.t.startsWith('/')) continue;
      let key; try { key = pageKey('https://overdose.wiki' + item.t); } catch (e) { continue; }
      const t = resolveTarget(key);
      if (!t) continue;
      item.t = relativeUrl(pg.localPath, t);
      changed = true;
    }
    if (!changed) return whole;
    return `sidebar="${Buffer.from(JSON.stringify(arr), 'utf8').toString('base64')}"`;
  });
  out = out.replace(/"logoUrl"\s*:\s*"([^"]*)"/g, (whole, val) => { const r = rewriteRef(val); return r === null ? whole : `"logoUrl": "${r}"`; });
  return out;
}

function pass2() {
  let n = 0;
  for (const pg of histPages.values()) {
    const outHtml = rewriteHistHtml(pg.raw, pg);
    fs.writeFileSync(pg.localPath, Buffer.from(outHtml, 'utf8'));
    n++;
  }
  console.log('第二遍重写完成: ' + n);
  return n;
}

// ---------------- 下载历史页面引用的内容图片 ----------------
async function downloadImages() {
  const wanted = new Map(); // 本地相对路径 -> { url, ts }
  for (const pg of histPages.values()) {
    const imgs = /<(?:img|image)[^>]+(?:src|srcset)="([^"]+)"/gi;
    let m;
    const html = pg.raw;
    imgs.lastIndex = 0;
    while ((m = imgs.exec(html))) {
      let ref = m[1];
      if (ref.includes(',')) ref = ref.split(',')[0].trim().split(/\s+/)[0]; // srcset
      let abs; try { abs = new URL(ref, pg.url); } catch (e) { continue; }
      if (!HOSTS.has(abs.hostname)) continue;
      if (!/\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i.test(abs.pathname)) continue;
      const k = pageKey(abs.toString());
      if (!k) continue;
      const c = cdxIdx.get(k.toLowerCase());
      if (!c) continue;
      const localRel = abs.pathname.replace(/^\//, '');
      if (!wanted.has(localRel)) wanted.set(localRel, c);
    }
  }
  console.log('需下载的历史图片: ' + wanted.size);
  let ok = 0;
  for (const [localRel, c] of wanted) {
    const lp = path.join(HISTORY, ...localRel.split('/'));
    if (fs.existsSync(lp)) continue;
    let res = null;
    try { res = await httpGet(`http://web.archive.org/web/${c.ts}id_/${c.url}`, { timeout: 120000 }); } catch (e) { res = null; }
    if (!res || res.status >= 400) { try { res = await httpGet(`http://web.archive.org/web/${c.ts}if_/${c.url}`, { timeout: 120000 }); } catch (e) { res = null; } }
    if (!res || res.status >= 400) { console.log('[img fail] HTTP ' + (res ? res.status : 'ERR') + ': ' + localRel); await new Promise(r => setTimeout(r, 500)); continue; }
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    fs.writeFileSync(lp, res.body);
    console.log('[img ok] ' + localRel);
    ok++;
    await new Promise(r => setTimeout(r, 500));
  }
  return ok;
}

// ---------------- 生成 index（扫描磁盘，保证续传后仍完整） ----------------
function writeIndex() {
  const pages = [];
  const walk = (dir) => {
    let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name === '_assets' || e.name === 'assets') continue; walk(p); }
      else if (/\.html$/i.test(e.name) && e.name.toLowerCase() !== 'index.html') {
        let raw; try { raw = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
        const pt = /<page\b[^>]*>/i.exec(raw);
        let key = '', title = '';
        if (pt) {
          const km = /path\s*=\s*"([^"]*)"/.exec(pt[0]); if (km) key = km[1];
          const tm = /title\s*=\s*"([^"]*)"/.exec(pt[0]); if (tm) title = tm[1];
        }
        if (!key) key = path.relative(HISTORY, p).split(path.sep).join('/').replace(/\.html$/i, '');
        if (!title) { const tm2 = /<title>([^<]*)<\/title>/i.exec(raw); if (tm2) title = tm2[1].trim(); }
        if (!title) title = key.split('/').pop();
        pages.push({ key, title, localPath: p });
      }
    }
  };
  walk(HISTORY);
  const byCat = new Map();
  for (const pg of pages) {
    const seg = pg.key.split('/')[0] || '(根)';
    if (!byCat.has(seg)) byCat.set(seg, []);
    byCat.get(seg).push(pg);
  }
  let items = '';
  for (const [cat, list] of [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rows = list.sort((a, b) => a.key.localeCompare(b.key)).map(p => {
      const rel = relativeUrl(path.join(HISTORY, 'index.html'), p.localPath);
      return `<li><a href="${rel}">${p.title}</a> <span style="color:#888">(${p.key})</span></li>`;
    }).join('\n');
    items += `<h3>${cat} (${list.length})</h3>\n<ul>\n${rows}\n</ul>\n`;
  }
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>历史存档（overdose.wiki）</title><style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em;line-height:1.6}li{margin:0.2em 0}h1{border-bottom:2px solid #1976d2;padding-bottom:0.3em}</style></head><body><h1>历史存档（overdose.wiki）</h1><p>共 ${pages.length} 个页面，来自旧域名 overdose.wiki 的 Wayback Machine 存档，独立于主站镜像保存。</p>${items}</body></html>`;
  fs.writeFileSync(path.join(HISTORY, 'index.html'), Buffer.from(html, 'utf8'));
  console.log('index.html 已生成，共 ' + pages.length + ' 页');
}

// ---------------- 主流程 ----------------
(async () => {
  if (process.argv.includes('--index-only')) {
    writeIndex();
    return;
  }
  await pass1();
  pass2();
  await downloadImages();
  pass2(); // 图片下载后再重写一次，让图片引用指向本地
  writeIndex();
  console.log('完成：历史存档 ' + histPages.size + ' 页');
})();
