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

- **对 Wisp Study 零侵入、零内部库耦合**：完全独立运行，不修改 Wisp Study 源码、不直接读写 `wisp-paper.sqlite` / `settings.json`，仅通过 Wisp Study 官方扩展约定（`cli.json` + `wisp mcp` `contract: 1`）通信，接收端会检查接口版本是否兼容。
- **一键抓取四类核心材料**：
  - **正文 PDF（`fulltext`）**：自动解包 ScienceDirect（`sciencedirectassets.com` 签名流）、Wiley（`/epdf/` → `/pdfdirect/`）等 HTML 阅读器外壳页；
  - **同行评议（Peer Review）**：根据链接上下文与 PDF 首页流文本轻量嗅探自动识别审稿意见与作者回复信，写入 `同行评议 · <出版商> · <说明>` 备注；
  - **补充表格（Supplementary Tables）**：原生校验 `.xlsx` / `.xlsm` / `.csv` / `.tsv` 结构并自动标注 `补充表格 · ...`；
  - **补充材料（Supplements）**：自动合并 BMJ / HighWire 等平台的同源双链接，过滤参考文献与网页插图噪声。
- **核对正文与补充文件**。面板先查询当前文献库，按正文、同行评议、表格、方法、报告摘要等分组。已存齐的分组默认收起。自动勾选前 12 份符合偏好的缺失附件。视频、压缩包、图片默认按需选择，可在「选择偏好」中保存习惯。备注优先使用网页表格标题与说明，保留附件原始文件名。
- **跨标签页关联论文**。脚本在油猴存储中短期缓存最近 24 篇论文的关联信息，有效期 30 分钟。PDF 页按候选链接、DOI、出版商文章编号匹配。遇到不明确的下载页，点「关联论文」，输入 DOI、PMID 或完整标题后查询。确认目标库、匹配条目与文件角色，再决定是否入库。
- **固定目标与分批提交**。点击发送时固定目标库、论文、文件和备注。下载过程中可跳过当前文件或停止后续下载，已经提交的批次会保留。正文单独提交，附件每批最多 6 份，按约 32 MiB 原始数据拆批，更大的单个文件独立提交。单文件上限 144 MiB，预留 Base64 和 JSON 空间。更大的文件请直接在 Wisp 中导入。
- **区分已保存与已提取文字**。面板会列出 Wisp 返回文字提取异常的文件，可复制清单后核查或自行 OCR。Bridge 不自动执行 OCR。
- **「微信学习法」公众号推文一键归档**：原生支持微信公众号文章页（`mp.weixin.qq.com`，含常规富文本推文、mdnice 代码排版及图文轮播笔记），自动提取公众号名称、原创作者、精确发布时间、「阅读原文」链接与文中提及 DOI，将多级嵌套正文、R/Python 代码块、表格与公式解析为结构化 **Markdown 正文（`fulltext`）** 直接送入 Wisp Study（支持全文检索与 AI 问答），并可选勾选保存推文高清配图。
- **极简可拖拽贴边浮窗与分级关闭选项**：默认折叠为 `36×36px` 半透明小圆标 `W`，支持全屏自由拖拽、拖至左右边缘**吸边半隐身**、`Esc` 一键折叠与候选列表单独收起；点击右上角 `✕`（或右键悬浮球）弹出「收起小圆标 / 贴边半隐身 / 本次关闭直到下次访问 / 当前网站禁用 / 永久禁用」选项，避免误触消失，并可随时通过油猴菜单或面板内一键恢复。
- **下载恢复与诊断**。网络繁忙时按 429 或 502–504 退避。遇到权限或验证页时可直接打开文件、换链接或选择已下载文件，点「仅重试此文件」单独补齐。单次文件拉取的等待上限为 180 秒。
- **本机入库记录**。访问 [本机记录页](http://127.0.0.1:19421/logs) 按文献库、论文、站点、文件名和状态筛选。状态来自本地日志，可点击「核对当前文件」或「核对筛选结果」只读检查当前库。疑似重复按同库正文格式和大小提示，程序不会自动合并或删除。

### 0.6.1 升级注意事项

Windows 版增加登录启动、有限次数的异常恢复和独立运行日志。**升级前停止旧版，替换文件后重新运行新版 `install-autostart.ps1`**。安装程序会先验证计划任务和监听端口，再移除本目录的旧登录快捷方式。只替换 EXE 无法启用新的后台恢复机制。

浮窗现在区分本地接收端未连接、查库超时和 Wisp Study 返回的错误。「重新连接」只会重新查库，保留目标库、手工勾选、备注和拖入的文件。若写入时断线，请先核对已存文件，再决定是否补齐。

接收端内嵌同版本脚本。升级接收端后，在装有 Tampermonkey 的浏览器中打开 [本机脚本](http://127.0.0.1:19421/wisp-study-bridge.user.js) 更新并刷新已打开的文章页。脚本和接收端版本不同时，面板会提示。

老版本创建的占位标题条目和入库错误需要在 Wisp Study 中人工核对，建议先检查「核对标题」「疑似重复」和「缺少正文」。切勿仅凭文件大小删除文献。

诊断页渲染旧记录时会过滤 URL 参数，新写入的 `bridge.log` 和 `bridge.jsonl` 同样过滤查询参数、URL 凭据和响应正文预览。历史磁盘文件未重写，可能包含签名地址。向外部反馈请使用「复制脱敏报告」，发送前仍请核对内容。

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
> - 本地接收端仅绑定回环地址 `127.0.0.1:19421`，API 接口 `/status`、`/ingest` 和 `/log` 校验自定义扩展头 `X-Wisp-Bridge: wisp-local-v1`，缺少该头时返回 `403 Forbidden`。同机浏览器可直接访问 `/logs` 及安装脚本，日志页仍显示文献标题和库名。

---

## 🤖 给 AI Agent 的一键安装与更新 Prompt（复制即用）

如果你正在使用 **Codex、Claude Code、Antigravity、Cursor、Windsurf、ChatGPT Agent** 或任何具备终端 / 浏览器操作能力的 AI 助手，直接复制下方对应 Prompt 发给它即可全自动完成安装、升级或排障。

### 1. 首次全自动安装（或覆盖更新到最新版）

```text
请帮我在本机安装或更新开源项目 Wisp Bridge（https://github.com/jarxunlai/wisp-bridge），并完成端到端联调验证：

1. 检查已有安装：
   - 检查当前用户的 Windows 计划任务 `WispStudyBridge-<用户名>-19421`、运行中的 `wisp_bridge` 路径或旧版启动项 `WispStudyBridge.lnk`。在原目录升级，保留原有的 `logs/`。确认无导入任务后，0.6.1 起先运行原目录的 `.\install-autostart.ps1 -Stop`，更早的版本只停止该目录的接收端进程。
   - 若为全新安装，默认安装到用户目录下的 `.wisp-bridge` 文件夹（例如 Windows 的 `%USERPROFILE%\.wisp-bridge` 或 macOS/Linux 的 `~/.wisp-bridge`）。

2. 获取并启动本地接收端（监听 `127.0.0.1:19421`）：
   - Windows 优先路径（免编译）：通过 GitHub Releases 下载最新版的 `wisp-bridge-windows-x64.zip`（https://github.com/jarxunlai/wisp-bridge/releases/latest），解压至安装目录，保持压缩包内的脚本与接收端配套。执行 `powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1` 配置无黑框开机静默自启并立即在后台拉起 `wisp_bridge.exe --quiet`。
   - macOS / Linux（或本地已装 Rust 且希望直接从源码构建）：`git clone https://github.com/jarxunlai/wisp-bridge.git`（若已存在则 `git pull --ff-only`），执行 `cargo build --release --locked`，并在后台启动 `wisp_bridge --quiet`。

3. 本地服务自检（必须验证通过）：
   - 验证不带请求头访问 `http://127.0.0.1:19421/status` 返回 `HTTP 403`；
   - 验证携带请求头 `X-Wisp-Bridge: wisp-local-v1` 访问 `http://127.0.0.1:19421/status` 返回 `"ok": true`，并向我汇报识别到的 `wisp` 路径与版本（`wispPath` / `wispVersion` / `contract`）以及文献库列表（`libraries`）。

4. 浏览器 Tampermonkey 脚本安装 / 更新：
   - 如果你有浏览器操作工具：请在浏览器中打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js`，协助触发或点击 Tampermonkey 的「安装 / 重新安装 / 更新」按钮；若浏览器尚未安装 Tampermonkey，或 Edge / Chrome 尚未在扩展管理页开启 Tampermonkey 的「允许用户脚本（Allow User Scripts）/ 开发人员模式」，请明确提示我开启。
   - 如果你只有终端权限：请直接调用系统默认浏览器打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js`（Windows 用 `Start-Process`，macOS 用 `open`，Linux 用 `xdg-open`），提醒我在弹出的 Tampermonkey 页面点一下「安装 / 更新」即可。
```

### 2. 日常快速同步上游更新 Prompt

```text
请帮我将本机的 Wisp Bridge 更新到 https://github.com/jarxunlai/wisp-bridge 的最新版本：
1. 找到本机当前运行的 `wisp_bridge` 所在目录。确认无导入任务后，Windows 0.6.1 起先执行原目录的 `.\install-autostart.ps1 -Stop`，更早的版本只停止该目录的旧进程。
2. Windows 下拉取最新 GitHub Release 的 `wisp-bridge-windows-x64.zip` 覆盖更新并使用包内的配套脚本（或如果是 Git 克隆目录，执行 `git pull --ff-only` 并重新 `cargo build --release --locked` 更新可执行文件）；
3. Windows 执行新版 `.\install-autostart.ps1` 安装并立即启动登录任务，其他平台重新启动 `wisp_bridge --quiet`。校验 `http://127.0.0.1:19421/status`（带头 `X-Wisp-Bridge: wisp-local-v1`）在线后，用浏览器打开 `http://127.0.0.1:19421/wisp-study-bridge.user.js` 让我一键完成油猴脚本升级。
```

### 3. 遇到个别新期刊抓不到时的 AI 自动读日志排障 Prompt

```text
我刚在浏览器用 Wisp Bridge 抓取某篇期刊文献时遇到了漏抓或报错。请你直接读取 Wisp Bridge 安装目录下的 `logs/bridge.log` 和 `logs/bridge.jsonl`（或检查 `http://127.0.0.1:19421/logs`），根据候选链接快照、HTTP 状态码、跳转目标和错误分类定位原因，并优化 `wisp-study-bridge.user.js` 或 `src/main.rs`。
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
     计划任务仅在当前用户登录时运行，无需保存密码。未安装任务时，双击 `start-background.vbs` 可单次运行，不会注册任务。停止、恢复和卸载命令见下方常见问题。

2. **安装浏览器油猴脚本**
   - 确保浏览器（Edge / Chrome / Firefox）已安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
   - **注意（Edge / Chrome 新版必看）**：进入 `edge://extensions`（或 `chrome://extensions`）→ 点开 Tampermonkey **「详细信息」** → 开启 **「允许用户脚本」（Allow User Scripts）**（或开启扩展页的「开发人员模式」）。
   - 本地服务启动后，直接在浏览器访问以下任一链接即可一键安装脚本：
     - 本地直连安装（支持自动升级）：`http://127.0.0.1:19421/wisp-study-bridge.user.js`
     - 离线安装可直接使用同版安装包里的 `wisp-study-bridge.user.js`。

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
```

---

## 常见问题与实用技巧

### 1. 写入成功后，已经打开的 Wisp Study 界面需要手动刷新吗？
在 **Wisp Study v0.26.0+** 中**无需任何手动操作**：当你从浏览器切回 Wisp Study 桌面窗口时，客户端会自动检测文献库变更并立即显示新文献和附件。

### 2. 提示「尚未生成 cli.json」或「检测到旧版 Wisp Study」怎么办？
`wisp_bridge v0.4.0+` 通过 Wisp Study 官方扩展约定（`contract: 1`）写入文献库。请将 Wisp Study 升级至 **v0.26.0 或更高版本**并启动一次桌面端（会自动在配置目录生成 `cli.json`）；若是自定义编译环境，也可通过 `--wisp <path>` 或环境变量 `WISP_BIN` 指定 `wisp` 可执行文件路径。

### 3. 个别文件拉取失败如何排查？
点击网页浮窗右上角的 **`📋`** 按钮（或访问 `http://127.0.0.1:19421/logs`），即可查看每次拉取的请求链路、HTTP 状态码、重试次数、`Content-Type` 以及错误分类；本地同时落盘于 `logs/bridge.log` 与 `logs/bridge.jsonl`。

### 4. Windows 上如何管理后台和排查断线？

登录任务运行 `start-background.vbs` 并等待接收端结束。接收端非零退出后，启动器依次等待 2、5、15 秒，最多重启 3 次。连续存活两分钟后重置次数。计划任务另有针对任务执行失败的重试设置。只在系统成功启动任务并且启动器仍能运行时，才有进程级自动恢复。重启不会重发论文或文件。

请在安装目录的 PowerShell 中执行。主动停止前先等入库结束，直接在任务管理器结束 EXE 可能触发恢复。

| 操作 | 命令 |
| --- | --- |
| 安装、修复或升级后重新注册 | `.\install-autostart.ps1` |
| 停止并停用任务，重新登录后也保持停止 | `.\install-autostart.ps1 -Stop` |
| 恢复已安装的任务 | `.\install-autostart.ps1 -Start` 或双击 `start-background.vbs` |
| 停止并卸载自启，保留文件和日志 | `.\install-autostart.ps1 -Uninstall` |

若浮窗提示本地接收端未连接，先恢复任务，再点「重新连接」。如果提示 Bridge 已连接，请根据 Wisp Study 的具体错误处理。运行记录在 `logs/runtime.jsonl`，包含 UTC 时间、版本、程序路径、PID、监听端口、启动错误，以及启动器能观察到的退出码和下次重试间隔。文件超过 1 MiB 后，接收端下次写入时保留一份 `.old`。整棵进程树同时终止、断电等情况可能没有退出码。日志与论文入库记录分开，分享前请隐去本机路径。

---

## 开发验证

```powershell
node --test tests/*.test.cjs
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
# Windows PowerShell 7，可选。在独立目录和端口注册临时任务，实测恢复后卸载
.\tests\autostart.ps1
```

浏览器脚本与日志页测试使用 Node.js 内置测试框架，无需安装 npm 依赖。Rust 测试使用模拟 MCP 服务。如果已安装兼容的 Wisp，还会通过 `--data-dir` 启用独立测试库验证 PDF、附件和微信 Markdown。更新油猴脚本后需重新编译接收端。

## 目录结构

```text
wisp-bridge/
├── Cargo.toml                  # 纯 Rust 轻量包配置（零上游内部库依赖）
├── Cargo.lock                  # 锁定完整依赖树，保证可复现构建
├── src/
│   └── main.rs                 # 本地 HTTP 接收端、wisp mcp 连接池、魔数校验、审稿嗅探与端到端测试
├── src/identity.rs             # 论文匹配和附件归属校验
├── src/diagnostics.rs          # 统一清洗与诊断记录
├── src/runtime.rs              # 接收端运行日志
├── src/logs.html               # 本地入库记录与核对页面
├── tests/                      # 离线脚本与日志页面回归测试
├── wisp-study-bridge.user.js   # Tampermonkey 浏览器端脚本（Shadow DOM 可拖拽贴边浮窗）
├── start-background.vbs        # Windows 无窗口静默启动器
├── install-autostart.ps1       # Windows 开机自启安装 / 卸载脚本
├── docs/video/                 # 科普视频成片、字幕、分镜稿及可复现的动画 / 配音 / 渲染源码
└── LICENSE                     # MIT 开源许可证
```

## License

本项目基于 [MIT License](LICENSE) 开源。致敬 [xuzhougeng/WispStudy](https://github.com/xuzhougeng/WispStudy)。
