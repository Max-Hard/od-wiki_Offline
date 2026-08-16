'use strict';
/**
 * recover.js —— 从 Wayback Machine (overdose.wiki 存档) 恢复当前站点失效的图片/字体/页面
 * 用法: node recover.js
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
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 ODWiki-Recover/1.0';
const HOSTS = new Set(['overdose.wiki', 'www.overdose.wiki', 'od-wiki.com', 'www.od-wiki.com', 'odwiki.com']);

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
const _raw = getSystemProxy();
const PROXY_INFO = _raw ? (() => { const u = new URL(/^https?:\/\//i.test(_raw) ? _raw : 'http://' + _raw); return { host: u.hostname, port: parseInt(u.port || 80, 10) }; })() : null;
console.log('[proxy] ' + (PROXY_INFO ? `http://${PROXY_INFO.host}:${PROXY_INFO.port}` : 'direct'));

class HttpsProxyAgent extends https.Agent {
  constructor(proxy) { super({ keepAlive: false, maxSockets: 8 }); this.proxy = proxy; }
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
      done = true;
      sock.removeAllListeners('data');
      const head = buf.slice(0, idx).toString('latin1');
      const m = /^HTTP\/1\.[01]\s+(\d+)/.exec(head);
      if (m && m[1] === '200') {
        const tlsSocket = tls.connect({ socket: sock, servername: targetHost, host: targetHost });
        tlsSocket.on('secureConnect', () => finish(null, tlsSocket));
        tlsSocket.on('error', (e) => finish(e, null));
      } else { sock.destroy(); finish(new Error('CONNECT ' + head.split('\r\n')[0]), null); }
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
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        if (++redirects > 8) throw new Error('too many redirects');
        url = new URL(res.headers.location, url).toString();
        continue;
      }
      // Wayback 冷存储常返回 503，需更长退避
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

// CDX 索引：normalized path (小写, 去 .html) -> 最佳候选（优先非 www、更早时间戳）
const cdxIdx = new Map();
for (const row of cdx) {
  if (!Array.isArray(row) || !row[0] || String(row[1]) !== '200') continue;
  const ts = row[2];
  const np = pageKey(row[0]);
  if (!np) continue;
  const key = np.toLowerCase();
  const c = { url: row[0], ts };
  if (!cdxIdx.has(key)) cdxIdx.set(key, c);
  else if (ts < cdxIdx.get(key).ts) cdxIdx.set(key, c);
}

function findCdx(localRel) {
  const base = localRel.replace(/\.html$/i, '');
  const variants = [base, base.replace(/^assets\//, '_assets/'), 'zh/' + base, 'zh/' + base.replace(/^assets\//, '_assets/')];
  for (const v of variants) {
    const key = encodeURI(v).toLowerCase();
    const c = cdxIdx.get(key);
    if (c) return c;
  }
  return null;
}

function waybackRawUrl(c) {
  return `http://web.archive.org/web/${c.ts}id_/${c.url}`;
}

// 当前本地资产名映射（用于恢复页面时把旧哈希 css/js 指向当前文件）
function buildAssetMaps() {
  const cssByName = new Map();
  const jsByName = new Map();
  const fontByName = new Map();
  const svgByName = new Map();
  const favByName = new Map();
  const walk = (dir) => { try { return fs.readdirSync(dir); } catch (e) { return []; } };
  for (const f of walk(path.join(OUT, '_assets', 'css'))) if (/\.css$/i.test(f)) cssByName.set(f.split('.')[0].toLowerCase(), f);
  for (const f of walk(path.join(OUT, '_assets', 'js'))) if (/\.js$/i.test(f)) jsByName.set(f.replace(/\.js$/i, '').toLowerCase(), f);
  for (const f of walk(path.join(OUT, 'assets', 'fonts'))) fontByName.set(f.toLowerCase(), f);
  for (const f of walk(path.join(OUT, 'assets', 'svg'))) svgByName.set(f.toLowerCase(), f);
  for (const f of walk(path.join(OUT, 'assets', 'favicons'))) favByName.set(f.toLowerCase(), f);
  return { cssByName, jsByName, fontByName, svgByName, favByName };
}

// 当前页面集合 (key -> localPath)
const currentPages = new Map();
for (const p of report.pages || []) currentPages.set(p.key, path.join(OUT, ...p.file.split('/')));
// 新增恢复页面也加入
const recoveredPages = new Map(); // key -> { key, title, url, localPath }

function resolvePageTarget(key) {
  if (currentPages.has(key)) return currentPages.get(key);
  if (recoveredPages.has(key)) return recoveredPages.get(key).localPath;
  return null;
}

// ---------------- 下载并保存资源（图片/字体） ----------------
async function recoverAssets(list) {
  let ok = 0;
  for (const item of list) {
    const localRel = item.localRel;
    const c = findCdx(localRel);
    if (!c) { console.log('[skip] 无存档: ' + localRel); continue; }
    const localPath = path.join(OUT, ...localRel.split('/'));
    if (fs.existsSync(localPath)) { console.log('[skip] 已存在: ' + localRel); continue; }
    try {
      const res = await httpGet(waybackRawUrl(c), { timeout: 120000 });
      if (res.status >= 400) { console.log('[fail] HTTP ' + res.status + ': ' + localRel); continue; }
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, res.body);
      console.log('[ok] ' + localRel + ' (' + res.body.length + ' bytes)');
      ok++;
    } catch (e) { console.log('[fail] ' + localRel + ': ' + e.message); }
    await new Promise(r => setTimeout(r, 500));
  }
  return ok;
}

// ---------------- 恢复页面 ----------------
function rewriteRecoveredHtml(html, pg) {
  const { cssByName, jsByName, fontByName, svgByName, favByName } = pg.assetMaps;
  const resolveAsset = (ref) => {
    let abs; try { abs = new URL(ref, pg.url); } catch (e) { return null; }
    const bn = decodeURIComponent(abs.pathname.split('/').pop() || '').toLowerCase();
    const p = abs.pathname;
    if (/\.css$/i.test(p)) {
      const name = bn.split('.')[0];
      if (cssByName.has(name)) return path.join(OUT, '_assets', 'css', cssByName.get(name));
      return null;
    }
    if (/\.js$/i.test(p)) {
      const name = bn.replace(/\.js$/i, '');
      if (jsByName.has(name)) return path.join(OUT, '_assets', 'js', jsByName.get(name));
      // 前缀匹配：旧版 runtime.js / app.js -> 当前 runtimee768.js / appe768.js
      for (const [k, v] of jsByName) if (k.startsWith(name) || name.startsWith(k)) return path.join(OUT, '_assets', 'js', v);
      return null;
    }
    if (/fonts\//i.test(p)) { if (fontByName.has(bn)) return path.join(OUT, 'assets', 'fonts', fontByName.get(bn)); return null; }
    if (/svg\//i.test(p)) { if (svgByName.has(bn)) return path.join(OUT, 'assets', 'svg', svgByName.get(bn)); return null; }
    if (/favicons?\//i.test(p)) { if (favByName.has(bn)) return path.join(OUT, 'assets', 'favicons', favByName.get(bn)); return null; }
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
    if (key) {
      const target = resolvePageTarget(key);
      if (target) return relativeUrl(pg.localPath, target) + hash;
    }
    // 资源：按名映射到当前本地文件
    const ap = resolveAsset(abs.toString());
    if (ap) return relativeUrl(pg.localPath, ap) + hash;
    return null; // 无法解析，保持原样
  };

  const ATTR_RE = /\b(href|src|srcset)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let out = html.replace(ATTR_RE, (whole, name, q, dq, sq, bare) => {
    const attr = name.toLowerCase();
    let value = dq !== undefined ? dq : (sq !== undefined ? sq : (bare !== undefined ? bare : ''));
    const quote = dq !== undefined ? '"' : (sq !== undefined ? "'" : '');
    if (attr === 'srcset') {
      const parts = value.split(',');
      const rewritten = parts.map(cand => {
        const seg = cand.trim();
        const sp = seg.split(/\s+/);
        if (!sp[0]) return cand;
        const r = rewriteRef(sp[0]);
        return r === null ? cand : [r, ...sp.slice(1)].join(' ');
      });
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
      let key; try { key = pageKey('https://od-wiki.com' + item.t); } catch (e) { continue; }
      const target = resolvePageTarget(key);
      if (!target) continue;
      item.t = relativeUrl(pg.localPath, target);
      changed = true;
    }
    if (!changed) return whole;
    return `sidebar="${Buffer.from(JSON.stringify(arr), 'utf8').toString('base64')}"`;
  });
  // siteConfig logoUrl
  out = out.replace(/"logoUrl"\s*:\s*"([^"]*)"/g, (whole, val) => {
    const r = rewriteRef(val);
    return r === null ? whole : `"logoUrl": "${r}"`;
  });
  return out;
}

async function recoverPages(list, assetMaps) {
  let ok = 0;
  const used = new Set([...currentPages.values()]);
  for (const item of list) {
    const c = findCdx(item.localRel);
    if (!c) { console.log('[skip] 无存档: ' + item.localRel); continue; }
    let res;
    try { res = await httpGet(waybackRawUrl(c), { timeout: 120000 }); } catch (e) { console.log('[fail] ' + item.localRel + ': ' + e.message); continue; }
    if (res.status >= 400) { console.log('[fail] HTTP ' + res.status + ': ' + item.localRel); continue; }
    const html = res.body.toString('utf8');
    const ptag = /<page\b[^>]*>/i.exec(html);
    let pathAttr = '', title = '';
    if (ptag) {
      const pm = /path\s*=\s*"([^"]*)"/.exec(ptag[0]); if (pm) pathAttr = pm[1];
      const tm = /title\s*=\s*"([^"]*)"/.exec(ptag[0]); if (tm) title = tm[1];
    }
    const key = pathAttr || item.key;
    if (!title) { const tm2 = /<title>([^<]*)<\/title>/i.exec(html); if (tm2) title = tm2[1].trim(); }
    // 分配本地文件名
    const dirs = key === 'home' ? [] : key.split('/').slice(0, -1).map(sanitize);
    const base = sanitize(title || key.split('/').pop() || 'untitled');
    let file = base + '.html';
    let lp = path.join(OUT, ...dirs, file);
    let n = 2;
    while (used.has(lp)) { file = `${base}-${n}.html`; lp = path.join(OUT, ...dirs, file); n++; }
    used.add(lp);
    const pg = { key, title, url: c.url, localPath: lp, assetMaps };
    const outHtml = rewriteRecoveredHtml(html, pg);
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    fs.writeFileSync(lp, Buffer.from(outHtml, 'utf8'));
    recoveredPages.set(key, { key, title, url: c.url, localPath: lp });
    console.log('[ok] 页面 ' + key + ' -> ' + path.relative(OUT, lp));
    ok++;
    await new Promise(r => setTimeout(r, 500));
  }
  return ok;
}

// ---------------- 主流程 ----------------
(async () => {
  const assetMaps = buildAssetMaps();
  const pagesOnly = process.argv.includes('--pages-only');
  const assetsOnly = process.argv.includes('--assets-only');
  let imgOk = 0, fontOk = 0, pageOk = 0;

  if (!pagesOnly) {
  // Part A: 图片
  const images = [
    'ngod/amechan_overdose_ssbron_at_morning_in_ngod.jpg',
    'ngod/amechan_overdose_ssbron_at_night_in_ngod.jpg',
    'ngod/the_original_of_that_may_be_amechan_to_overdose_ssbron.jpg',
    'quetiapine.png',
    '1607387056380182530.png',
  ].map(localRel => ({ localRel }));
  console.log('\n=== 恢复图片 ===');
  imgOk = await recoverAssets(images);

  // Part B: 字体
  const fonts = [
    'assets/fonts/materialdesignicons-webfont.woff2',
    'assets/fonts/materialdesignicons-webfont.woff',
    'assets/fonts/materialdesignicons-webfont.ttf',
    'assets/fonts/Roboto-Bold.woff2',
    'assets/fonts/Roboto-Bold.woff',
    'assets/fonts/Roboto-Italic.woff2',
    'assets/fonts/Roboto-Italic.woff',
    'assets/fonts/Roboto-Medium.woff2',
    'assets/fonts/Roboto-Medium.woff',
    'assets/fonts/Roboto-Regular.woff2',
    'assets/fonts/Roboto-Regular.woff',
    'assets/fonts/Roboto-MediumItalic.woff2',
    'assets/fonts/Roboto-MediumItalic.woff',
    'assets/fonts/Roboto-BoldItalic.woff2',
    'assets/fonts/Roboto-BoldItalic.woff',
    'assets/fonts/RobotoMono-Regular.woff2',
    'assets/fonts/KaTeX_Main-Regular.woff2',
    'assets/fonts/KaTeX_Math-Italic.woff2',
    'assets/fonts/KaTeX_Main-Bold.woff2',
  ].map(localRel => ({ localRel }));
  console.log('\n=== 恢复字体 ===');
  fontOk = await recoverAssets(fonts);
  } // end if (!pagesOnly)

  if (!assetsOnly) {
  // Part C: 页面
  const pages = [
    { localRel: 'Drugs/BPP.html', key: 'Drugs/BPP' },
    { localRel: 'Drugs/PPD.html', key: 'Drugs/PPD' },
    { localRel: 'Drugs/PPF.html', key: 'Drugs/PPF' },
    { localRel: 'Drugs/LTG.html', key: 'Drugs/LTG' },
    { localRel: 'Drugs/MOP.html', key: 'Drugs/MOP' },
    { localRel: 'OD不扩散共识.html', key: 'OD不扩散共识' },
    { localRel: 'Report/RP-74.html', key: 'Report/RP-74' },
  ];
  console.log('\n=== 恢复页面 ===');
  pageOk = await recoverPages(pages, assetMaps);
  } // end if (!assetsOnly)

  console.log(`\n=== 完成：图片 ${imgOk}，字体 ${fontOk}，页面 ${pageOk} ===`);
})();
