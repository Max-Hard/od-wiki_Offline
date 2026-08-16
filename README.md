# od-wiki_Offline

> **郑重声明：网站内容与仓库上传者无关。上传者不对网站内任何内容表示认可，该仓库存在仅为交流爬虫技术。上传者明确反对Od行为。尊法爱纪，祈愿诸君都拥有身心健康的人生！**
>
> **release中除了存档以外，还提供了构建工具，不推荐直接使用。建议使用Dsh等Agent调用，因为仓库里的爬虫代码本来就不是人写的。**

**od-wiki.com 全站离线镜像（2026-08-16 增强版）**

这是 [www.od-wiki.com](https://www.od-wiki.com/)（一个 Wiki.JS 搭建的站点）的完整离线镜像。与线上站点相比，本仓库还**额外收录了旧域名 `overdose.wiki` 在 Wayback Machine 上的历史内容**（当前站点已下架的报告、精神病学专栏、伦理部条目、药物条目等），因此内容比 `www.od-wiki.com` 更多，故称「增强版」。

- 主站镜像：**162 个公开页面** + 全部图片/CSS/JS/字体
- 失效内容恢复：7 个已下架页面 + 5 张失效图片 + 缺失字体
- 历史存档：**77 个**来自 `overdose.wiki` 的历史页面（独立于主站）

## 快速开始

所有页面已做本地化处理（内部链接为相对路径，图片/资源已下载），**无需联网即可浏览**：

| 平台 | 方式 |
| --- | --- |
| Windows | 双击 `index.html`，或双击 `启动本地预览.bat`（自动起本地服务器并打开浏览器） |
| macOS / Linux | 运行 `bash 启动本地预览.sh`，或直接打开 `index.html` |

> 提示：`file://` 双击打开即可正常浏览；如需最接近原站的体验，建议用 `启动本地预览.bat`（HTTP 方式，`http://localhost:8099/`）。

## 目录结构

```
├── index.html                入口（自动跳转首页）
├── *.html                    主站页面（文件名 = 网页加载标题）
├── Drugs/ Effects/ Others/ Report/ ...   按原始层级组织的页面
├── _assets/ assets/          站点脚本/样式/字体/图标
├── dxm/ dissociation/ ngod/ tan/ ...      正文引用的图片
├── zh/                       侧边栏 /zh/... 导航的跳转兼容层
├── 历史存档/                  overdose.wiki 的历史内容（独立、自包含）
├── crawl-od-wiki.js          主站抓取脚本
├── recover.js                失效内容恢复脚本（Wayback）
├── recover-history.js        历史存档恢复脚本（Wayback）
├── make-stubs.js             slug 重定向生成
├── build.js                  一键自构建入口
├── 启动本地预览.bat / .sh     本地预览启动器
├── 使用说明.md                详细使用说明
└── .github/workflows/build.yml GitHub Action（允许自构建）
```

## 自行构建（重新爬取）

本地已安装 Node.js 的前提下，克隆本仓库后执行：

```bash
node build.js
```

或分步执行：

```bash
node crawl-od-wiki.js     # 1. 爬取 www.od-wiki.com 全站
node recover.js           # 2. 从 Wayback 恢复失效页面/图片/字体
node make-stubs.js        # 3. 生成 slug 重定向
node recover-history.js   # 4. 恢复 overdose.wiki 历史存档
```

脚本会自动读取系统代理（Windows 用 WinINET 注册表，其它平台用 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量）。

**GitHub Actions 自构建**：仓库已内置 `.github/workflows/build.yml`，在 GitHub 上手动触发（`Actions` → `Self-build` → `Run workflow`）即可自动重新爬取并产出 zip 产物。

## 详细说明

- 使用方法、抓取细节、已知限制（源站本身 404 的内容等）见 **[使用说明.md](使用说明.md)**。

## 声明

- 本仓库为个人离线存档用途，站点内容版权归原站点所有。
- 抓取脚本遵守目标站点的 robots 约定，仅供学习与自用。
