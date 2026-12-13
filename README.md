# Wisp Bridge — Wisp Study 浏览器内网全文与补充材料一键入库助手

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Wisp Study](https://img.shields.io/badge/For-Wisp%20Study-1d6b46)](https://github.com/xuzhougeng/WispStudy)

**Wisp Bridge** 是一套面向 [Wisp Study](https://github.com/xuzhougeng/WispStudy) 的**零源码侵入**外挂伴侣工具（**Tampermonkey 浏览器脚本 + 本地轻量回环接收端**）。

在高校、科研院所或医院内网阅读文献时，许多订阅期刊（Elsevier / ScienceDirect / Cell / AGA、BMJ / HighWire、Nature / Springer、Wiley、Oxford 等）的正文 PDF、补充表格（`.xlsx` / `.csv`）和同行评议记录（Peer Review File）需要依赖浏览器内已登录的机构会话或通过站点前端挑战后才能下载。Wisp Bridge 直接复用你当前浏览器标签页的**合法已认证会话**，一键将正文与各类附件抓取并写入本地 Wisp Study SQLite 文献库，省去「浏览器手动另存为 → 打开文件夹逐个导入 → 手工填写备注」的繁琐流程。

---

## 🎬 两分钟科普视频

[![Wisp Bridge 科普视频：点击观看](docs/video/cover.jpg)](docs/video/wisp-bridge-video.mp4)

**[▶ 点击观看《Wisp Bridge：内网文献一键入库》（1 分 47 秒 · 1080p · 中文配音 + 字幕）](docs/video/wisp-bridge-video.mp4)**

视频用约两分钟讲清楚三件事：

1. **它解决什么问题**：内网读文献时，正文、补充表格、审稿意见要一个个另存再导入；
2. **它怎么工作**：油猴脚本复用浏览器已登录会话 → 本机 `127.0.0.1:19421` 接收端校验 → Wisp Study 官方扩展接口写入，不破解付费墙、不改 Wisp Study 代码；
3. **怎么装、怎么用**：把下文的一键安装 Prompt 交给 AI 助手完成安装，再在期刊页点右下角 **W** 小圆标一键送入（实拍演示基于开放获取的 Nature Communications 文章）。

> 字幕文件 [`subtitles.srt`](docs/video/subtitles.srt) 与分镜稿 [`分镜稿.md`](docs/video/分镜稿.md) 一并提供；视频的动画源码、配音与渲染脚本见 [`docs/video/`](docs/video/README.md)，可一键重新生成。

---

## 核心特性

- **对 Wisp Study 零侵入、零内部库耦合**：完全独立运行，不修改 Wisp Study 源码、不直接读写 `wisp-paper.sqlite` / `settings.json`，仅通过 Wisp Study 官方扩展约定（`cli.json` + `wisp mcp` `contract: 1`）通信，永远兼容客户端后续升级。
- **一键抓取四类核心材料**：
  - **正文 PDF（`fulltext`）**：自动解包 ScienceDirect（`sciencedirectassets.com` 签名流）、Wiley（`/epdf/` → `/pdfdirect/`）等 HTML 阅读器外壳页；
  - **同行评议（Peer Review）**：根据链接上下文与 PDF 首页流文本轻量嗅探自动识别审稿意见与作者回复信，写入 `同行评议 · <出版商> · <说明>` 备注；
  - **补充表格（Supplementary Tables）**：原生校验 `.xlsx` / `.xlsm` / `.csv` / `.tsv` 结构并自动标注 `补充表格 · ...`；
  - **补充材料（Supplements）**：自动合并 BMJ / HighWire 等平台的同源双链接，过滤参考文献与网页插图噪声。
- **直接对接 AI 忠于原文问答**：入库时经官方 `wisp add_files` 自动完成正文与所有补充材料 / 同行评议 PDF 的逐页文本提取，切回 Wisp Study 窗口即自动刷新并参与 AI 提问与引文核验。
- **智能匹配与多文献库支持**：
  - 通过 `cli.json` 自动定位本机 `wisp` 并读取当前打开的文献库（`openLibrary`），支持在网页浮窗下拉框中随时切换目标库；
  - 按规范化 DOI、PMID 或标题自动匹配库内已有文献（含「筛选」队列与回收站状态提示），对**已入库的正文与附件自动标记 `✓已存` 并默认取消勾选**；若库中尚无该篇，自动调用 `add_paper` 拉取 Crossref / PubMed 元数据新建条目并原子挂载全部文件。
- **「微信学习法」公众号推文一键归档**：原生支持微信公众号文章页（`mp.weixin.qq.com`，含常规富文本推文、mdnice 代码排版及图文轮播笔记），自动提取公众号名称、原创作者、精确发布时间、「阅读原文」链接与文中提及 DOI，将多级嵌套正文、R/Python 代码块、表格与公式解析为结构化 **Markdown 正文（`fulltext`）** 直接送入 Wisp Study（支持全文检索与 AI 问答），并可选勾选保存推文高清配图。
- **极简可拖拽贴边浮窗与分级关闭选项**：默认折叠为 `36×36px` 半透明小圆标 `W`，支持全屏自由拖拽、拖至左右边缘**吸边半隐身**、`Esc` 一键折叠与候选列表单独收起；点击右上角 `✕`（或右键悬浮球）弹出「收起小圆标 / 贴边半隐身 / 本次关闭直到下次访问 / 当前网站禁用 / 永久禁用」选项，避免误触消失，并可随时通过油猴菜单或面板内一键恢复。
- **抗频控退避与可视化诊断日志**：内置多文件礼貌间隔、标签页内 `HTTP 403 / 429 / 5xx` 指数退避自动重试、严格文件魔数校验（拦截伪装成 `.pdf` 的 HTML 报错/验证页），并提供 `http://127.0.0.1:19421/logs` 可视化诊断面板与本地 `bridge.log` / `bridge.jsonl` 双格式日志。

---

## 工作原理

```mermaid
flowchart LR
    A["浏览器已认证期刊页面"] -->|"1. 扫描正文 / 审稿意见 / 补充表"| B["Tampermonkey 脚本 (wisp-study-bridge.user.js)"]
    B -->|"2. 标签页 window.fetch 复用合法会话"| C["127.0.0.1:19421 (X-Wisp-Bridge 鉴权)"]
    C -->|"3. 魔数校验 + 首页审稿嗅探"| D["本地接收端 (wisp_bridge)"]
    D -->|"4. wisp mcp (contract v1: find/add_paper/add_files)"| E["Wisp Study 文献库 (切回窗口自动刷新)"]
```

> **安全与合规说明**
> - 本工具**不包含任何绕过付费墙或破解反爬验证码的行为**，仅在你本人浏览器正常打开且拥有合法访问权限的页面内代为归档文件。
> - 本地接收端仅绑定回环地址 `127.0.0.1:19421`，所有读写接口强制校验自定义扩展头 `X-Wisp-Bridge: wisp-local-v1`，拒绝普通网页跨站请求（返回 `403 Forbidden`）。

---

## 🤖 给 AI Agent 的一键安装与更新 Prompt（复制即用）

如果你正在使用 **Codex、Claude Code、Antigravity、Cursor、Windsurf、ChatGPT Agent** 或任何具备终端 / 浏览器操作能力的 AI 助手，直接复制下方对应 Prompt 发给它即可全自动完成安装、升级或排障。

### 1. 首次全自动安装（或覆盖更新到最新版）

```text
请帮我在本机安装或更新开源项目 Wisp Bridge（https://github.com/jarxunlai/wisp-bridge），并完成端到端联调验证：

1. 检查已有安装：
   - 先检查本机是否已有正在运行的 `wisp_bridge` 进程，或存在 Windows 启动项快捷方式 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\WispStudyBridge.lnk`；若有，定位其所在安装目录以便原地升级（升级前先停止旧的 `wisp_bridge` 进程，保留原有的 `logs/` 目录）。
   - 若为全新安装，默认安装到用户目录下的 `.wisp-bridge` 文件夹（例如 Windows 的 `%USERPROFILE%\.wisp-bridge` 或 macOS/Linux 的 `~/.wisp-bridge`）。

2. 获取并启动本地接收端（监听 `127.0.0.1:19421`）：
   - Windows 优先路径（免编译）：通过 GitHub Releases 下载最新版的 `wisp-bridge-windows-x64.zip`（https://github.com/jarxunlai/wisp-bridge/releases/latest），解压至安装目录；随后为了同时拿齐最新脚本也可同步最新 `main` 分支的 `wisp-study-bridge.user.js`。执行 `powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1` 配置无黑框开机静默自启并立即在后台拉起 `wisp_bridge.exe --quiet`。
   - macOS / Linux（或本地已装 Rust 且希望直接从源码构建）：`git clone https://github.com/jarxunlai/wisp-bridge.git`（若已存在则 `git pull --ff-only`），执行 `cargo build --release --locked`，并在后台启动 `wisp_bridge --quiet`。

3. 本地服务自检（必须验证通过）：
   - 验证不带请求头访问 `http://127.0.0.1:19421/status` 返回 `HTTP 403`；
   - 验证携带请求头 `X-Wisp-Bridge: wisp-local-v1` 访问 `http://127.0.0.1:19421/status` 返回 `"ok": true`，并向我汇报识别到的 `wisp` 路径与版本（`wispPath` / `wispVersion` / `contract`）以及文献库列表（`libraries`）。

4. 浏览器 Tampermonkey 脚本安装 / 更新：
   - 如果你有浏览器操作工具：请在浏览器中打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js`（或 `https://raw.githubusercontent.com/jarxunlai/wisp-bridge/main/wisp-study-bridge.user.js`），协助触发或点击 Tampermonkey 的「安装 / 重新安装 / 更新」按钮；若浏览器尚未安装 Tampermonkey，或 Edge / Chrome 尚未在扩展管理页开启 Tampermonkey 的「允许用户脚本（Allow User Scripts）/ 开发人员模式」，请明确提示我开启。
   - 如果你只有终端权限：请直接调用系统默认浏览器打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js`（Windows 用 `Start-Process`，macOS 用 `open`，Linux 用 `xdg-open`），提醒我在弹出的 Tampermonkey 页面点一下「安装 / 更新」即可。
```

### 2. 日常快速同步上游更新 Prompt

```text
请帮我将本机的 Wisp Bridge 更新到 https://github.com/jarxunlai/wisp-bridge 的最新版本：
1. 找到本机当前运行的 `wisp_bridge` 所在目录并停止旧进程；
2. Windows 下拉取最新 GitHub Release 的 `wisp-bridge-windows-x64.zip` 及 `main` 分支最新的 `wisp-study-bridge.user.js` 覆盖更新（或如果是 Git 克隆目录，执行 `git pull --ff-only` 并重新 `cargo build --release --locked` 更新可执行文件）；
3. 重新在后台静默启动 `wisp_bridge --quiet`，校验 `http://127.0.0.1:19421/status`（带头 `X-Wisp-Bridge: wisp-local-v1`）在线后，用浏览器打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js` 让我一键完成油猴脚本升级。
```

### 3. 遇到个别新期刊抓不到时的 AI 自动读日志排障 Prompt

```text
我刚在浏览器用 Wisp Bridge 抓取某篇期刊文献时遇到了漏抓或报错。请你直接读取 Wisp Bridge 安装目录下的 `logs/bridge.log` 和 `logs/bridge.jsonl`（或检查 `http://127.0.0.1:19421/logs`），根据候选链接快照、HTTP 状态码、重定向链和响应首部预览定位原因，并优化 `wisp-study-bridge.user.js` 或 `src/main.rs`。
```

---

## 手动快速开始

### 方式一：Windows 开箱即用（推荐）

1. **下载并启动本地接收端**
   - 前往 [Releases](https://github.com/jarxunlai/wisp-bridge/releases) 下载最新 `wisp-bridge-windows-x64.zip` 并解压到任意固定目录。
   - 在解压目录打开 PowerShell，执行以下命令配置**开机无黑框静默自启**并立即启动服务：
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
     ```
     *(若不想开机自启，平时双击 `start-background.vbs` 即可后台无窗口运行；卸载自启执行 `powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 -Uninstall`。)*

2. **安装浏览器油猴脚本**
   - 确保浏览器（Edge / Chrome / Firefox）已安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
   - **注意（Edge / Chrome 新版必看）**：进入 `edge://extensions`（或 `chrome://extensions`）→ 点开 Tampermonkey **「详细信息」** → 开启 **「允许用户脚本」（Allow User Scripts）**（或开启扩展页的「开发人员模式」）。
   - 本地服务启动后，直接在浏览器访问以下任一链接即可一键安装脚本：
     - 本地直连安装（支持自动升级）：`http://127.0.0.1:19421/wisp-study-bridge.user.js`
     - GitHub Raw 安装：[点击安装 `wisp-study-bridge.user.js`](https://raw.githubusercontent.com/jarxunlai/wisp-bridge/main/wisp-study-bridge.user.js)

3. **在期刊页面一键入库**
   - 打开任意学术文献页面，点击右下角半透明 **`W`** 圆标展开面板，确认目标库与勾选文件，点击 **「一键送入 Wisp Study」**。
   - 若页面底部的补充材料属于滚动懒加载或需点击展开的手风琴面板，展开后点浮窗右上角 **`↻`** 即可重新扫描；也可将任意深层下载链接直接拖入或粘贴至面板底部输入框。

---

### 方式二：从源码编译（Windows / macOS / Linux）

需安装 Rust（`1.85+`，支持 Rust 2024 Edition）：

```bash
git clone https://github.com/jarxunlai/wisp-bridge.git
cd wisp-bridge
cargo build --release --locked
```

编译产物位于 `target/release/wisp_bridge`（Windows 下为 `wisp_bridge.exe`）：

```bash
# 默认监听 127.0.0.1:19421
./target/release/wisp_bridge

# 后台静默模式或自定义端口
./target/release/wisp_bridge --quiet --port 19421

# macOS 注册浏览器面板「启动本地服务」按需唤起协议（wisp-bridge://，不常驻后台）
chmod +x ./install-launcher-macos.sh
./install-launcher-macos.sh
# 卸载：./install-launcher-macos.sh --uninstall
```

---

## 常见问题与实用技巧

### 1. 写入成功后，已经打开的 Wisp Study 界面需要手动刷新吗？
在 **Wisp Study v0.26.0+** 中**无需任何手动操作**：当你从浏览器切回 Wisp Study 桌面窗口时，客户端会自动检测文献库变更并立即显示新文献和附件。

### 2. 提示「尚未生成 cli.json」或「检测到旧版 Wisp Study」怎么办？
`wisp_bridge v0.4.0+` 通过 Wisp Study 官方扩展约定（`contract: 1`）写入文献库。请将 Wisp Study 升级至 **v0.26.0 或更高版本**并启动一次桌面端（会自动在配置目录生成 `cli.json`）；若是自定义编译环境，也可通过 `--wisp <path>` 或环境变量 `WISP_BIN` 指定 `wisp` 可执行文件路径。

### 3. 个别文件拉取失败如何排查？
点击网页浮窗右上角的 **`📋`** 按钮（或访问 `http://127.0.0.1:19421/logs`），即可查看每次拉取的请求链路、HTTP 状态码、重试次数、`Content-Type` 以及异常响应首部预览；本地同时落盘于 `logs/bridge.log` 与 `logs/bridge.jsonl`。

---

## 目录结构

```text
wisp-bridge/
├── Cargo.toml                  # 纯 Rust 轻量包配置（零上游内部库依赖）
├── Cargo.lock                  # 锁定完整依赖树，保证可复现构建
├── src/
│   └── main.rs                 # 本地 HTTP 接收端、wisp mcp 连接池、魔数校验、审稿嗅探与端到端测试
├── wisp-study-bridge.user.js   # Tampermonkey 浏览器端脚本（Shadow DOM 可拖拽贴边浮窗）
├── start-background.vbs        # Windows 无窗口静默启动器
├── install-autostart.ps1       # Windows 开机自启安装 / 卸载脚本
├── install-launcher-macos.sh   # macOS wisp-bridge:// 按需唤起协议安装脚本
├── docs/video/                 # 科普视频成片、字幕、分镜稿及可复现的动画 / 配音 / 渲染源码
└── LICENSE                     # MIT 开源许可证
```

## License

本项目基于 [MIT License](LICENSE) 开源。致敬 [xuzhougeng/WispStudy](https://github.com/xuzhougeng/WispStudy)。
