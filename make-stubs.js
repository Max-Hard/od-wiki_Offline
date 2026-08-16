'use strict';
// 为从 overdose.wiki 恢复的页面生成 slug 重定向 stub（如 Drugs/PPD.html -> Drugs/杜冷丁.html），
// 使当前站点里指向这些 slug 的死链可以跳转到已恢复的页面。
const fs = require('fs');
const path = require('path');
const OUT = __dirname;

const recovered = [
  { key: 'Drugs/BPP', file: 'Drugs/安非他酮.html', title: '安非他酮' },
  { key: 'Drugs/PPD', file: 'Drugs/杜冷丁.html', title: '杜冷丁' },
  { key: 'Drugs/PPF', file: 'Drugs/丙泊酚.html', title: '丙泊酚' },
  { key: 'Drugs/LTG', file: 'Drugs/LTG.html', title: 'LTG' },
  { key: 'Drugs/mop', file: 'Drugs/吗啡-2.html', title: '吗啡' },  // 当前站点死链用的是小写 mop
  { key: 'Drugs/MOP', file: 'Drugs/吗啡-2.html', title: '吗啡' },
  { key: 'OD不扩散共识', file: 'OD不扩散共识.html', title: 'OD不扩散共识' },
  { key: 'Report/RP-74', file: 'Report/报告74-稍尽春风（持续载入报告.html', title: '报告74' },
];

let n = 0;
for (const r of recovered) {
  const stubPath = path.join(OUT, ...r.key.split('/')) + '.html';
  const targetPath = path.join(OUT, ...r.file.split('/'));
  if (stubPath === targetPath) continue; // 同名，无需 stub
  if (fs.existsSync(stubPath)) { console.log('[skip] 已存在: ' + r.key + '.html'); continue; }
  let rel = path.relative(path.dirname(stubPath), targetPath).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = './' + rel;
  rel = encodeURI(rel);
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${rel}"><title>${r.title}</title></head><body><p>跳转到 <a href="${rel}">${r.title}</a></p></body></html>`;
  fs.mkdirSync(path.dirname(stubPath), { recursive: true });
  fs.writeFileSync(stubPath, Buffer.from(html, 'utf8'));
  console.log('[ok] ' + r.key + '.html -> ' + r.file);
  n++;
}
console.log('生成 stub: ' + n);
