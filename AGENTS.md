# Repository Instructions

适用于 `wisp-bridge` 仓库的日常开发、测试与发版约束。

## Worktree 与目录边界（强制）

- **Worktree 必须建在仓库子目录内**：所有 Git worktree 统一创建在本仓库下的 `.worktrees/<slug>/`（例如 `git worktree add -b <branch> .worktrees/<slug> main`），**严禁**建立在仓库外部（如 `F:\project\Development\` 顶层或同级兄弟目录），以免影响上级目录结构。
- `.worktrees/` 已列入 `.gitignore`；由于 `Cargo.toml` 声明了独立的空 `[workspace]`，在 `.worktrees/<slug>/` 内可直接独立运行 `cargo` 命令。
- 分支合并或任务结束后，及时执行 `git worktree remove .worktrees/<slug>` 与 `git branch -d <branch>` 清理子目录和临时分支。
- 打包或排障如需仓库外临时暂存目录，遵循上级约定写入 `F:\project\Development\temp\<task-slug>\` 并在任务完成后删除。

## 产品边界与依赖约束

- 本项目保持「Tampermonkey 油猴脚本（`wisp-study-bridge.user.js`）+ 本地 `127.0.0.1:19421` 轻量接收端（`src/main.rs`）」的零侵入伴侣架构。
- **严禁直接读写 SQLite 或重新引入 `wisp_core` / `wisp_net`**：自 `v0.4.0` 起统一通过 Wisp Study 官方扩展约定（`cli.json` 发现 + `wisp mcp` `contract: 1` 的 `list_libraries` / `find_paper` / `add_paper` / `add_files`）交互，不直接打开 `wisp-paper.sqlite`、`session.json` 或 `settings.json`，并在 Windows 下对子进程强制附带 `CREATE_NO_WINDOW` 与空闲超时自动释放。

## 构建、测试与发版

- 构建与检查统一附带 `--locked`：
  - `cargo clippy --locked --all-targets -- -D warnings`
  - `cargo test --locked`
  - `cargo build --release --locked`
- 升级版本号时，同步更新 `Cargo.toml`、`Cargo.lock` 与 `wisp-study-bridge.user.js` 顶部的 `@version`。
- 本机后台服务默认运行仓库根目录下的 `wisp_bridge.exe --quiet`（监听 `127.0.0.1:19421`，由开机自启快捷方式经 `start-background.vbs` 拉起）；更新根目录 `wisp_bridge.exe` 前先停止运行中的 `wisp_bridge` 进程，覆盖后重新拉起并校验 `/status` 返回新版本号。
- GitHub Release 产物保持两项：`wisp-bridge-windows-x64.zip`（根目录扁平包含 `wisp_bridge.exe`、`wisp-study-bridge.user.js`、`install-autostart.ps1`、`start-background.vbs`、`README.md`、`LICENSE`）以及单独的 `wisp-study-bridge.user.js`。
