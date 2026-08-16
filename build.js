'use strict';
/**
 * build.js —— 一键自构建：完整重建 ODWiki 离线镜像
 * 依次执行：爬取当前站点 -> 恢复失效内容 -> 生成 slug 重定向 -> 恢复历史存档
 * 用法: node build.js
 */
const { execSync } = require('child_process');
const path = require('path');
const ROOT = __dirname;

const steps = [
  ['1/4 爬取 www.od-wiki.com 全站', 'node crawl-od-wiki.js'],
  ['2/4 恢复失效页面/图片/字体（Wayback Machine）', 'node recover.js'],
  ['3/4 生成 slug 重定向', 'node make-stubs.js'],
  ['4/4 恢复历史存档（overdose.wiki）', 'node recover-history.js'],
];

console.log('=== ODWiki 离线镜像 一键构建 ===');
console.log('工作目录: ' + ROOT + '\n');

for (const [name, cmd] of steps) {
  console.log('\n\n' + '='.repeat(60));
  console.log('【' + name + '】');
  console.log('='.repeat(60));
  try {
    execSync(cmd, { cwd: ROOT, stdio: 'inherit', encoding: 'utf8' });
  } catch (e) {
    console.error('\n[构建失败] 步骤执行出错：' + cmd);
    console.error('（脚本内部已尽力容错，可重跑本命令续传；网络/代理问题请重试。）');
    process.exit(1);
  }
}

console.log('\n\n' + '='.repeat(60));
console.log('全部步骤完成。生成结果：');
console.log('  - 主站镜像：当前目录下的 *.html / Drugs/ / Effects/ 等');
console.log('  - 历史存档：历史存档/ 文件夹');
console.log('  - 报告：crawl-report.json / crawl-report.txt');
console.log('双击 index.html 或运行 启动本地预览.bat（.sh）即可浏览。');
console.log('='.repeat(60));
