'use strict';
// ODWiki local preview server.
// Usage: node preview-server.js [port]
// Starts a static file server for this directory and opens the default browser.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const ROOT = __dirname;
const PORT = parseInt(process.argv[2] || '8099', 10);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0].split('#')[0]); } catch (e) { p = req.url; }
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('403'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('404 Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
});

function openBrowser() {
  const url = `http://localhost:${PORT}/`;
  let cmd;
  if (process.platform === 'win32') cmd = `start "" ${url}`;
  else if (process.platform === 'darwin') cmd = `open ${url}`;
  else cmd = `xdg-open ${url}`;
  try { exec(cmd); } catch (e) { /* ignore */ }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is already in use. The server may already be running.`);
    openBrowser();
  } else {
    console.error('Server error:', err);
  }
});

server.listen(PORT, () => {
  console.log(`ODWiki preview server running at http://localhost:${PORT}/`);
  console.log('Close this window or press Ctrl+C to stop the server.');
  openBrowser();
});
