use anyhow::{Context, Result, anyhow, bail};
use flate2::read::{DeflateDecoder, ZlibDecoder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

const DEFAULT_PORT: u16 = 19421;
const BRIDGE_HEADER: &str = "wisp-local-v1";
const SUPPORTED_CONTRACT: u32 = 1;
const MCP_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BODY_BYTES: usize = 200 << 20; // 200 MB
const NOTE_MAX_CHARS: usize = 200;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct IngestRequest {
    library_id: String,
    paper_id: String,
    lookup_metadata: Option<bool>,
    paper: IncomingPaper,
    files: Vec<IncomingFile>,
    client_traces: Vec<Value>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct IncomingPaper {
    title: String,
    authors: String,
    journal: String,
    year: Option<i32>,
    doi: String,
    pmid: String,
    url: String,
    abstract_text: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct IncomingFile {
    url: String,
    file_name: String,
    kind: String,
    note: String,
    role_hint: String,
    link_text: String,
    data_base64: String,
    trace: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryFile {
    wisp: Option<PathBuf>,
    #[serde(default)]
    app_version: String,
    contract: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ResolvedWisp {
    path: PathBuf,
    app_version: Option<String>,
    contract: Option<u32>,
}

#[derive(Clone, Debug)]
struct McpServerMeta {
    wisp_path: PathBuf,
    app_version: String,
    contract: u32,
}

struct ActiveMcp {
    resolved: ResolvedWisp,
    app_version: String,
    contract: u32,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<Mutex<String>>,
    next_id: u64,
    last_used: Instant,
}

struct McpPool {
    cli_override: Option<PathBuf>,
    idle_timeout: Duration,
    inner: Mutex<Option<ActiveMcp>>,
}

struct RawHttp {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct TempStagingDir {
    dir: PathBuf,
}

impl TempStagingDir {
    fn create() -> Result<Self> {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("wisp-bridge-{pid}-{nanos}-{seq}"));
        std::fs::create_dir_all(&dir).with_context(|| format!("无法创建临时目录 {}", dir.display()))?;
        Ok(Self { dir })
    }
}

impl Drop for TempStagingDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct StagedFile {
    temp_path: PathBuf,
    actual_kind: &'static str,
    save_name: String,
    note: String,
    origin_url: String,
    source: String,
}

fn main() -> Result<()> {
    let mut port = std::env::var("WISP_BRIDGE_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(DEFAULT_PORT);
    let mut quiet = false;
    let mut wisp_override: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" | "-p" => {
                port = args.next().and_then(|v| v.parse().ok()).ok_or_else(|| anyhow!("--port 需要 1–65535 的端口号"))?;
            }
            "--wisp" | "-w" => {
                let p = args.next().ok_or_else(|| anyhow!("--wisp 需要指定 wisp 可执行文件路径"))?;
                wisp_override = Some(PathBuf::from(p));
            }
            "--quiet" | "-q" => quiet = true,
            "--version" | "-V" => {
                println!("wisp_bridge {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" | "-h" => {
                println!(
                    "Wisp Study Local Browser Bridge v{}\nUsage: wisp_bridge [--port 19421] [--wisp <path>] [--quiet]",
                    env!("CARGO_PKG_VERSION")
                );
                return Ok(());
            }
            other => bail!("未知参数：{other}"),
        }
    }

    let addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&addr).with_context(|| format!("无法监听 {addr}（可能已有另一个 wisp_bridge 正在运行）"))?;
    let mcp = Arc::new(McpPool::new(wisp_override, MCP_IDLE_TIMEOUT));
    McpPool::spawn_idle_reaper(&mcp);

    if !quiet {
        println!("Wisp Study Bridge v{} 已启动：http://{addr}", env!("CARGO_PKG_VERSION"));
        match resolve_wisp_binary(mcp.cli_override.as_deref()) {
            Ok(w) => println!(
                "已定位 wisp：{}（版本：{}）",
                w.path.display(),
                w.app_version.as_deref().unwrap_or("待握手确认")
            ),
            Err(err) => println!("提示：{err:#}"),
        }
        println!("请在浏览器（Tampermonkey）打开文献页面点击右下角「W」浮标即可一键入库。按 Ctrl+C 退出。");
    }

    let req_lock = Arc::new(Mutex::new(()));
    for stream in listener.incoming().flatten() {
        let req_lock = req_lock.clone();
        let mcp = mcp.clone();
        std::thread::spawn(move || {
            let _ = handle_connection(stream, &req_lock, &mcp, quiet);
        });
    }
    Ok(())
}

impl McpPool {
    fn new(cli_override: Option<PathBuf>, idle_timeout: Duration) -> Self {
        Self {
            cli_override,
            idle_timeout,
            inner: Mutex::new(None),
        }
    }

    fn spawn_idle_reaper(pool: &Arc<Self>) {
        let weak = Arc::downgrade(pool);
        let tick = (pool.idle_timeout / 4).clamp(Duration::from_millis(40), Duration::from_secs(15));
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(tick);
                let Some(pool) = weak.upgrade() else { break };
                let expired = {
                    let mut guard = pool.inner.lock().unwrap_or_else(|p| p.into_inner());
                    if guard.as_ref().is_some_and(|a| a.last_used.elapsed() >= pool.idle_timeout) {
                        guard.take()
                    } else {
                        None
                    }
                };
                if let Some(active) = expired {
                    shutdown_active(active);
                }
            }
        });
    }

    fn call_tool(&self, name: &str, arguments: Value) -> Result<(Value, McpServerMeta)> {
        let resolved = resolve_wisp_binary(self.cli_override.as_deref())?;
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());

        if let Some(existing) = guard.as_mut() {
            let stale_target = existing.resolved != resolved;
            let timed_out = existing.last_used.elapsed() >= self.idle_timeout;
            let exited = !matches!(existing.child.try_wait(), Ok(None));
            if (stale_target || timed_out || exited)
                && let Some(old) = guard.take()
            {
                shutdown_active(old);
            }
        }

        let reused = guard.is_some();
        if guard.is_none() {
            *guard = Some(spawn_mcp_session(&resolved)?);
        }

        let first_try = send_tool_rpc(guard.as_mut().expect("session initialized"), name, &arguments);
        match first_try {
            Ok(val) => {
                let active = guard.as_mut().expect("session alive");
                active.last_used = Instant::now();
                let meta = McpServerMeta {
                    wisp_path: active.resolved.path.clone(),
                    app_version: active.app_version.clone(),
                    contract: active.contract,
                };
                Ok((val, meta))
            }
            Err(RpcError::Transport(err)) if reused => {
                if let Some(dead) = guard.take() {
                    shutdown_active(dead);
                }
                let mut fresh = spawn_mcp_session(&resolved).with_context(|| format!("wisp mcp 断线重连失败（上次传输异常：{err:#}）"))?;
                let res = send_tool_rpc(&mut fresh, name, &arguments);
                match res {
                    Ok(val) => {
                        fresh.last_used = Instant::now();
                        let meta = McpServerMeta {
                            wisp_path: fresh.resolved.path.clone(),
                            app_version: fresh.app_version.clone(),
                            contract: fresh.contract,
                        };
                        *guard = Some(fresh);
                        Ok((val, meta))
                    }
                    Err(RpcError::Transport(e)) => {
                        shutdown_active(fresh);
                        Err(e)
                    }
                    Err(RpcError::Tool(e)) => {
                        fresh.last_used = Instant::now();
                        *guard = Some(fresh);
                        Err(e)
                    }
                }
            }
            Err(RpcError::Transport(err)) => {
                if let Some(dead) = guard.take() {
                    shutdown_active(dead);
                }
                Err(err)
            }
            Err(RpcError::Tool(err)) => {
                if let Some(active) = guard.as_mut() {
                    active.last_used = Instant::now();
                }
                Err(err)
            }
        }
    }

    #[cfg(test)]
    fn has_active_session(&self) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(active) = guard.as_mut() {
            matches!(active.child.try_wait(), Ok(None))
        } else {
            false
        }
    }

    #[cfg(test)]
    fn shutdown_now(&self) {
        let taken = self.inner.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(active) = taken {
            shutdown_active(active);
        }
    }
}

enum RpcError {
    Transport(anyhow::Error),
    Tool(anyhow::Error),
}

fn spawn_mcp_session(resolved: &ResolvedWisp) -> Result<ActiveMcp> {
    let mut cmd = Command::new(&resolved.path);
    cmd.arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().with_context(|| format!("无法启动 wisp mcp 子进程：{}", resolved.path.display()))?;
    let stdin = child.stdin.take().ok_or_else(|| anyhow!("无法获取 wisp mcp 标准输入"))?;
    let stdout = child.stdout.take().ok_or_else(|| anyhow!("无法获取 wisp mcp 标准输出"))?;
    let stderr = child.stderr.take().ok_or_else(|| anyhow!("无法获取 wisp mcp 标准错误"))?;

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    let stderr_sink = stderr_tail.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(std::result::Result::ok) {
            let mut buf = stderr_sink.lock().unwrap_or_else(|p| p.into_inner());
            if !buf.is_empty() {
                buf.push('\n');
            }
            buf.push_str(&line);
            if buf.len() > 2048 {
                let drain_to = buf.char_indices().find(|(i, _)| buf.len() - *i <= 1536).map_or(0, |(i, _)| i);
                buf.drain(..drain_to);
            }
        }
    });

    let mut active = ActiveMcp {
        resolved: resolved.clone(),
        app_version: resolved.app_version.clone().unwrap_or_default(),
        contract: resolved.contract.unwrap_or(0),
        child,
        stdin: Some(stdin),
        stdout: BufReader::new(stdout),
        stderr_tail,
        next_id: 2,
        last_used: Instant::now(),
    };

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {
                "name": "wisp-bridge",
                "version": env!("CARGO_PKG_VERSION")
            }
        }
    });

    let reply = match write_and_read_rpc(&mut active, &init_req) {
        Ok(r) => r,
        Err(err) => {
            let detail = stderr_note(&active.stderr_tail);
            shutdown_active(active);
            bail!("wisp mcp 初始化握手失败：{err:#}{detail}");
        }
    };

    if let Some(err_obj) = reply.get("error") {
        let msg = err_obj["message"].as_str().unwrap_or("未知 MCP 初始化错误").to_string();
        shutdown_active(active);
        bail!("wisp mcp 初始化返回错误：{msg}");
    }

    let server_info = &reply["result"]["serverInfo"];
    let app_version = server_info["version"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .or_else(|| resolved.app_version.clone())
        .unwrap_or_else(|| "未知版本".into());

    let Some(contract) = server_info["contract"].as_u64().and_then(|v| u32::try_from(v).ok()) else {
        shutdown_active(active);
        bail!(
            "检测到旧版 Wisp Study（v{app_version}），尚不支持对外扩展约定（contract v{SUPPORTED_CONTRACT}）。请将 Wisp Study 升级至 v0.26.0 或更高版本后再使用本版 wisp_bridge。"
        );
    };

    if contract != SUPPORTED_CONTRACT {
        shutdown_active(active);
        bail!(
            "当前 Wisp Study 对外约定版本为 v{contract}（应用 v{app_version}），而本版 wisp_bridge (v{}) 仅支持约定 v{SUPPORTED_CONTRACT}。为避免写坏文献库，请更新 wisp_bridge。",
            env!("CARGO_PKG_VERSION")
        );
    }

    active.app_version = app_version;
    active.contract = contract;

    let initialized_notif = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    });
    if let Err(err) = write_rpc_line(&mut active, &initialized_notif) {
        shutdown_active(active);
        bail!("发送 MCP initialized 通知失败：{err:#}");
    }

    Ok(active)
}

fn write_rpc_line(active: &mut ActiveMcp, msg: &Value) -> Result<()> {
    let stdin = active.stdin.as_mut().ok_or_else(|| anyhow!("wisp mcp 标准输入已关闭"))?;
    let mut line = serde_json::to_vec(msg)?;
    line.push(b'\n');
    stdin.write_all(&line).context("写入 wisp mcp 管道失败")?;
    stdin.flush().context("刷新 wisp mcp 管道失败")?;
    Ok(())
}

fn write_and_read_rpc(active: &mut ActiveMcp, msg: &Value) -> Result<Value> {
    write_rpc_line(active, msg)?;
    loop {
        let mut resp_line = String::new();
        let n = active.stdout.read_line(&mut resp_line).context("读取 wisp mcp 应答失败")?;
        if n == 0 {
            bail!("wisp mcp 子进程已退出（EOF）");
        }
        let trimmed = resp_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = serde_json::from_str(trimmed).with_context(|| format!("解析 wisp mcp JSON 应答失败：{trimmed}"))?;
        if parsed.get("id").is_none() {
            // Skip server notifications if any ever arrive.
            continue;
        }
        return Ok(parsed);
    }
}

fn send_tool_rpc(active: &mut ActiveMcp, name: &str, arguments: &Value) -> std::result::Result<Value, RpcError> {
    let req_id = active.next_id;
    active.next_id += 1;
    let req = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments
        }
    });

    let reply = write_and_read_rpc(active, &req).map_err(|e| {
        let detail = stderr_note(&active.stderr_tail);
        RpcError::Transport(anyhow!("{e:#}{detail}"))
    })?;

    if let Some(err_obj) = reply.get("error") {
        let msg = err_obj["message"].as_str().unwrap_or("未知协议错误");
        return Err(RpcError::Tool(anyhow!("wisp mcp 调用 {name} 协议错误：{msg}")));
    }

    let result = &reply["result"];
    if result["isError"].as_bool() == Some(true) {
        let msg = result["content"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|c| c["text"].as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("wisp 工具执行失败");
        return Err(RpcError::Tool(anyhow!("{msg}")));
    }

    if !result["structuredContent"].is_null() {
        return Ok(result["structuredContent"].clone());
    }
    if let Some(text) = result["content"].as_array().and_then(|a| a.first()).and_then(|c| c["text"].as_str())
        && let Ok(val) = serde_json::from_str::<Value>(text)
    {
        return Ok(val);
    }
    Ok(json!({}))
}

fn stderr_note(stderr_tail: &Arc<Mutex<String>>) -> String {
    let s = stderr_tail.lock().unwrap_or_else(|p| p.into_inner()).trim().to_string();
    if s.is_empty() { String::new() } else { format!("（stderr: {s}）") }
}

fn shutdown_active(mut active: ActiveMcp) {
    // Drop stdin first so `wisp mcp` sees clean EOF on stdin and exits 0 immediately.
    drop(active.stdin.take());
    for _ in 0..25 {
        if matches!(active.child.try_wait(), Ok(Some(_)) | Err(_)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = active.child.kill();
    let _ = active.child.wait();
}

fn config_dirs() -> Vec<PathBuf> {
    if let Ok(home) = std::env::var("WISP_STUDY_HOME")
        && !home.trim().is_empty()
    {
        return vec![PathBuf::from(home.trim())];
    }
    let mut out = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA")
            && !appdata.trim().is_empty()
        {
            let base = PathBuf::from(appdata);
            out.push(base.join("WispStudy"));
            out.push(base.join("WispPaper"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            let base = PathBuf::from(home).join("Library").join("Application Support");
            out.push(base.join("WispStudy"));
            out.push(base.join("WispPaper"));
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let base = std::env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()).map(|h| PathBuf::from(h).join(".config")));
        if let Some(base) = base {
            out.push(base.join("WispStudy"));
            out.push(base.join("WispPaper"));
        }
    }
    out
}

fn resolve_wisp_binary(cli_override: Option<&Path>) -> Result<ResolvedWisp> {
    if let Some(p) = cli_override {
        if p.is_file() {
            return Ok(ResolvedWisp { path: p.to_path_buf(), app_version: None, contract: None });
        }
        bail!("--wisp 指定的路径不存在或不是文件：{}", p.display());
    }

    if let Ok(env_bin) = std::env::var("WISP_BIN")
        && !env_bin.trim().is_empty()
    {
        let p = PathBuf::from(env_bin.trim());
        if p.is_file() {
            return Ok(ResolvedWisp { path: p, app_version: None, contract: None });
        }
        bail!("环境变量 WISP_BIN 指定的路径不存在或不是文件：{}", p.display());
    }

    let cfg_dirs = config_dirs();
    // Follow WispStudy's settings resolution: if WispStudy config folder exists, prefer it; otherwise fall back to legacy WispPaper.
    let ordered_dirs: Vec<&PathBuf> = if cfg_dirs.len() >= 2 && cfg_dirs[0].is_dir() {
        vec![&cfg_dirs[0], &cfg_dirs[1]]
    } else if cfg_dirs.len() >= 2 && cfg_dirs[1].is_dir() {
        vec![&cfg_dirs[1], &cfg_dirs[0]]
    } else {
        cfg_dirs.iter().collect()
    };

    let mut null_discovery_version: Option<String> = None;
    for dir in &ordered_dirs {
        let cli_json = dir.join("cli.json");
        let Ok(raw) = std::fs::read(&cli_json) else { continue };
        let Ok(disc) = serde_json::from_slice::<DiscoveryFile>(&raw) else { continue };

        if let Some(c) = disc.contract
            && c != SUPPORTED_CONTRACT
        {
            let ver = if disc.app_version.trim().is_empty() { "未知版本" } else { disc.app_version.trim() };
            bail!(
                "当前 Wisp Study 对外约定版本为 v{c}（应用 v{ver}），而本版 wisp_bridge (v{}) 仅支持约定 v{SUPPORTED_CONTRACT}。为避免写坏文献库，请更新 wisp_bridge。",
                env!("CARGO_PKG_VERSION")
            );
        }

        let app_ver = (!disc.app_version.trim().is_empty()).then(|| disc.app_version.trim().to_string());
        if let Some(wisp_path) = disc.wisp {
            if wisp_path.is_file() {
                return Ok(ResolvedWisp {
                    path: wisp_path,
                    app_version: app_ver,
                    contract: disc.contract,
                });
            }
        } else {
            null_discovery_version = app_ver;
        }
    }

    // When WISP_STUDY_HOME is explicitly set, keep resolution strictly isolated to that home.
    let isolated_home = std::env::var("WISP_STUDY_HOME").is_ok_and(|v| !v.trim().is_empty());
    if !isolated_home {
        for cand in default_install_candidates() {
            if cand.is_file() {
                return Ok(ResolvedWisp { path: cand, app_version: None, contract: None });
            }
        }
        if let Some(in_path) = find_in_system_path() {
            return Ok(ResolvedWisp { path: in_path, app_version: None, contract: None });
        }
    }

    if let Some(ver) = null_discovery_version {
        bail!("Wisp Study (v{ver}) 的 cli.json 中 wisp 路径为空，请确认安装包内包含 wisp 可执行文件，或设置环境变量 WISP_BIN。");
    }

    let has_legacy_settings = ordered_dirs.iter().any(|d| d.join("settings.json").is_file());
    if has_legacy_settings {
        bail!(
            "已检测到 Wisp Study 配置目录，但尚未生成 cli.json。请将 Wisp Study 升级至支持扩展约定 v1 的正式版（v0.26.0+）并启动一次客户端，或通过环境变量 WISP_BIN 指定 wisp 路径。"
        );
    }

    bail!("未找到 Wisp Study 的 wisp 命令行工具（cli.json 不存在）。请先安装并启动一次 Wisp Study（v0.26.0+），或通过环境变量 WISP_BIN 指定 wisp 路径。")
}

fn default_install_candidates() -> Vec<PathBuf> {
    let mut cands = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA")
            && !local.trim().is_empty()
        {
            let programs = PathBuf::from(local).join("Programs");
            cands.push(programs.join("WispStudy").join("wisp.exe"));
            cands.push(programs.join("Wisp Study").join("wisp.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles")
            && !pf.trim().is_empty()
        {
            cands.push(PathBuf::from(pf).join("WispStudy").join("wisp.exe"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        cands.push(PathBuf::from("/Applications/Wisp Study.app/Contents/MacOS/wisp"));
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            cands.push(PathBuf::from(home).join("Applications/Wisp Study.app/Contents/MacOS/wisp"));
        }
    }
    cands
}

fn find_in_system_path() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let bin_name = format!("wisp{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&path_var).map(|d| d.join(&bin_name)).find(|p| p.is_file())
}

fn handle_connection(mut stream: TcpStream, req_lock: &Mutex<()>, mcp: &Arc<McpPool>, quiet: bool) -> Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    let req = match read_http(&mut stream) {
        Ok(Some(req)) => req,
        Ok(None) => return Ok(()),
        Err(err) => {
            write_json(&mut stream, 400, &json!({"ok": false, "error": format!("{err:#}")}))?;
            return Ok(());
        }
    };

    let parsed_url = Url::parse(&format!("http://127.0.0.1{}", req.target)).unwrap_or_else(|_| Url::parse("http://127.0.0.1/").unwrap());
    let path = parsed_url.path();

    // Serve the userscript itself over loopback for 1-click Tampermonkey installation & updates.
    if req.method == "GET" && path == "/wisp-study-bridge.user.js" {
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
        let repo_from_target = exe_dir.as_deref().and_then(|d| d.parent()).and_then(|d| d.parent()).map(|d| d.join("wisp-study-bridge.user.js"));
        let candidates = [
            exe_dir.map(|d| d.join("wisp-study-bridge.user.js")),
            repo_from_target,
            Some(PathBuf::from("wisp-study-bridge.user.js")),
        ];
        let js = candidates
            .into_iter()
            .flatten()
            .find_map(|p| std::fs::read(&p).ok())
            .unwrap_or_else(|| include_bytes!("../wisp-study-bridge.user.js").to_vec());
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/javascript; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            js.len()
        )?;
        stream.write_all(&js)?;
        stream.flush()?;
        return Ok(());
    }

    // Serve local HTML diagnostic log viewer over loopback.
    if req.method == "GET" && path == "/logs" {
        let html = render_logs_html();
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            html.len()
        )?;
        stream.write_all(html.as_bytes())?;
        stream.flush()?;
        return Ok(());
    }

    // Only accept API requests carrying the extension header; blocks drive-by browser form/fetch CSRF.
    if req.headers.get("x-wisp-bridge").map(String::as_str) != Some(BRIDGE_HEADER) {
        write_json(&mut stream, 403, &json!({"ok": false, "error": "缺少 X-Wisp-Bridge 请求头，拒绝访问。"}))?;
        return Ok(());
    }

    let params: HashMap<String, String> = parsed_url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();

    let _guard = req_lock.lock().unwrap_or_else(|p| p.into_inner());
    let (status, body) = match (req.method.as_str(), path) {
        ("GET", "/status") => match handle_status(mcp, &params) {
            Ok(val) => (200, val),
            Err(err) => (
                503,
                json!({
                    "ok": false,
                    "bridgeOnline": true,
                    "bridgeVersion": env!("CARGO_PKG_VERSION"),
                    "error": format!("{err:#}")
                }),
            ),
        },
        ("POST", "/log") => match serde_json::from_slice::<Value>(&req.body) {
            Ok(entry) => {
                log_client_event(&entry);
                (200, json!({"ok": true, "logDir": logs_dir()}))
            }
            Err(err) => (400, json!({"ok": false, "error": format!("日志 JSON 解析失败：{err}")})),
        },
        ("POST", "/ingest") => match serde_json::from_slice::<IngestRequest>(&req.body)
            .context("请求 JSON 解析失败")
            .and_then(|r| handle_ingest(mcp, r))
        {
            Ok(val) => {
                if !quiet {
                    println!(
                        "[ingest] {} ({}) -> 保存 {} 个文件，跳过 {} 个，失败 {} 个",
                        val["paperTitle"].as_str().unwrap_or(""),
                        if val["paperAdded"].as_bool() == Some(true) { "新建条目" } else { "已有条目" },
                        val["saved"].as_array().map_or(0, Vec::len),
                        val["skipped"].as_array().map_or(0, Vec::len),
                        val["failed"].as_array().map_or(0, Vec::len),
                    );
                }
                (200, val)
            }
            Err(err) => {
                let ts = now_iso();
                append_log_record(
                    &json!({"ts": ts, "event": "ingest_error", "error": format!("{err:#}")}),
                    &format!("[{ts}] [INGEST_ERROR] {err:#}\n"),
                );
                (400, json!({"ok": false, "error": format!("{err:#}")}))
            }
        },
        _ => (404, json!({"ok": false, "error": format!("未知接口：{} {}", req.method, path)})),
    };
    write_json(&mut stream, status, &body)?;
    Ok(())
}

fn read_http(stream: &mut TcpStream) -> Result<Option<RawHttp>> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(None);
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_ascii_uppercase();
    let target = parts.next().unwrap_or("/").to_string();
    if method.is_empty() {
        return Ok(None);
    }

    let mut headers = HashMap::new();
    let mut header_bytes = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        header_bytes += n;
        if header_bytes > 64 << 10 {
            bail!("HTTP 请求头过大");
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let body = if headers.get("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked")) {
        read_chunked(&mut reader)?
    } else if let Some(len_str) = headers.get("content-length") {
        let len: usize = len_str.parse().context("无效的 Content-Length")?;
        if len > MAX_BODY_BYTES {
            bail!("请求体超过 200 MB 上限");
        }
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        Vec::new()
    };

    Ok(Some(RawHttp { method, target, headers, body }))
}

fn read_chunked(reader: &mut BufReader<&mut TcpStream>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        if reader.read_line(&mut size_line)? == 0 {
            break;
        }
        let hex = size_line.trim().split(';').next().unwrap_or("0");
        let chunk_len = usize::from_str_radix(hex, 16).context("无效的 chunk 长度")?;
        if chunk_len == 0 {
            let mut trailer = String::new();
            let _ = reader.read_line(&mut trailer);
            break;
        }
        if out.len() + chunk_len > MAX_BODY_BYTES {
            bail!("请求体超过 200 MB 上限");
        }
        let start = out.len();
        out.resize(start + chunk_len, 0);
        reader.read_exact(&mut out[start..])?;
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf)?;
    }
    Ok(out)
}

fn write_json(stream: &mut TcpStream, status: u16, body: &Value) -> Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let bytes = serde_json::to_vec(body)?;
    write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    )?;
    stream.write_all(&bytes)?;
    stream.flush()?;
    Ok(())
}

fn pick_library<'a>(libs: &'a [Value], requested: &str, open_lib: &str) -> Option<&'a Value> {
    let req_trim = requested.trim();
    if !req_trim.is_empty() {
        return libs
            .iter()
            .find(|l| l["id"].as_str() == Some(req_trim) || l["name"].as_str() == Some(req_trim));
    }
    if !open_lib.trim().is_empty()
        && let Some(active) = libs.iter().find(|l| l["id"].as_str() == Some(open_lib.trim()))
    {
        return Some(active);
    }
    libs.first()
}

fn clean_doi_param(raw: &str) -> String {
    let mut s = raw.trim();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
        "DOI:",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
            break;
        }
    }
    let s = s.trim_end_matches(['.', ',', ';', ')', ']']);
    let valid = s.starts_with("10.")
        && s.split_once('/').is_some_and(|(registrant, suffix)| {
            registrant.len() >= 4
                && registrant[3..].bytes().all(|b| b.is_ascii_digit() || b == b'.')
                && !suffix.is_empty()
        })
        && !s.chars().any(|c| c.is_whitespace() || c.is_control());
    if valid { s.to_string() } else { String::new() }
}

fn clean_pmid_param(raw: &str) -> String {
    let s = raw.trim();
    let s = s
        .strip_prefix("PMID:")
        .or_else(|| s.strip_prefix("pmid:"))
        .unwrap_or(s)
        .trim();
    if !s.is_empty() && s.len() <= 12 && s.bytes().all(|b| b.is_ascii_digit()) {
        s.to_string()
    } else {
        String::new()
    }
}

fn clean_title_for_find(raw: &str, has_id: bool) -> String {
    let t = strip_markup(raw);
    if t.is_empty() {
        return String::new();
    }
    let low = t.to_ascii_lowercase();
    let generic = matches!(
        low.as_str(),
        "pdf"
            | "pdf document"
            | "document"
            | "untitled"
            | "article"
            | "sciencedirect"
            | "wiley online library"
            | "just a moment..."
            | "微信公众平台"
            | "环境异常"
            | "验证"
    );
    if generic {
        return String::new();
    }
    let has_cjk = t.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
    let min_chars = if has_cjk { 2 } else { 6 };
    if !has_id && t.chars().count() < min_chars {
        return String::new();
    }
    t
}

fn build_find_args(lib_id: &str, raw_doi: &str, raw_pmid: &str, raw_title: &str) -> Option<Value> {
    let doi = clean_doi_param(raw_doi);
    let pmid = clean_pmid_param(raw_pmid);
    let title = clean_title_for_find(raw_title, !doi.is_empty() || !pmid.is_empty());
    if doi.is_empty() && pmid.is_empty() && title.is_empty() {
        return None;
    }
    let mut args = json!({ "library": lib_id });
    if !doi.is_empty() {
        args["doi"] = json!(doi);
    }
    if !pmid.is_empty() {
        args["pmid"] = json!(pmid);
    }
    if !title.is_empty() {
        args["title"] = json!(title);
    }
    Some(args)
}

fn handle_status(mcp: &McpPool, params: &HashMap<String, String>) -> Result<Value> {
    let (libs_res, meta) = mcp.call_tool("list_libraries", json!({}))?;
    let empty_libs = Vec::new();
    let libs = libs_res["libraries"].as_array().unwrap_or(&empty_libs);
    let open_lib = libs_res["openLibrary"].as_str().unwrap_or("");
    let requested_lib = params.get("library").map(String::as_str).unwrap_or("");
    let chosen = pick_library(libs, requested_lib, open_lib);
    let chosen_id = chosen.and_then(|l| l["id"].as_str()).unwrap_or("");

    let doi = params.get("doi").map(String::as_str).unwrap_or("");
    let pmid = params.get("pmid").map(String::as_str).unwrap_or("");
    let title = params.get("title").map(String::as_str).unwrap_or("");

    let mut matched = Value::Null;
    if !chosen_id.is_empty()
        && let Some(find_args) = build_find_args(chosen_id, doi, pmid, title)
        && let Ok((found, _)) = mcp.call_tool("find_paper", find_args)
        && !found["paper"].is_null()
    {
        let paper = &found["paper"];
        let empty_files = Vec::new();
        let files = found["files"].as_array().unwrap_or(&empty_files);
        let has_main = files.iter().any(|f| f["kind"].as_str() == Some("fulltext"));
        matched = json!({
            "id": paper["id"],
            "title": paper["title"],
            "fulltext": paper["fulltext"],
            "screening": paper["screening"],
            "inInbox": paper["inInbox"].as_bool().unwrap_or(false),
            "inTrash": paper["inTrash"].as_bool().unwrap_or(false),
            "matchedBy": found["matchedBy"],
            "hasMainPdf": has_main,
            "files": files,
        });
    }

    Ok(json!({
        "ok": true,
        "bridgeVersion": env!("CARGO_PKG_VERSION"),
        "wispVersion": meta.app_version,
        "contract": meta.contract,
        "wispPath": meta.wisp_path,
        "defaultLibrary": chosen_id,
        "openLibrary": libs_res["openLibrary"],
        "libraries": libs.iter().map(|l| {
            let id = l["id"].as_str().unwrap_or("");
            json!({
                "id": id,
                "name": l["name"],
                "papers": l["papers"].as_u64().unwrap_or(0),
                "active": !open_lib.is_empty() && id == open_lib,
                "draft": false,
            })
        }).collect::<Vec<_>>(),
        "matched": matched,
    }))
}

fn handle_ingest(mcp: &McpPool, req: IngestRequest) -> Result<Value> {
    let (libs_res, _) = mcp.call_tool("list_libraries", json!({}))?;
    let empty_libs = Vec::new();
    let libs = libs_res["libraries"].as_array().unwrap_or(&empty_libs);
    if libs.is_empty() {
        bail!("未找到任何 Wisp Study 文献库，请先在 Wisp Study 中创建一个文献库。");
    }
    let open_lib = libs_res["openLibrary"].as_str().unwrap_or("");
    let chosen = pick_library(libs, &req.library_id, open_lib)
        .ok_or_else(|| anyhow!("找不到指定的文献库：{}", req.library_id))?;
    let lib_id = chosen["id"].as_str().unwrap_or("").to_string();
    let lib_name = chosen["name"].as_str().unwrap_or("").to_string();

    let (paper, paper_added, existing_files) = resolve_or_create_paper(mcp, &lib_id, &req)?;
    let paper_id = paper["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("wisp 未返回有效的文献 ID"))?
        .to_string();
    let paper_title = paper["title"].as_str().unwrap_or("").to_string();

    let main_entry: Option<Value> = existing_files.iter().find(|f| f["kind"].as_str() == Some("fulltext")).map(|f| {
        json!({
            "resourceId": f["id"],
            "fileName": f["title"],
            "kind": f["kind"],
            "format": f["format"],
            "sizeBytes": f["sizeBytes"],
            "note": f["note"],
        })
    });

    let staging = TempStagingDir::create()?;
    let mut staged_list: Vec<StagedFile> = Vec::new();
    let mut staged_main: Option<(String, String)> = None;
    let mut saved = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();

    for (idx, item) in req.files.iter().enumerate() {
        if item.data_base64.trim().is_empty() {
            failed.push(json!({
                "url": item.url,
                "fileName": item.file_name,
                "reason": "缺少文件内容（请在浏览器页面内完成拉取后再提交）"
            }));
            continue;
        }
        let bytes = match decode_base64(&item.data_base64) {
            Ok(b) => b,
            Err(err) => {
                failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": format!("Base64 解码失败：{err}")}));
                continue;
            }
        };

        let want_main = item.kind == "fulltext";
        let req_ext = split_ext(&item.file_name).1;
        let is_text_main_req = want_main && matches!(req_ext.as_str(), "md" | "markdown" | "txt");
        let (clean_name, format) = match inspect_bytes(&item.url, &item.file_name, &bytes, want_main && !is_text_main_req) {
            Ok(pair) => pair,
            Err(reason) => {
                failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": reason}));
                continue;
            }
        };

        let is_fulltext_fmt = matches!(format.as_str(), "pdf" | "md");
        // Keep single-main-fulltext behavior: `wisp add_files` does not auto-demote a second `fulltext`, so filter here.
        if want_main && is_fulltext_fmt {
            if let Some(existing_main) = &main_entry
                && (existing_main["format"].as_str() == Some(format.as_str()) || format == "pdf")
            {
                skipped.push(existing_main.clone());
                continue;
            }
            if let Some((prev_main, prev_fmt)) = &staged_main
                && (prev_fmt == &format || format == "pdf")
            {
                skipped.push(json!({
                    "fileName": prev_main,
                    "kind": "fulltext",
                    "format": prev_fmt,
                    "sizeBytes": bytes.len(),
                    "note": "",
                }));
                continue;
            }
        }

        let actual_kind = if want_main && main_entry.is_none() && staged_main.is_none() && is_fulltext_fmt {
            "fulltext"
        } else {
            "supplement"
        };
        let save_name = if actual_kind == "fulltext" {
            if format == "pdf" {
                main_pdf_name_from_paper(&paper)
            } else {
                main_md_name_from_paper(&paper, &clean_name, &format)
            }
        } else {
            clean_name
        };
        let source = source_label(&item.url, &req.paper.url);

        let note = if actual_kind == "supplement" {
            if !item.note.trim().is_empty() {
                truncate_chars(item.note.trim(), NOTE_MAX_CHARS)
            } else {
                let page_peer = format == "pdf" && sniff_pdf_peer_review(&bytes);
                infer_note(item, &save_name, &format, &source, page_peer)
            }
        } else {
            String::new()
        };

        let temp_path = staging.dir.join(format!("part-{idx:03}.{format}"));
        if let Err(err) = std::fs::write(&temp_path, &bytes) {
            failed.push(json!({
                "url": item.url,
                "fileName": save_name,
                "reason": format!("写入本地临时文件失败：{err}")
            }));
            continue;
        }

        if actual_kind == "fulltext" {
            staged_main = Some((save_name.clone(), format.clone()));
        }
        staged_list.push(StagedFile {
            temp_path,
            actual_kind,
            save_name,
            note,
            origin_url: if item.url.trim().is_empty() {
                req.paper.url.trim().to_string()
            } else {
                item.url.trim().to_string()
            },
            source,
        });
    }

    if !staged_list.is_empty() {
        let batch_files: Vec<Value> = staged_list.iter().map(staged_to_json).collect();
        let batch_args = json!({
            "library": lib_id,
            "paperId": paper_id,
            "files": batch_files,
        });

        match mcp.call_tool("add_files", batch_args) {
            Ok((add_res, _)) => {
                collect_add_files_rows(&add_res, &mut saved, &mut skipped);
            }
            Err(batch_err) if staged_list.len() > 1 && !format!("{batch_err:#}").contains("回收站") => {
                // Fault-isolation fallback: if one exotic attachment failed inside `wisp add_files`, isolate it so valid siblings still land.
                for item in &staged_list {
                    let single_args = json!({
                        "library": lib_id,
                        "paperId": paper_id,
                        "files": [staged_to_json(item)],
                    });
                    match mcp.call_tool("add_files", single_args) {
                        Ok((single_res, _)) => collect_add_files_rows(&single_res, &mut saved, &mut skipped),
                        Err(err) => failed.push(json!({
                            "url": item.origin_url,
                            "fileName": item.save_name,
                            "reason": format!("{err:#}"),
                        })),
                    }
                }
            }
            Err(err) => return Err(err),
        }
    }

    let result = json!({
        "ok": true,
        "libraryId": lib_id,
        "libraryName": lib_name,
        "paperId": paper_id,
        "paperTitle": paper_title,
        "paperAdded": paper_added,
        "inInbox": paper["inInbox"].as_bool().unwrap_or(false),
        "saved": saved,
        "skipped": skipped,
        "failed": failed,
        "logFile": logs_dir().join("bridge.log"),
    });
    log_ingest_run(&req, &result);
    Ok(result)
}

fn staged_to_json(s: &StagedFile) -> Value {
    let mut obj = json!({
        "path": s.temp_path,
        "kind": s.actual_kind,
        "name": s.save_name,
    });
    if !s.note.is_empty() {
        obj["note"] = json!(s.note);
    }
    if !s.origin_url.is_empty() {
        obj["url"] = json!(s.origin_url);
    }
    if !s.source.is_empty() {
        obj["source"] = json!(s.source);
    }
    obj
}

fn collect_add_files_rows(add_res: &Value, saved: &mut Vec<Value>, skipped: &mut Vec<Value>) {
    let Some(rows) = add_res["files"].as_array() else { return };
    for row in rows {
        let mut entry = json!({
            "resourceId": row["id"],
            "fileName": row["title"],
            "kind": row["kind"],
            "format": row["format"],
            "sizeBytes": row["sizeBytes"],
            "note": row["note"].as_str().unwrap_or(""),
        });
        if !row["pages"].is_null() {
            entry["pages"] = row["pages"].clone();
        }
        if !row["textError"].is_null() {
            entry["textError"] = row["textError"].clone();
        }
        if row["status"].as_str() == Some("existing") {
            skipped.push(entry);
        } else {
            saved.push(entry);
        }
    }
}

fn resolve_or_create_paper(mcp: &McpPool, lib_id: &str, req: &IngestRequest) -> Result<(Value, bool, Vec<Value>)> {
    if let Some(find_args) = build_find_args(lib_id, &req.paper.doi, &req.paper.pmid, &req.paper.title) {
        let (found, _) = mcp.call_tool("find_paper", find_args)?;
        if !found["paper"].is_null() {
            let paper = found["paper"].clone();
            if paper["inTrash"].as_bool() == Some(true) {
                bail!(
                    "「{}」在回收站里，请先在 Wisp Study 回收站恢复它。",
                    paper["title"].as_str().unwrap_or("")
                );
            }
            let files = found["files"].as_array().cloned().unwrap_or_default();
            return Ok((paper, false, files));
        }
    } else if !req.paper_id.trim().is_empty() {
        // Bare PDF tab without extractable metadata where `/status` or caller supplied an explicit `paperId`.
        return Ok((
            json!({"id": req.paper_id.trim(), "title": strip_markup(&req.paper.title), "inInbox": false}),
            false,
            Vec::new(),
        ));
    }

    let doi = clean_doi_param(&req.paper.doi);
    let pmid = clean_pmid_param(&req.paper.pmid);
    let title = strip_markup(&req.paper.title);
    if doi.is_empty() && pmid.is_empty() && title.is_empty() {
        bail!("库中尚无此文献，且页面未能识别出文献标题或可查询的 DOI / PMID。");
    }

    let mut add_args = json!({
        "library": lib_id,
        "lookup": req.lookup_metadata.unwrap_or(true),
    });
    if !doi.is_empty() {
        add_args["doi"] = json!(doi);
    }
    if !pmid.is_empty() {
        add_args["pmid"] = json!(pmid);
    }
    if !title.is_empty() {
        add_args["title"] = json!(title);
    }
    if !req.paper.authors.trim().is_empty() {
        add_args["authors"] = json!(req.paper.authors.trim());
    }
    let journal = strip_markup(&req.paper.journal);
    if !journal.is_empty() {
        add_args["journal"] = json!(journal);
    }
    if let Some(y) = req.paper.year.filter(|y| (1800..=2200).contains(y)) {
        add_args["year"] = json!(y);
    }
    let abstract_clean = strip_markup(&req.paper.abstract_text);
    if !abstract_clean.is_empty() {
        add_args["abstract"] = json!(abstract_clean);
    }
    if !req.paper.url.trim().is_empty() {
        add_args["url"] = json!(req.paper.url.trim());
    }

    let (added_res, _) = mcp.call_tool("add_paper", add_args)?;
    let outcome = added_res["outcome"].as_str().unwrap_or("");
    let paper = added_res["paper"].clone();
    match outcome {
        "in_trash" => bail!(
            "「{}」在回收站里，请先在 Wisp Study 回收站恢复它。",
            paper["title"].as_str().unwrap_or("")
        ),
        "held" => {
            // `add_paper` may have matched an existing record after online DOI/PMID lookup; fetch its file list.
            let files = build_find_args(
                lib_id,
                paper["doi"].as_str().unwrap_or(""),
                paper["pmid"].as_str().unwrap_or(""),
                paper["title"].as_str().unwrap_or(""),
            )
            .and_then(|args| mcp.call_tool("find_paper", args).ok())
            .and_then(|(f, _)| f["files"].as_array().cloned())
            .unwrap_or_default();
            Ok((paper, false, files))
        }
        _ => Ok((paper, true, Vec::new())),
    }
}

fn author_surname(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some((family, _)) = trimmed.split_once(',') {
        family.trim()
    } else {
        trimmed.split_whitespace().last().unwrap_or("")
    }
}

fn main_pdf_name_from_paper(paper: &Value) -> String {
    let authors_raw = paper["authors"].as_str().unwrap_or("").trim();
    let title = paper["title"].as_str().unwrap_or("").trim();
    let year = paper["year"].as_i64();

    let base = if !authors_raw.is_empty() {
        let parts: Vec<&str> = authors_raw.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
        let who = match parts.as_slice() {
            [] => String::new(),
            [one] => author_surname(one).to_string(),
            [one, two] => format!("{} & {}", author_surname(one), author_surname(two)),
            [one, ..] => format!("{} et al.", author_surname(one)),
        };
        match (who.is_empty(), year) {
            (false, Some(y)) => format!("{who} {y}"),
            (false, None) => who,
            (true, _) => title.to_string(),
        }
    } else {
        title.to_string()
    };

    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("{}.pdf", if clean.is_empty() { "全文".to_string() } else { truncate_chars(&clean, 80) })
}

fn main_md_name_from_paper(paper: &Value, fallback_name: &str, ext: &str) -> String {
    let title = paper["title"].as_str().unwrap_or("").trim();
    let clean: String = title
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        fallback_name.to_string()
    } else {
        format!("{}.{ext}", truncate_chars(&clean, 80))
    }
}

fn strip_markup(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for c in raw.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    let out = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_pdf_bytes(bytes: &[u8]) -> bool {
    let limit = bytes.len().min(1024);
    bytes[..limit].windows(5).any(|w| w == b"%PDF-")
}

fn is_table_format(format: &str) -> bool {
    matches!(format, "xlsx" | "xlsm" | "xls" | "csv" | "tsv")
}

fn url_host(raw: &str) -> String {
    Url::parse(raw.trim())
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default()
}

fn match_office_entry<'a>(name: &[u8], ext: &str) -> Option<&'a str> {
    if name.eq_ignore_ascii_case(b"xl/workbook.xml") || name.eq_ignore_ascii_case(b"xl/workbook.bin") {
        Some(if ext == "xlsm" { "xlsm" } else { "xlsx" })
    } else if name.eq_ignore_ascii_case(b"word/document.xml") {
        Some("docx")
    } else if name.eq_ignore_ascii_case(b"ppt/presentation.xml") {
        Some("pptx")
    } else {
        None
    }
}

fn zip_office_kind<'a>(bytes: &[u8], ext: &str) -> &'a str {
    let mut i = 0usize;
    while i + 30 <= bytes.len() {
        if &bytes[i..i + 4] == b"PK\x03\x04" {
            let name_len = u16::from_le_bytes([bytes[i + 26], bytes[i + 27]]) as usize;
            let extra_len = u16::from_le_bytes([bytes[i + 28], bytes[i + 29]]) as usize;
            let comp_size = u32::from_le_bytes([bytes[i + 18], bytes[i + 19], bytes[i + 20], bytes[i + 21]]) as usize;
            let name_end = i.saturating_add(30).saturating_add(name_len);
            if name_end <= bytes.len() {
                if let Some(found) = match_office_entry(&bytes[i + 30..name_end], ext) {
                    return found;
                }
                let next = name_end.saturating_add(extra_len).saturating_add(comp_size);
                if comp_size > 0 && next > i && next <= bytes.len() {
                    i = next;
                    continue;
                }
            }
        } else if i + 46 <= bytes.len() && &bytes[i..i + 4] == b"PK\x01\x02" {
            let name_len = u16::from_le_bytes([bytes[i + 28], bytes[i + 29]]) as usize;
            let extra_len = u16::from_le_bytes([bytes[i + 30], bytes[i + 31]]) as usize;
            let comment_len = u16::from_le_bytes([bytes[i + 32], bytes[i + 33]]) as usize;
            let name_end = i.saturating_add(46).saturating_add(name_len);
            if name_end <= bytes.len() {
                if let Some(found) = match_office_entry(&bytes[i + 46..name_end], ext) {
                    return found;
                }
                let next = name_end.saturating_add(extra_len).saturating_add(comment_len);
                if next > i && next <= bytes.len() {
                    i = next;
                    continue;
                }
            }
        }
        i += 1;
    }
    "zip"
}

/// Lightweight first-page PDF stream sniffer using `flate2` to detect Peer Review files
/// even when the publisher's link text/filename is generic (e.g. `mmc1.pdf`, `Supplementary File 1`).
fn sniff_pdf_peer_review(bytes: &[u8]) -> bool {
    const PEER_MARKERS: [&str; 10] = [
        "peer review file",
        "transparent peer review",
        "open peer review",
        "peer review report",
        "reviewer #1",
        "reviewer 1",
        "decision letter",
        "author rebuttal",
        "author response",
        "referee report",
    ];

    let window = &bytes[..bytes.len().min(512 * 1024)];
    let mut extracted = String::new();
    let mut cursor = 0usize;
    let mut streams_seen = 0usize;

    while streams_seen < 16 && extracted.len() < 1800 {
        let Some(rel) = find_subslice(&window[cursor..], b"stream") else { break };
        let kw_pos = cursor + rel;
        // Must not be `endstream`.
        if kw_pos >= 3 && &window[kw_pos - 3..kw_pos] == b"end" {
            cursor = kw_pos + 6;
            continue;
        }
        let mut data_start = kw_pos + 6;
        if window.get(data_start) == Some(&b'\r') {
            data_start += 1;
        }
        if window.get(data_start) == Some(&b'\n') {
            data_start += 1;
        } else {
            cursor = kw_pos + 6;
            continue;
        }

        let Some(end_rel) = find_subslice(&window[data_start..], b"endstream") else { break };
        let data_end = data_start + end_rel;
        cursor = data_end + 9;

        let dict_start = kw_pos.saturating_sub(512);
        let dict_head = String::from_utf8_lossy(&window[dict_start..kw_pos]).to_ascii_lowercase();
        if dict_head.contains("/subtype/image")
            || dict_head.contains("/subtype /image")
            || dict_head.contains("/subtype/xml")
            || dict_head.contains("/subtype /xml")
            || dict_head.contains("/length1")
        {
            continue;
        }

        streams_seen += 1;
        let raw_stream = trim_stream_trailing_eol(&window[data_start..data_end]);
        if raw_stream.is_empty() {
            continue;
        }

        let decoded: Option<Vec<u8>> = if dict_head.contains("flatedecode") {
            let mut buf = Vec::new();
            if ZlibDecoder::new(raw_stream).take(256 * 1024).read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                Some(buf)
            } else {
                buf.clear();
                DeflateDecoder::new(raw_stream)
                    .take(256 * 1024)
                    .read_to_end(&mut buf)
                    .ok()
                    .filter(|_| !buf.is_empty())
                    .map(|_| buf)
            }
        } else {
            Some(raw_stream.to_vec())
        };

        if let Some(content) = decoded
            && (find_subslice(&content, b"Tj").is_some() || find_subslice(&content, b"TJ").is_some())
        {
            extract_pdf_stream_text(&content, &mut extracted, 1800);
        }
    }

    extracted
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(12)
        .any(|line| {
            let norm = line.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
            PEER_MARKERS.iter().any(|m| norm.contains(m))
        })
}

fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn trim_stream_trailing_eol(mut s: &[u8]) -> &[u8] {
    if s.ends_with(b"\n") {
        s = &s[..s.len() - 1];
    }
    if s.ends_with(b"\r") {
        s = &s[..s.len() - 1];
    }
    s
}

fn extract_pdf_stream_text(stream: &[u8], out: &mut String, max_len: usize) {
    let mut i = 0usize;
    let mut in_array = false;
    while i < stream.len() && out.len() < max_len {
        match stream[i] {
            b'[' => {
                in_array = true;
                i += 1;
            }
            b']' => {
                in_array = false;
                i += 1;
            }
            b'(' => {
                i += 1;
                let mut depth = 1usize;
                while i < stream.len() && depth > 0 && out.len() < max_len {
                    match stream[i] {
                        b'\\' if i + 1 < stream.len() => {
                            i += 1;
                            match stream[i] {
                                b'n' => out.push('\n'),
                                b'r' => out.push('\r'),
                                b't' => out.push('\t'),
                                b'0'..=b'7' => {
                                    let mut val = (stream[i] - b'0') as u32;
                                    for _ in 0..2 {
                                        if i + 1 < stream.len() && (b'0'..=b'7').contains(&stream[i + 1]) {
                                            i += 1;
                                            val = val * 8 + (stream[i] - b'0') as u32;
                                        } else {
                                            break;
                                        }
                                    }
                                    if let Some(ch) = char::from_u32(val) {
                                        out.push(ch);
                                    }
                                }
                                other => out.push(other as char),
                            }
                            i += 1;
                        }
                        b'(' => {
                            depth += 1;
                            out.push('(');
                            i += 1;
                        }
                        b')' => {
                            depth -= 1;
                            if depth > 0 {
                                out.push(')');
                            }
                            i += 1;
                        }
                        b => {
                            out.push(b as char);
                            i += 1;
                        }
                    }
                }
            }
            b'<' if stream.get(i + 1) != Some(&b'<') => {
                i += 1;
                let start = i;
                while i < stream.len() && stream[i] != b'>' {
                    i += 1;
                }
                decode_pdf_hex_string(&stream[start..i], out);
                if i < stream.len() {
                    i += 1;
                }
            }
            b'-' | b'0'..=b'9' if in_array => {
                let start = i;
                i += 1;
                while i < stream.len() && (stream[i].is_ascii_digit() || stream[i] == b'.') {
                    i += 1;
                }
                if let Ok(num_str) = std::str::from_utf8(&stream[start..i])
                    && let Ok(kern) = num_str.parse::<f32>()
                    && kern < -100.0
                    && !out.ends_with(' ')
                {
                    out.push(' ');
                }
            }
            b'T' => {
                let next = stream.get(i + 1).copied();
                if matches!(next, Some(b'*' | b'd' | b'D')) {
                    out.push('\n');
                    i += 2;
                } else {
                    i += 1;
                }
            }
            b'E' if stream.get(i + 1) == Some(&b'T') => {
                out.push('\n');
                i += 2;
            }
            _ => i += 1,
        }
    }
}

fn decode_pdf_hex_string(hex: &[u8], out: &mut String) {
    let nibbles: Vec<u8> = hex
        .iter()
        .filter_map(|b| match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        })
        .collect();
    let mut raw = Vec::with_capacity(nibbles.len().div_ceil(2));
    for pair in nibbles.chunks(2) {
        let hi = pair[0];
        let lo = *pair.get(1).unwrap_or(&0);
        raw.push((hi << 4) | lo);
    }
    if raw.starts_with(&[0xFE, 0xFF]) {
        for pair in raw[2..].chunks_exact(2) {
            let code = u16::from_be_bytes([pair[0], pair[1]]);
            if let Some(ch) = char::from_u32(u32::from(code)) {
                out.push(ch);
            }
        }
    } else {
        for &b in &raw {
            if b.is_ascii_graphic() || b == b' ' {
                out.push(b as char);
            }
        }
    }
}

fn is_html_bytes(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(4096)];
    let head = head.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(head);
    let mut s = String::from_utf8_lossy(head).trim_start().to_ascii_lowercase();
    while let Some(rest) = s.strip_prefix("<!--") {
        let Some(end) = rest.find("-->") else { return true };
        s = rest[end + 3..].trim_start().to_string();
    }
    ["<!doctype html", "<html", "<head", "<body", "<meta ", "<title", "<script"].iter().any(|t| s.starts_with(t))
}

fn sanitize_name(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    s.trim().trim_end_matches('.').trim().to_string()
}

fn split_ext(name: &str) -> (&str, String) {
    if let Some((stem, ext)) = name.rsplit_once('.')
        && !stem.is_empty()
        && (1..=10).contains(&ext.len())
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        && ext.bytes().any(|b| b.is_ascii_alphabetic())
    {
        return (stem, ext.to_ascii_lowercase());
    }
    (name, String::new())
}

fn is_download_interstitial_html(bytes: &[u8], hint: &str) -> bool {
    if hint.to_ascii_lowercase().contains("preparing to download") {
        return true;
    }
    let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    sample.contains("preparing to download") || sample.contains("cloudpmc-viewer-pow")
}

fn inspect_bytes(url: &str, given_name: &str, bytes: &[u8], expect_pdf: bool) -> std::result::Result<(String, String), String> {
    if bytes.is_empty() {
        return Err("文件为空（0 字节）".into());
    }
    let fallback_from_url = || {
        let path = url.split(['?', '#']).next().unwrap_or(url);
        sanitize_name(path.trim_end_matches('/').rsplit('/').next().unwrap_or(""))
    };
    let candidate = if !given_name.trim().is_empty() { sanitize_name(given_name) } else { fallback_from_url() };
    let (raw_stem, ext) = split_ext(&candidate);

    let format = if is_pdf_bytes(bytes) {
        "pdf".to_string()
    } else if expect_pdf || ext == "pdf" {
        let detail = if bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            || bytes.starts_with(b"\xff\xd8\xff")
            || bytes.starts_with(b"GIF87a")
            || bytes.starts_with(b"GIF89a")
            || (bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
        {
            "返回的是图片而非 PDF（多半误抓了页面追踪像素或图标）".to_string()
        } else {
            let hint = html_title_or_snippet(bytes);
            if is_html_bytes(bytes) && is_download_interstitial_html(bytes, &hint) {
                "站点返回「Preparing to download」下载准备页，未直接返回 PDF".into()
            } else if hint.is_empty() {
                "多半是阅读器外壳页、登录页或验证页".into()
            } else {
                format!("返回内容：{hint}")
            }
        };
        return Err(format!("拿到的不是 PDF（{detail}）"));
    } else if is_html_bytes(bytes) {
        let hint = html_title_or_snippet(bytes);
        if is_download_interstitial_html(bytes, &hint) {
            return Err("拿到的不是文件而是站点「Preparing to download」下载准备页".into());
        }
        return Err(format!(
            "拿到的不是文件而是 HTML 网页（{}）",
            if hint.is_empty() { "可能需要登录或二次点击下载".into() } else { format!("页面标题/片段：{hint}") }
        ));
    } else if bytes.starts_with(b"PK\x03\x04") {
        zip_office_kind(bytes, &ext).into()
    } else if matches!(ext.as_str(), "xlsx" | "xlsm" | "docx" | "pptx" | "zip") {
        return Err("拿到的不是有效的 Office / 压缩文件（多半是报错页或权限拦截）".into());
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png".into()
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "jpg".into()
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif".into()
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp".into()
    } else if bytes.starts_with(b"\x1f\x8b") {
        "gz".into()
    } else if matches!(ext.as_str(), "md" | "markdown") {
        std::str::from_utf8(bytes).map_err(|_| "Markdown 文件不是有效的 UTF-8 文本".to_string())?;
        "md".into()
    } else if !ext.is_empty() {
        ext
    } else if std::str::from_utf8(&bytes[..bytes.len().min(4096)]).is_ok() {
        "txt".into()
    } else {
        "bin".into()
    };

    let generic = matches!(
        raw_stem.to_ascii_lowercase().as_str(),
        "" | "download" | "file" | "content" | "pdf" | "pdfft" | "epdf" | "attachment" | "640" | "0"
    );
    let stem = if generic {
        let host = url_host(url);
        if host.is_empty() { "attachment".into() } else { sanitize_name(&host) }
    } else {
        raw_stem.to_string()
    };
    Ok((format!("{}.{format}", truncate_chars(&stem, 100)), format))
}

fn source_label(file_url: &str, page_url: &str) -> String {
    let target = if !page_url.trim().is_empty() { page_url } else { file_url };
    let h = url_host(target).to_ascii_lowercase();
    let fl = file_url.to_ascii_lowercase();
    if h.ends_with("nature.com")
        || (h.ends_with("springer.com") && (fl.contains("10.1038") || fl.contains("/41586_") || fl.contains("/41467_") || fl.contains("/41591_")))
    {
        "Nature".into()
    } else if h.ends_with("biomedcentral.com") {
        "BMC".into()
    } else if h.ends_with("springer.com") || h.ends_with("springernature.com") {
        "Springer".into()
    } else if h.ends_with("sciencedirect.com")
        || h.ends_with("sciencedirectassets.com")
        || h.ends_with("els-cdn.com")
        || h.ends_with("cell.com")
        || h.ends_with("gastrojournal.org")
        || h.ends_with("cmghjournal.org")
        || h.ends_with("cghjournal.org")
        || h.ends_with("thelancet.com")
    {
        "Elsevier".into()
    } else if h.ends_with("bmj.com") {
        "BMJ".into()
    } else if h.ends_with("wiley.com") {
        "Wiley".into()
    } else if h.ends_with("acs.org") {
        "ACS".into()
    } else if h.ends_with("oup.com") || h.ends_with("silverchair-cdn.com") || (h.ends_with("silverchair.com") && fl.contains("/oup/")) {
        "Oxford".into()
    } else if h.ends_with("silverchair.com") {
        "Silverchair".into()
    } else if h.ends_with("ncbi.nlm.nih.gov") {
        "PMC".into()
    } else if h.ends_with("ebi.ac.uk") || h.ends_with("europepmc.org") {
        "Europe PMC".into()
    } else if h.ends_with("frontiersin.org") {
        "Frontiers".into()
    } else if h.ends_with("biorxiv.org") {
        "bioRxiv".into()
    } else if h.ends_with("medrxiv.org") {
        "medRxiv".into()
    } else if h.ends_with("elifesciences.org") {
        "eLife".into()
    } else if h.ends_with("embopress.org") {
        "EMBO".into()
    } else if h.ends_with("plos.org") {
        "PLOS".into()
    } else if h.ends_with("arxiv.org") {
        "arXiv".into()
    } else if h.ends_with("weixin.qq.com") || h.ends_with("qpic.cn") {
        "微信公众号".into()
    } else {
        url_host(target)
    }
}

fn infer_note(item: &IncomingFile, save_name: &str, format: &str, source: &str, page_peer: bool) -> String {
    let hay = format!("{} {} {} {}", item.role_hint, item.link_text, item.url, save_name).to_ascii_lowercase();
    let is_peer = item.role_hint == "peer_review"
        || page_peer
        || [
            "peer_review",
            "peer-review",
            "peerreview",
            "review file",
            "review_file",
            "reviewer",
            "decision letter",
            "decision_letter",
            "rebuttal",
            "author response",
            "author_response",
            "referee",
            "同行评议",
            "审稿",
        ]
        .iter()
        .any(|k| hay.contains(k));

    let role = if is_peer {
        "同行评议"
    } else if is_table_format(format) {
        "补充表格"
    } else if item.role_hint == "wechat_figure" {
        "推文配图"
    } else if item.role_hint == "figure" {
        "补充图片"
    } else if item.role_hint == "wechat_article" {
        "微信推文原文"
    } else {
        "补充材料"
    };

    let mut parts = vec![role.to_string()];
    if !source.is_empty() {
        parts.push(source.to_string());
    }
    let raw_label = item.link_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let raw_label = raw_label.strip_suffix(" (本地)").unwrap_or(&raw_label);
    let label = strip_paired_brackets(raw_label);
    let stem = split_ext(save_name).0;
    let low_label = label.to_ascii_lowercase();
    let generic_label = low_label.starts_with("download ")
        || matches!(
            low_label.as_str(),
            "download"
                | "pdf"
                | "docx"
                | "xlsx"
                | "zip"
                | "正文 pdf"
                | "微信推文全文"
                | "微信公众号全文"
                | "supplementary data"
                | "supplementary material"
                | "supplementary materials"
                | "supporting information"
                | "supplemental data"
                | "supplemental material"
                | "supplemental information"
                | "online supplementary material"
                | "background and aims"
                | "abstract"
        );
    let (label_stem, label_ext) = split_ext(label);
    let redundant_filename = !label.contains(' ')
        && !label_ext.is_empty()
        && !label_stem.is_empty()
        && stem.to_ascii_lowercase().starts_with(&label_stem.to_ascii_lowercase());
    if !label.is_empty()
        && label.chars().count() <= 60
        && !generic_label
        && !redundant_filename
        && !label.eq_ignore_ascii_case(save_name)
        && !label.eq_ignore_ascii_case(stem)
    {
        parts.push(label.to_string());
    }
    truncate_chars(&parts.join(" · "), NOTE_MAX_CHARS)
}

fn strip_paired_brackets(s: &str) -> &str {
    let mut cur = s.trim();
    while let Some(inner) = cur
        .strip_prefix('[')
        .and_then(|r| r.strip_suffix(']'))
        .or_else(|| cur.strip_prefix('(').and_then(|r| r.strip_suffix(')')))
    {
        cur = inner.trim();
    }
    cur
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect() }
}

fn decode_base64(input: &str) -> Result<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace() && *b != b'=').collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4 + 3);
    let mut chunks = clean.chunks(4);
    for chunk in &mut chunks {
        let mut buf = [0u8; 4];
        for (i, &b) in chunk.iter().enumerate() {
            buf[i] = val(b).ok_or_else(|| anyhow!("非法 Base64 字符"))?;
        }
        if chunk.len() >= 2 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
        }
        if chunk.len() >= 3 {
            out.push((buf[1] << 4) | (buf[2] >> 2));
        }
        if chunk.len() == 4 {
            out.push((buf[2] << 6) | buf[3]);
        }
    }
    Ok(out)
}

fn html_title_or_snippet(bytes: &[u8]) -> String {
    let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    let low = sample.to_ascii_lowercase();
    if let Some(start) = low.find("<title")
        && let Some(gt) = sample[start..].find('>')
    {
        let after = &sample[start + gt + 1..];
        if let Some(end) = after.to_ascii_lowercase().find("</title>") {
            let t = strip_markup(&after[..end]);
            if !t.is_empty() {
                return truncate_chars(&t, 80);
            }
        }
    }
    let clean: String = sample
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&clean, 80)
}

/// Format current UTC timestamp as ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`) using Howard Hinnant's civil-from-days formula.
fn now_iso() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn logs_dir() -> PathBuf {
    if let Ok(home) = std::env::var("WISP_STUDY_HOME")
        && !home.trim().is_empty()
    {
        return PathBuf::from(home).join("logs");
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        return parent.join("logs");
    }
    PathBuf::from("logs")
}

fn rotate_if_large(path: &PathBuf, max_bytes: u64) {
    if let Ok(meta) = std::fs::metadata(path)
        && meta.len() > max_bytes
    {
        let backup = path.with_extension(format!(
            "{}.old",
            path.extension().and_then(|s| s.to_str()).unwrap_or("log")
        ));
        let _ = std::fs::remove_file(&backup);
        let _ = std::fs::rename(path, &backup);
    }
}

fn append_log_record(json_entry: &Value, text_block: &str) {
    let dir = logs_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let jsonl_path = dir.join("bridge.jsonl");
    let text_path = dir.join("bridge.log");
    rotate_if_large(&jsonl_path, 8 << 20);
    rotate_if_large(&text_path, 8 << 20);

    if let Ok(mut line) = serde_json::to_string(json_entry) {
        line.push('\n');
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&jsonl_path) {
            let _ = f.write_all(line.as_bytes());
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&text_path) {
        let _ = f.write_all(text_block.as_bytes());
    }
}

fn log_client_event(entry: &Value) {
    let ts = now_iso();
    let event = entry["event"].as_str().unwrap_or("client_log");
    let page_url = entry["pageUrl"].as_str().unwrap_or("");
    let title = entry["paperTitle"].as_str().unwrap_or("");
    let mut record = entry.clone();
    if record.is_object() {
        record["ts"] = json!(ts);
    }

    let mut text = format!("============================================================\n[{ts}] [{event}] {title}\n页面: {page_url}\n");
    if let Some(note) = entry["summary"].as_str()
        && !note.is_empty()
    {
        text.push_str(&format!("摘要: {note}\n"));
    }
    if let Some(traces) = entry["clientTraces"].as_array() {
        for t in traces {
            text.push_str(&format_client_trace_line(t));
        }
    }
    if let Some(cands) = entry["candidates"].as_array() {
        text.push_str(&format!("候选链接 ({} 个):\n", cands.len()));
        for c in cands {
            text.push_str(&format!(
                "  - [{}] {} -> {}\n",
                c["roleHint"].as_str().unwrap_or(""),
                c["label"].as_str().unwrap_or(""),
                c["url"].as_str().unwrap_or("")
            ));
        }
    }
    append_log_record(&record, &text);
}

fn format_client_trace_line(t: &Value) -> String {
    let label = t["label"].as_str().unwrap_or("");
    let url = t["requestedUrl"].as_str().unwrap_or("");
    let final_url = t["finalUrl"].as_str().unwrap_or("");
    let ok = t["ok"].as_bool().unwrap_or(false);
    let status = t["httpStatus"].as_i64().unwrap_or(0);
    let via = t["via"].as_str().unwrap_or("");
    let ct = t["contentType"].as_str().unwrap_or("");
    let size = t["sizeBytes"].as_u64().unwrap_or(0);
    let ms = t["elapsedMs"].as_u64().unwrap_or(0);
    let retries = t["retries"].as_u64().unwrap_or(0);
    let err = t["error"].as_str().unwrap_or("");
    let head = t["headPreview"].as_str().unwrap_or("");
    let mut s = format!(
        "  [浏览器拉取] {} | {} | HTTP {} | via={} | type={} | {} bytes | {}ms | retries={}\n    请求: {}\n",
        if ok { "OK" } else { "FAIL" },
        label,
        status,
        via,
        ct,
        size,
        ms,
        retries,
        url
    );
    if !final_url.is_empty() && final_url != url {
        s.push_str(&format!("    最终: {final_url}\n"));
    }
    if let Some(wf) = t["windowFetchError"].as_str()
        && !wf.is_empty()
    {
        s.push_str(&format!("    页内 fetch 回退: {wf}\n"));
    }
    if !err.is_empty() {
        s.push_str(&format!("    错误: {err}\n"));
    }
    if !head.is_empty() && (!ok || ct.contains("html")) {
        s.push_str(&format!("    首部预览: {head}\n"));
    }
    s
}

fn log_ingest_run(req: &IngestRequest, result: &Value) {
    let ts = now_iso();
    let traces: Vec<Value> = if !req.client_traces.is_empty() {
        req.client_traces.clone()
    } else {
        req.files.iter().filter(|f| !f.trace.is_null()).map(|f| f.trace.clone()).collect()
    };

    let json_record = json!({
        "ts": ts,
        "event": "ingest",
        "pageUrl": req.paper.url,
        "doi": req.paper.doi,
        "pmid": req.paper.pmid,
        "paperId": result["paperId"],
        "paperTitle": result["paperTitle"],
        "libraryId": result["libraryId"],
        "libraryName": result["libraryName"],
        "paperAdded": result["paperAdded"],
        "clientTraces": traces,
        "saved": result["saved"],
        "skipped": result["skipped"],
        "failed": result["failed"],
    });

    let mut text = format!(
        "============================================================\n[{ts}] [INGEST] 文献库「{}」 | {} | 条目: {}\n页面: {} | DOI: {}\n",
        result["libraryName"].as_str().unwrap_or(""),
        result["paperTitle"].as_str().unwrap_or(""),
        if result["paperAdded"].as_bool() == Some(true) { "新建入库" } else { "已在库中" },
        req.paper.url,
        req.paper.doi
    );
    for t in &traces {
        text.push_str(&format_client_trace_line(t));
    }
    if let Some(arr) = result["saved"].as_array() {
        for x in arr {
            text.push_str(&format!(
                "  [入库成功] {} ({}, {} bytes) 备注=\"{}\"\n",
                x["fileName"].as_str().unwrap_or(""),
                x["kind"].as_str().unwrap_or(""),
                x["sizeBytes"].as_u64().unwrap_or(0),
                x["note"].as_str().unwrap_or("")
            ));
        }
    }
    if let Some(arr) = result["skipped"].as_array() {
        for x in arr {
            text.push_str(&format!("  [已存在跳过] {}\n", x["fileName"].as_str().unwrap_or("")));
        }
    }
    if let Some(arr) = result["failed"].as_array() {
        for x in arr {
            text.push_str(&format!(
                "  [校验/写入失败] {} ({}) -> {}\n",
                x["fileName"].as_str().unwrap_or(""),
                x["url"].as_str().unwrap_or(""),
                x["reason"].as_str().unwrap_or("")
            ));
        }
    }
    append_log_record(&json_record, &text);
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

fn render_logs_html() -> String {
    let dir = logs_dir();
    let jsonl_path = dir.join("bridge.jsonl");
    let raw = std::fs::read_to_string(&jsonl_path).unwrap_or_default();
    let entries: Vec<Value> = raw
        .lines()
        .rev()
        .take(60)
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect();

    let mut cards = String::new();
    if entries.is_empty() {
        cards.push_str("<div class='empty'>暂无日志记录。在期刊页面执行一次抓取或点击诊断后刷新本页即可看到完整追踪记录。</div>");
    } else {
        for e in entries {
            let ts = escape_html(e["ts"].as_str().unwrap_or(""));
            let ev = escape_html(e["event"].as_str().unwrap_or(""));
            let title = escape_html(e["paperTitle"].as_str().unwrap_or("（无标题）"));
            let page_url = escape_html(e["pageUrl"].as_str().unwrap_or(""));
            let lib = escape_html(e["libraryName"].as_str().unwrap_or(""));
            let saved_n = e["saved"].as_array().map_or(0, Vec::len);
            let skip_n = e["skipped"].as_array().map_or(0, Vec::len);
            let fail_n = e["failed"].as_array().map_or(0, Vec::len)
                + e["clientTraces"]
                    .as_array()
                    .map_or(0, |a| a.iter().filter(|t| t["ok"].as_bool() == Some(false)).count());

            cards.push_str(&format!(
                "<div class='card'><div class='head'><div><b>{title}</b> <span class='tag'>{ev}</span></div><div class='meta'>{ts}</div></div>"
            ));
            if !page_url.is_empty() {
                let entry_tag = match e.get("paperAdded").and_then(Value::as_bool) {
                    Some(true) => " · 条目：<b>新建入库</b>",
                    Some(false) => " · 条目：已在库中",
                    None => "",
                };
                cards.push_str(&format!(
                    "<div class='sub'>页面：<a href='{page_url}' target='_blank'>{page_url}</a>{}</div>",
                    if lib.is_empty() {
                        String::new()
                    } else {
                        format!(" · 目标库：<b>{lib}</b>{entry_tag} · 新增附件 {saved_n} / 跳过 {skip_n} / 异常 {fail_n}")
                    }
                ));
            }
            if let Some(traces) = e["clientTraces"].as_array()
                && !traces.is_empty()
            {
                cards.push_str(
                    "<div class='sec'>浏览器拉取明细：</div><table><tr><th>状态</th><th>名称</th><th>HTTP / 通道</th><th>类型 / 大小 / 耗时</th><th>URL 与诊断详情</th></tr>",
                );
                for t in traces {
                    let ok = t["ok"].as_bool() == Some(true);
                    let st = t["httpStatus"].as_i64().unwrap_or(0);
                    let retries = t["retries"].as_u64().unwrap_or(0);
                    let ct_raw = t["contentType"].as_str().unwrap_or("-");
                    let is_html_ct = ct_raw.to_ascii_lowercase().contains("html");
                    let detail = format!(
                        "<div><code>{}</code></div>{}{}{}{}",
                        escape_html(t["requestedUrl"].as_str().unwrap_or("")),
                        if let Some(fu) = t["finalUrl"].as_str()
                            && !fu.is_empty()
                            && Some(fu) != t["requestedUrl"].as_str()
                        {
                            format!("<div class='muted'>↳ 跳转：<code>{}</code></div>", escape_html(fu))
                        } else {
                            String::new()
                        },
                        if let Some(wf) = t["windowFetchError"].as_str()
                            && !wf.is_empty()
                        {
                            format!("<div class='muted'>页内 fetch 回退：<code>{}</code></div>", escape_html(wf))
                        } else {
                            String::new()
                        },
                        if let Some(err) = t["error"].as_str()
                            && !err.is_empty()
                        {
                            format!("<div class='err'>错误：{}</div>", escape_html(err))
                        } else {
                            String::new()
                        },
                        if let Some(hp) = t["headPreview"].as_str()
                            && !hp.is_empty()
                            && (!ok || is_html_ct)
                        {
                            format!("<div class='muted'>响应头/首部：<code>{}</code></div>", escape_html(hp))
                        } else {
                            String::new()
                        },
                    );
                    cards.push_str(&format!(
                        "<tr><td><span class='pill {}'>{}</span></td><td>{}</td><td>HTTP {st}<br><span class='muted'>{}</span>{}</td><td>{}<br><span class='muted'>{} B · {} ms</span></td><td>{detail}</td></tr>",
                        if ok { "ok" } else { "bad" },
                        if ok { "OK" } else { "FAIL" },
                        escape_html(t["label"].as_str().unwrap_or("")),
                        escape_html(t["via"].as_str().unwrap_or("")),
                        if retries > 0 { format!("<br><span class='warn'>重试 {retries} 次</span>") } else { String::new() },
                        escape_html(ct_raw),
                        t["sizeBytes"].as_u64().unwrap_or(0),
                        t["elapsedMs"].as_u64().unwrap_or(0),
                    ));
                }
                cards.push_str("</table>");
            }
            if let Some(failed) = e["failed"].as_array()
                && !failed.is_empty()
            {
                cards.push_str("<div class='sec'>后端文件校验失败：</div><ul>");
                for f in failed {
                    cards.push_str(&format!(
                        "<li class='err'><b>{}</b> (<code>{}</code>)：{}</li>",
                        escape_html(f["fileName"].as_str().unwrap_or("")),
                        escape_html(f["url"].as_str().unwrap_or("")),
                        escape_html(f["reason"].as_str().unwrap_or(""))
                    ));
                }
                cards.push_str("</ul>");
            }
            let pretty = escape_html(&serde_json::to_string_pretty(&e).unwrap_or_default());
            cards.push_str(&format!("<details><summary>展开原始 JSON 记录</summary><pre>{pretty}</pre></details></div>"));
        }
    }

    format!(
        "<!doctype html><html><head><meta charset='utf-8'><title>Wisp Bridge 诊断日志</title>\
        <style>body{{font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;background:#f7f6f2;color:#1c1917;margin:0;padding:24px;font-size:13px;}}\
        .top{{max-width:1160px;margin:0 auto 16px;display:flex;justify-content:space-between;align-items:center;}}\
        .path{{color:#57534e;font-size:12px;}} .btn{{padding:6px 12px;border-radius:6px;border:1px solid #d6d3cd;background:#fff;cursor:pointer;text-decoration:none;color:#1c1917;}}\
        .wrap{{max-width:1160px;margin:0 auto;display:flex;flex-direction:column;gap:14px;}}\
        .card{{background:#fff;border:1px solid #e2dfd7;border-radius:10px;padding:14px 16px;box-shadow:0 2px 8px rgba(0,0,0,0.04);}}\
        .head{{display:flex;justify-content:space-between;gap:12px;font-size:14px;}} .meta{{color:#78716c;font-size:12px;flex:none;}}\
        .sub{{margin-top:4px;color:#57534e;font-size:12px;word-break:break-all;}} .sec{{margin:10px 0 6px;font-weight:600;color:#44403c;}}\
        .tag{{background:#f1efe9;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:500;margin-left:6px;}}\
        table{{width:100%;border-collapse:collapse;font-size:12px;}} th,td{{border:1px solid #eceae4;padding:6px 8px;text-align:left;vertical-align:top;}} th{{background:#faf9f6;}}\
        code{{background:#f5f4f0;padding:1px 4px;border-radius:3px;word-break:break-all;font-size:11.5px;}}\
        .pill{{padding:2px 6px;border-radius:4px;font-weight:600;font-size:11px;}} .ok{{background:#e6f2ec;color:#1d6b46;}} .bad{{background:#fee2e2;color:#b91c1c;}}\
        .err{{color:#b91c1c;margin-top:3px;}} .warn{{color:#b45309;}} .muted{{color:#78716c;font-size:11.5px;}}\
        details{{margin-top:8px;}} summary{{cursor:pointer;color:#57534e;font-size:12px;}} pre{{background:#1c1917;color:#e7e5e4;padding:10px;border-radius:6px;overflow-x:auto;font-size:11.5px;}}\
        .empty{{background:#fff;padding:28px;border-radius:10px;border:1px dashed #d6d3cd;color:#78716c;text-align:center;}}</style></head>\
        <body><div class='top'><div><h2 style='margin:0 0 4px;'>Wisp Study Local Bridge v{} · 抓取诊断日志</h2>\
        <div class='path'>本地日志文件：<code>{}</code> &nbsp;|&nbsp; JSONL：<code>{}</code></div></div>\
        <a class='btn' href='/logs'>↻ 刷新日志</a></div><div class='wrap'>{cards}</div></body></html>",
        env!("CARGO_PKG_VERSION"),
        escape_html(&dir.join("bridge.log").display().to_string()),
        escape_html(&jsonl_path.display().to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::ZlibEncoder;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn minimal_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for &(name, data) in entries {
            let local_offset = out.len() as u32;
            let name_b = name.as_bytes();
            let name_len = name_b.len() as u16;
            let size = data.len() as u32;

            out.extend_from_slice(b"PK\x03\x04");
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&name_len.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_b);
            out.extend_from_slice(data);

            central.extend_from_slice(b"PK\x01\x02");
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&name_len.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(name_b);
        }
        let cd_offset = out.len() as u32;
        let cd_size = central.len() as u32;
        let count = entries.len() as u16;
        out.extend_from_slice(&central);
        out.extend_from_slice(b"PK\x05\x06");
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    fn text_pdf(pages: &[&str], flate_compress: bool) -> Vec<u8> {
        let mut objects: Vec<Vec<u8>> = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            Vec::new(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_vec(),
        ];
        let mut kids = Vec::new();
        for text in pages {
            let lines: Vec<String> = text
                .lines()
                .map(|line| format!("({}) Tj T*", line.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)")))
                .collect();
            let stream_body = format!("BT /F1 11 Tf 14 TL 72 720 Td {} ET", lines.join(" "));
            let (dict_extra, payload) = if flate_compress {
                let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
                enc.write_all(stream_body.as_bytes()).unwrap();
                (" /Filter /FlateDecode", enc.finish().unwrap())
            } else {
                ("", stream_body.into_bytes())
            };
            let page_obj_num = objects.len() + 1;
            kids.push(format!("{page_obj_num} 0 R"));
            objects.push(
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
                    page_obj_num + 1
                )
                .into_bytes(),
            );
            let mut stream_obj = format!("<< /Length {}{dict_extra} >>\nstream\n", payload.len()).into_bytes();
            stream_obj.extend_from_slice(&payload);
            stream_obj.extend_from_slice(b"\nendstream");
            objects.push(stream_obj);
        }
        objects[1] = format!("<< /Type /Pages /Kids [{}] /Count {} >>", kids.join(" "), kids.len()).into_bytes();

        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::with_capacity(objects.len());
        for (n, object) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", n + 1).as_bytes());
            out.extend_from_slice(object);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes());
        out
    }

    fn encode_b64(bytes: &[u8]) -> String {
        const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0];
            let b1 = *chunk.get(1).unwrap_or(&0);
            let b2 = *chunk.get(2).unwrap_or(&0);
            out.push(ALPHABET[(b0 >> 2) as usize] as char);
            out.push(ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
            out.push(if chunk.len() > 1 { ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char } else { '=' });
            out.push(if chunk.len() > 2 { ALPHABET[(b2 & 0x3f) as usize] as char } else { '=' });
        }
        out
    }

    #[test]
    fn base64_zip_and_file_inspection_work() {
        let raw = b"%PDF-1.7\nhello world!";
        let b64 = encode_b64(raw);
        assert_eq!(decode_base64(&b64).unwrap(), raw);

        assert_eq!(
            inspect_bytes("https://www.gastrojournal.org/article/S0016/pdfft", "", raw, true).unwrap(),
            ("www.gastrojournal.org.pdf".into(), "pdf".into())
        );
        let html = b"<!DOCTYPE html><html><head><title>Cloudflare</title></head></html>";
        assert!(inspect_bytes("https://www.gastrojournal.org/article/S0016/pdfft", "main.pdf", html, true).is_err());
        let pmc_interstitial = b"<!DOCTYPE html><html><head><title>Preparing to download ...</title></head><body></body></html>";
        let pmc_pdf_err = inspect_bytes(
            "https://pmc.ncbi.nlm.nih.gov/articles/PMC9729309/pdf/41467_2022_Article_35291.pdf",
            "41467_2022_Article_35291.pdf",
            pmc_interstitial,
            true,
        )
        .unwrap_err();
        assert!(pmc_pdf_err.contains("Preparing to download") && pmc_pdf_err.contains("下载准备页"), "{pmc_pdf_err}");
        let pmc_xlsx_err = inspect_bytes(
            "https://pmc.ncbi.nlm.nih.gov/articles/instance/9729309/bin/41467_2022_35291_MOESM4_ESM.xlsx",
            "41467_2022_35291_MOESM4_ESM.xlsx",
            pmc_interstitial,
            false,
        )
        .unwrap_err();
        assert!(pmc_xlsx_err.contains("Preparing to download") && pmc_xlsx_err.contains("下载准备页"), "{pmc_xlsx_err}");
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let png_err = inspect_bytes("https://sdfestaticassets.sciencedirectassets.com/1px.png", "1px.png", png, true).unwrap_err();
        assert!(png_err.contains("图片而非 PDF"), "{png_err}");

        let xlsx = minimal_zip(&[("xl/workbook.xml", b"<workbook/>")]);
        assert_eq!(
            inspect_bytes("https://ars.els-cdn.com/content/image/1-s2.0-mmc2.xlsx", "mmc2.xlsx", &xlsx, false).unwrap(),
            ("mmc2.xlsx".into(), "xlsx".into())
        );
        let docx = minimal_zip(&[("word/document.xml", b"<w:document/>")]);
        assert_eq!(inspect_bytes("https://oup.silverchair-cdn.com/supp.docx", "supp.docx", &docx, false).unwrap(), ("supp.docx".into(), "docx".into()));

        let md = "# 微信学习法\n\n使用 Seurat 进行单细胞聚类。".as_bytes();
        assert_eq!(
            inspect_bytes("https://mp.weixin.qq.com/s/test1", "微信学习法.md", md, false).unwrap(),
            ("微信学习法.md".into(), "md".into())
        );
        assert!(inspect_bytes("https://mp.weixin.qq.com/s/test1", "微信学习法.md", b"\xff\xfe\xfd", false).is_err());
        assert_eq!(clean_title_for_find("微信学习法", false), "微信学习法");
        assert_eq!(clean_title_for_find("微信公众平台", false), "");
    }

    #[test]
    fn flate_and_plain_pdf_peer_review_sniffing_and_notes_work() {
        let plain_peer = text_pdf(&["Peer Review File\nReviewer #1:\nPlease clarify gating."], false);
        assert!(sniff_pdf_peer_review(&plain_peer));

        let flate_peer = text_pdf(&["Transparent Peer Review\nAuthor Response to Referees"], true);
        assert!(sniff_pdf_peer_review(&flate_peer));

        // Kerned TJ array inside FlateDecode stream
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(b"BT [(Reviewer)-250(#1:)-220(Major)-200(comments)] TJ ET").unwrap();
        let compressed = enc.finish().unwrap();
        let mut tj_pdf = format!("%PDF-1.5\n1 0 obj\n<< /Length {} /Filter /FlateDecode >>\nstream\n", compressed.len()).into_bytes();
        tj_pdf.extend_from_slice(&compressed);
        tj_pdf.extend_from_slice(b"\nendstream\nendobj\n%%EOF");
        assert!(sniff_pdf_peer_review(&tj_pdf));

        let normal_supp = text_pdf(&["Supplementary Methods\nSingle-cell RNA sequencing library preparation"], true);
        assert!(!sniff_pdf_peer_review(&normal_supp));

        let generic_mmc = IncomingFile {
            url: "https://ars.els-cdn.com/content/image/1-s2.0-mmc1.pdf".into(),
            link_text: "Supplementary Data 1".into(),
            ..Default::default()
        };
        assert_eq!(
            infer_note(&generic_mmc, "1-s2.0-mmc1.pdf", "pdf", "Elsevier", sniff_pdf_peer_review(&flate_peer)),
            "同行评议 · Elsevier · Supplementary Data 1"
        );

        let table_item = IncomingFile {
            url: "https://ars.els-cdn.com/content/image/mmc2.xlsx".into(),
            link_text: "Table S1. Differentially expressed genes".into(),
            ..Default::default()
        };
        assert_eq!(
            infer_note(&table_item, "mmc2.xlsx", "xlsx", "Elsevier", false),
            "补充表格 · Elsevier · Table S1. Differentially expressed genes"
        );
    }

    /// Compile a tiny standalone native binary implementing Wisp Study's `wisp mcp` contract v1
    /// so we exercise real OS child spawning, `cli.json` discovery, contract checks, reconnect, and idle reaper.
    fn build_mock_wisp_binary(dir: &Path) -> PathBuf {
        let src_path = dir.join("mock_wisp.rs");
        let bin_path = dir.join(format!("wisp{}", std::env::consts::EXE_SUFFIX));
        let mock_src = r#"
use std::env;
use std::fs;
use std::io::{self, BufRead, Write};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mode = env::var("MOCK_WISP_CONTRACT").unwrap_or_else(|_| "1".to_string());
    let state_file = env::var("MOCK_WISP_STATE").unwrap_or_default();
    let die_once_marker = env::var("MOCK_WISP_DIE_ONCE").unwrap_or_default();

    if args.first().map(String::as_str) == Some("version") {
        println!("{{\"appVersion\":\"0.26.0\",\"contract\":1}}");
        return;
    }
    if args.first().map(String::as_str) != Some("mcp") {
        eprintln!("unknown command");
        std::process::exit(1);
    }

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let t = line.trim();
        if t.is_empty() { continue; }
        if t.contains("\"notifications/initialized\"") { continue; }

        let id = extract_id(t);
        if t.contains("\"method\":\"initialize\"") || t.contains("\"method\": \"initialize\"") {
            let server_info = if mode == "none" {
                "{\"name\":\"wisp-study\",\"version\":\"0.25.0\"}".to_string()
            } else {
                format!("{{\"name\":\"wisp-study\",\"version\":\"0.26.0\",\"contract\":{mode}}}")
            };
            writeln!(stdout, "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{{\"tools\":{{}}}},\"serverInfo\":{server_info}}}}}").unwrap();
            stdout.flush().unwrap();
            continue;
        }

        // Optional simulated crash on first tool call to test auto-reconnect!
        if !die_once_marker.is_empty() && fs::metadata(&die_once_marker).is_ok() {
            let _ = fs::remove_file(&die_once_marker);
            std::process::exit(1);
        }

        let resp_body = if t.contains("\"list_libraries\"") {
            "{\"libraries\":[{\"id\":\"L-ibd\",\"name\":\"IBD 单细胞\",\"papers\":135},{\"id\":\"L-ph\",\"name\":\"肺动脉高压\",\"papers\":12}],\"openLibrary\":\"L-ibd\"}".to_string()
        } else if t.contains("\"find_paper\"") {
            if t.contains("10.9999/trash.1") {
                "{\"paper\":{\"id\":\"P-trash\",\"title\":\"Trashed Paper\",\"doi\":\"10.9999/trash.1\",\"screening\":\"pending\",\"fulltext\":\"missing\",\"inInbox\":false,\"inTrash\":true},\"matchedBy\":\"doi\",\"files\":[]}".to_string()
            } else if t.contains("10.1053/j.gastro.2025.01.001") {
                let has_files = !state_file.is_empty() && fs::metadata(&state_file).is_ok();
                if has_files {
                    "{\"paper\":{\"id\":\"P-crohn\",\"title\":\"A Myeloid Lineage in Crohn Disease\",\"authors\":\"Li, Wei; Chen, Yu\",\"year\":2025,\"doi\":\"10.1053/j.gastro.2025.01.001\",\"screening\":\"pending\",\"fulltext\":\"stored\",\"inInbox\":true,\"inTrash\":false},\"matchedBy\":\"doi\",\"files\":[{\"id\":\"R-main\",\"kind\":\"fulltext\",\"title\":\"Li & Chen 2025.pdf\",\"format\":\"pdf\",\"note\":\"\",\"sizeBytes\":120}]}".to_string()
                } else {
                    "{\"paper\":{\"id\":\"P-crohn\",\"title\":\"A Myeloid Lineage in Crohn Disease\",\"authors\":\"Li, Wei; Chen, Yu\",\"year\":2025,\"doi\":\"10.1053/j.gastro.2025.01.001\",\"screening\":\"pending\",\"fulltext\":\"missing\",\"inInbox\":true,\"inTrash\":false},\"matchedBy\":\"doi\",\"files\":[]}".to_string()
                }
            } else {
                "{\"paper\":null,\"files\":[]}".to_string()
            }
        } else if t.contains("\"add_paper\"") {
            "{\"outcome\":\"added\",\"paper\":{\"id\":\"P-new\",\"title\":\"New Paper From Browser\",\"authors\":\"Zhang, San\",\"year\":2026,\"doi\":\"10.1038/s41586-026-00001-1\",\"screening\":\"pending\",\"fulltext\":\"linked\",\"inInbox\":false,\"inTrash\":false},\"metadata\":\"lookup\"}".to_string()
        } else if t.contains("\"add_files\"") {
            if !state_file.is_empty() {
                let _ = fs::write(&state_file, t.as_bytes());
            }
            // Count occurrences of `"kind":` in `files` array and verify temp files actually exist on disk!
            let paths = extract_field_values(t, "path");
            let names = extract_field_values(t, "name");
            let kinds = extract_field_values(t, "kind");
            let notes = extract_field_values(t, "note");
            let mut rows = Vec::new();
            let mut added = 0usize;
            let mut existing = 0usize;
            let mut seen_bytes: Vec<Vec<u8>> = Vec::new();
            for i in 0..paths.len() {
                let p = &paths[i];
                let bytes = match fs::read(p) {
                    Ok(b) => b,
                    Err(e) => {
                        writeln!(stdout, "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"isError\":true,\"content\":[{{\"type\":\"text\",\"text\":\"files 的第 {} 项：无法打开 {p}: {e}\"}}]}}}}" , i + 1).unwrap();
                        stdout.flush().unwrap();
                        continue;
                    }
                };
                let dup = seen_bytes.iter().any(|prev| prev == &bytes);
                if !dup { seen_bytes.push(bytes.clone()); added += 1; } else { existing += 1; }
                let kind = kinds.get(i).cloned().unwrap_or_else(|| "supplement".into());
                let name = names.get(i).cloned().unwrap_or_else(|| "file.pdf".into());
                let note = if kind == "fulltext" { String::new() } else { notes.get(i.saturating_sub(if kinds.first().map(String::as_str) == Some("fulltext") { 1 } else { 0 })).cloned().unwrap_or_default() };
                let ext = name.rsplit('.').next().unwrap_or("bin").to_ascii_lowercase();
                let pages_part = if ext == "pdf" && !dup { ",\"pages\":2" } else { "" };
                let status = if dup { "existing" } else { "added" };
                rows.push(format!(
                    "{{\"id\":\"R-{}\",\"kind\":\"{}\",\"title\":\"{}\",\"format\":\"{}\",\"note\":\"{}\",\"sizeBytes\":{},\"path\":\"{}\",\"status\":\"{}\"{pages_part}}}",
                    i + 1, json_esc(&kind), json_esc(&name), json_esc(&ext), json_esc(&note), bytes.len(), json_esc(p), status
                ));
            }
            format!("{{\"paperId\":\"P-crohn\",\"added\":{added},\"existing\":{existing},\"files\":[{}]}}", rows.join(","))
        } else {
            "{}".to_string()
        };

        let escaped = json_esc(&resp_body);
        writeln!(stdout, "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"isError\":false,\"structuredContent\":{resp_body},\"content\":[{{\"type\":\"text\",\"text\":\"{escaped}\"}}]}}}}" ).unwrap();
        stdout.flush().unwrap();
    }
}

fn extract_id(s: &str) -> String {
    if let Some(pos) = s.find("\"id\":") {
        let rest = s[pos + 5..].trim_start();
        let end = rest.find([',', '}']).unwrap_or(rest.len());
        return rest[..end].trim().to_string();
    }
    "1".to_string()
}

fn json_esc(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            _ => out.push(c),
        }
    }
    out
}

fn extract_field_values(s: &str, key: &str) -> Vec<String> {
    let pat = format!("\"{key}\":\"");
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(pos) = rest.find(&pat) {
        rest = &rest[pos + pat.len()..];
        let mut val = String::new();
        let mut chars = rest.chars();
        let mut consumed = 0usize;
        while let Some(c) = chars.next() {
            consumed += c.len_utf8();
            if c == '\\' {
                if let Some(nc) = chars.next() {
                    consumed += nc.len_utf8();
                    val.push(nc);
                }
            } else if c == '"' {
                break;
            } else {
                val.push(c);
            }
        }
        out.push(val);
        rest = &rest[consumed..];
    }
    out
}
"#;
        std::fs::write(&src_path, mock_src).unwrap();
        let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".into());
        let status = Command::new(rustc)
            .arg("--edition=2021")
            .arg(&src_path)
            .arg("-o")
            .arg(&bin_path)
            .status()
            .expect("failed to invoke rustc for mock wisp binary");
        assert!(status.success(), "mock_wisp.rs failed to compile");
        bin_path
    }

    #[test]
    fn end_to_end_mcp_contract_discovery_ingest_reconnect_and_idle_release() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let temp_home = std::env::temp_dir().join(format!("wisp-bridge-v040-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_home);
        std::fs::create_dir_all(&temp_home).unwrap();

        let wisp_bin = build_mock_wisp_binary(&temp_home);
        let state_file = temp_home.join("ingested_state.json");
        let die_once_file = temp_home.join("die_once.flag");

        unsafe {
            std::env::set_var("WISP_STUDY_HOME", &temp_home);
            std::env::remove_var("WISP_BIN");
            std::env::set_var("MOCK_WISP_STATE", &state_file);
            std::env::set_var("MOCK_WISP_DIE_ONCE", &die_once_file);
            std::env::set_var("MOCK_WISP_CONTRACT", "1");
        }

        // Write `cli.json` discovery file beside settings (including an unknown future field to test forward compatibility).
        let cli_json_path = temp_home.join("cli.json");
        std::fs::write(
            &cli_json_path,
            serde_json::to_vec_pretty(&json!({
                "wisp": wisp_bin,
                "appVersion": "0.26.0",
                "contract": 1,
                "futureExtraField": "ignored-safely"
            }))
            .unwrap(),
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mcp = Arc::new(McpPool::new(None, Duration::from_millis(240)));
        McpPool::spawn_idle_reaper(&mcp);
        let req_lock = Arc::new(Mutex::new(()));

        let server_mcp = mcp.clone();
        let server_lock = req_lock.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(6) {
                let _ = handle_connection(stream, &server_lock, &server_mcp, true);
            }
        });

        // 1. Request without X-Wisp-Bridge header -> 403 Forbidden.
        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(s1, "GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").unwrap();
        let mut resp1 = String::new();
        s1.read_to_string(&mut resp1).unwrap();
        assert!(resp1.starts_with("HTTP/1.1 403"), "{resp1}");

        // 2. GET /status discovers `wisp` via `cli.json`, selects `openLibrary` ("L-ibd"), and matches inbox paper (`inInbox: true`).
        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(
            s2,
            "GET /status?doi=https%3A%2F%2Fdoi.org%2F10.1053%2Fj.gastro.2025.01.001 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        let body2: Value = serde_json::from_str(resp2.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body2["ok"], true, "{body2}");
        assert_eq!(body2["contract"], 1);
        assert_eq!(body2["defaultLibrary"], "L-ibd");
        assert_eq!(body2["libraries"][0]["active"], true);
        assert_eq!(body2["matched"]["id"], "P-crohn");
        assert_eq!(body2["matched"]["inInbox"], true);
        assert_eq!(body2["matched"]["hasMainPdf"], false);
        assert!(mcp.has_active_session());

        // 3. Simulate unexpected `wisp mcp` exit mid-session; next `/ingest` must transparently reconnect and succeed!
        std::fs::write(&die_once_file, b"1").unwrap();

        let main_pdf = text_pdf(&["A Myeloid Lineage\nAbstract\nCrohn disease."], true);
        // Peer review PDF with generic filename (`mmc1.pdf`) detected via `flate2` stream sniffing!
        let peer_pdf = text_pdf(&["Peer Review File\nReviewer #1:\nClarify methods."], true);
        let xlsx = minimal_zip(&[("xl/workbook.xml", b"<workbook/>")]);
        let fake_html = b"<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>";

        let payload = json!({
            "libraryId": "L-ibd",
            "paperId": "P-crohn",
            "lookupMetadata": true,
            "paper": {
                "title": "A Myeloid Lineage in Crohn Disease",
                "doi": "10.1053/j.gastro.2025.01.001",
                "url": "https://www.gastrojournal.org/article/S0016-5085(25)00001-1/fulltext"
            },
            "files": [
                {
                    "url": "https://pdf.sciencedirectassets.com/main.pdf",
                    "fileName": "main.pdf",
                    "kind": "fulltext",
                    "dataBase64": encode_b64(&main_pdf)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc1.pdf",
                    "fileName": "mmc1.pdf",
                    "kind": "supplement",
                    "linkText": "Supplementary Data 1",
                    "dataBase64": encode_b64(&peer_pdf)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc2.xlsx",
                    "fileName": "mmc2.xlsx",
                    "kind": "supplement",
                    "roleHint": "table",
                    "linkText": "Table S1",
                    "dataBase64": encode_b64(&xlsx)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc2.xlsx?sig=dup",
                    "fileName": "mmc2.xlsx",
                    "kind": "supplement",
                    "roleHint": "table",
                    "linkText": "Table S1",
                    "dataBase64": encode_b64(&xlsx)
                },
                {
                    "url": "https://www.gastrojournal.org/challenge.pdf",
                    "fileName": "challenge.pdf",
                    "kind": "supplement",
                    "dataBase64": encode_b64(fake_html)
                }
            ]
        });
        let payload_bytes = serde_json::to_vec(&payload).unwrap();
        let mut s3 = TcpStream::connect(addr).unwrap();
        write!(
            s3,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload_bytes.len()
        )
        .unwrap();
        s3.write_all(&payload_bytes).unwrap();
        let mut resp3 = String::new();
        s3.read_to_string(&mut resp3).unwrap();
        let body3: Value = serde_json::from_str(resp3.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body3["ok"], true, "{body3}");
        assert_eq!(body3["saved"].as_array().unwrap().len(), 3, "{body3}");
        assert_eq!(body3["skipped"].as_array().unwrap().len(), 1, "{body3}");
        assert_eq!(body3["failed"].as_array().unwrap().len(), 1, "{body3}");
        assert_eq!(body3["saved"][0]["fileName"], "Li & Chen 2025.pdf");
        assert_eq!(body3["saved"][0]["pages"], 2);
        let recorded_rpc = std::fs::read_to_string(&state_file).unwrap();
        assert!(recorded_rpc.contains("同行评议 · Elsevier · Supplementary Data 1"), "{recorded_rpc}");
        assert!(recorded_rpc.contains("\"source\":\"Elsevier\""), "{recorded_rpc}");

        // 4. Trashed paper is rejected cleanly before writing files.
        let trash_payload = serde_json::to_vec(&json!({
            "libraryId": "L-ibd",
            "paper": { "title": "Trashed Paper", "doi": "10.9999/trash.1" },
            "files": []
        }))
        .unwrap();
        let mut s4 = TcpStream::connect(addr).unwrap();
        write!(
            s4,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            trash_payload.len()
        )
        .unwrap();
        s4.write_all(&trash_payload).unwrap();
        let mut resp4 = String::new();
        s4.read_to_string(&mut resp4).unwrap();
        assert!(resp4.starts_with("HTTP/1.1 400"), "{resp4}");
        assert!(resp4.contains("回收站"), "{resp4}");

        // 5. Idle reaper automatically closes `wisp mcp` subprocess after idle timeout so Windows upgrades are never locked!
        std::thread::sleep(Duration::from_millis(420));
        assert!(!mcp.has_active_session(), "expected idle reaper to close wisp mcp subprocess");

        // 6. Unknown future contract version (`contract: 2`) is refused safely with HTTP 503 and clear message.
        std::fs::write(
            &cli_json_path,
            serde_json::to_vec_pretty(&json!({
                "wisp": wisp_bin,
                "appVersion": "2.0.0",
                "contract": 2
            }))
            .unwrap(),
        )
        .unwrap();
        let mut s5 = TcpStream::connect(addr).unwrap();
        write!(
            s5,
            "GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp5 = String::new();
        s5.read_to_string(&mut resp5).unwrap();
        assert!(resp5.starts_with("HTTP/1.1 503"), "{resp5}");
        let body5: Value = serde_json::from_str(resp5.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body5["ok"], false);
        assert!(body5["error"].as_str().unwrap().contains("约定版本为 v2"), "{body5}");

        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
            std::env::remove_var("MOCK_WISP_STATE");
            std::env::remove_var("MOCK_WISP_DIE_ONCE");
            std::env::remove_var("MOCK_WISP_CONTRACT");
        }
        mcp.shutdown_now();
        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[test]
    fn real_wisp_binary_end_to_end_contract_v1_into_isolated_library() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
        }

        let Ok(real_wisp) = resolve_wisp_binary(None) else {
            println!("Skipping real wisp contract test: no local wisp installation found.");
            return;
        };
        let Ok(ver_out) = Command::new(&real_wisp.path).arg("version").output() else {
            println!("Skipping real wisp contract test: failed to invoke wisp version.");
            return;
        };
        let Ok(ver_json) = serde_json::from_slice::<Value>(&ver_out.stdout) else {
            println!("Skipping real wisp contract test: wisp does not support `version` JSON yet.");
            return;
        };
        if ver_json["contract"].as_u64() != Some(u64::from(SUPPORTED_CONTRACT)) {
            println!("Skipping real wisp contract test: contract is {:?}.", ver_json["contract"]);
            return;
        }

        let temp_home = std::env::temp_dir().join(format!("wisp-bridge-real-wisp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_home);
        let temp_data = temp_home.join("data");
        std::fs::create_dir_all(&temp_data).unwrap();

        // Point isolated WISP_STUDY_HOME to temp_data and mirror `cli.json` pointing to the real `wisp` binary.
        std::fs::write(
            temp_home.join("settings.json"),
            serde_json::to_vec_pretty(&json!({ "dataDir": temp_data })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            temp_home.join("cli.json"),
            serde_json::to_vec_pretty(&json!({
                "wisp": real_wisp.path,
                "appVersion": ver_json["appVersion"],
                "contract": SUPPORTED_CONTRACT
            }))
            .unwrap(),
        )
        .unwrap();

        unsafe {
            std::env::set_var("WISP_STUDY_HOME", &temp_home);
        }

        // Create an isolated library using the real `wisp` CLI.
        let create_out = Command::new(&real_wisp.path)
            .args(["create_library", "--name", "IBD 单细胞", "--topic", "Crohn disease", "--color", "green"])
            .output()
            .unwrap();
        assert!(
            create_out.status.success(),
            "wisp create_library failed: {}",
            String::from_utf8_lossy(&create_out.stderr)
        );
        let created_lib: Value = serde_json::from_slice(&create_out.stdout).unwrap();
        let lib_id = created_lib["id"].as_str().unwrap().to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mcp = Arc::new(McpPool::new(None, Duration::from_secs(30)));
        let req_lock = Arc::new(Mutex::new(()));
        let server_mcp = mcp.clone();
        let server_lock = req_lock.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(4) {
                let _ = handle_connection(stream, &server_lock, &server_mcp, true);
            }
        });

        // 1. Initial GET /status against real `wisp mcp` (paper not in library yet).
        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(
            s1,
            "GET /status?doi=10.1053%2Fj.gastro.2025.01.001 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp1 = String::new();
        s1.read_to_string(&mut resp1).unwrap();
        let body1: Value = serde_json::from_str(resp1.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body1["ok"], true, "{body1}");
        assert_eq!(body1["contract"], 1);
        assert_eq!(body1["defaultLibrary"], lib_id);
        assert!(body1["matched"].is_null(), "{body1}");

        // 2. POST /ingest creates paper offline + attaches FlateDecode main PDF, FlateDecode Peer Review PDF, XLSX, duplicate XLSX, and blocks fake HTML PDF.
        let main_pdf = text_pdf(
            &[
                "A Myeloid Lineage\nAbstract\nSIRPa+ cells in Crohn disease.",
                "Results\nAnti-TNF resistance signature.",
            ],
            true,
        );
        let peer_pdf = text_pdf(&["Peer Review File\nReviewer #1:\nPlease clarify gating strategy."], true);
        let xlsx = minimal_zip(&[("xl/workbook.xml", b"<workbook/>")]);
        let fake_html = b"<!DOCTYPE html><html><head><title>Cloudflare Challenge</title></head></html>";

        let payload = serde_json::to_vec(&json!({
            "libraryId": lib_id,
            "lookupMetadata": false,
            "paper": {
                "title": "A Myeloid Lineage Signifying Anti-tumor Necrosis Factor Resistance in Crohn's Disease",
                "authors": "Li, Wei; Chen, Yu",
                "journal": "Gastroenterology",
                "year": 2025,
                "doi": "10.1053/j.gastro.2025.01.001",
                "pmid": "39000001",
                "url": "https://www.gastrojournal.org/article/S0016-5085(25)00001-1/fulltext",
                "abstractText": "Single-cell atlas of anti-TNF resistance."
            },
            "files": [
                {
                    "url": "https://pdf.sciencedirectassets.com/main.pdf",
                    "fileName": "main.pdf",
                    "kind": "fulltext",
                    "dataBase64": encode_b64(&main_pdf)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc1.pdf",
                    "fileName": "mmc1.pdf",
                    "kind": "supplement",
                    "linkText": "Supplementary Data 1",
                    "dataBase64": encode_b64(&peer_pdf)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc2.xlsx",
                    "fileName": "mmc2.xlsx",
                    "kind": "supplement",
                    "roleHint": "table",
                    "linkText": "Table S1",
                    "dataBase64": encode_b64(&xlsx)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc2.xlsx?Signature=second",
                    "fileName": "mmc2.xlsx",
                    "kind": "supplement",
                    "roleHint": "table",
                    "linkText": "Table S1",
                    "dataBase64": encode_b64(&xlsx)
                },
                {
                    "url": "https://www.gastrojournal.org/challenge.pdf",
                    "fileName": "challenge.pdf",
                    "kind": "supplement",
                    "dataBase64": encode_b64(fake_html)
                }
            ]
        }))
        .unwrap();
        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(
            s2,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        )
        .unwrap();
        s2.write_all(&payload).unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        let body2: Value = serde_json::from_str(resp2.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body2["ok"], true, "{body2}");
        assert_eq!(body2["paperAdded"], true, "{body2}");
        assert_eq!(body2["saved"].as_array().unwrap().len(), 3, "{body2}");
        assert_eq!(body2["skipped"].as_array().unwrap().len(), 1, "{body2}");
        assert_eq!(body2["failed"].as_array().unwrap().len(), 1, "{body2}");
        assert_eq!(body2["saved"][0]["pages"], 2, "{body2}");
        assert_eq!(body2["saved"][1]["pages"], 1, "{body2}");
        assert_eq!(body2["saved"][1]["note"], "同行评议 · Elsevier · Supplementary Data 1");
        assert_eq!(body2["saved"][2]["note"], "补充表格 · Elsevier · Table S1");

        let paper_id = body2["paperId"].as_str().unwrap().to_string();
        assert!(!body2["saved"][1]["resourceId"].as_str().unwrap_or("").is_empty());

        // 3. Subsequent GET /status finds the stored paper and all 3 files.
        let mut s3 = TcpStream::connect(addr).unwrap();
        write!(
            s3,
            "GET /status?doi=10.1053%2Fj.gastro.2025.01.001 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp3 = String::new();
        s3.read_to_string(&mut resp3).unwrap();
        let body3: Value = serde_json::from_str(resp3.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body3["matched"]["id"], paper_id);
        assert_eq!(body3["matched"]["hasMainPdf"], true);
        assert_eq!(body3["matched"]["fulltext"], "stored");
        assert_eq!(body3["matched"]["files"].as_array().unwrap().len(), 3);

        // 4. Re-sending another `fulltext` PDF for the same paper skips adding a second main PDF.
        let second_main = text_pdf(&["Alternate PDF copy"], true);
        let dup_main_payload = serde_json::to_vec(&json!({
            "libraryId": lib_id,
            "lookupMetadata": false,
            "paper": {
                "title": "A Myeloid Lineage Signifying Anti-tumor Necrosis Factor Resistance in Crohn's Disease",
                "doi": "10.1053/j.gastro.2025.01.001"
            },
            "files": [{
                "url": "https://pdf.sciencedirectassets.com/alt.pdf",
                "fileName": "alt.pdf",
                "kind": "fulltext",
                "dataBase64": encode_b64(&second_main)
            }]
        }))
        .unwrap();
        let mut s4 = TcpStream::connect(addr).unwrap();
        write!(
            s4,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            dup_main_payload.len()
        )
        .unwrap();
        s4.write_all(&dup_main_payload).unwrap();
        let mut resp4 = String::new();
        s4.read_to_string(&mut resp4).unwrap();
        let body4: Value = serde_json::from_str(resp4.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body4["ok"], true, "{body4}");
        assert_eq!(body4["paperAdded"], false);
        assert_eq!(body4["saved"].as_array().unwrap().len(), 0);
        assert_eq!(body4["skipped"].as_array().unwrap().len(), 1);

        // 5. Verify via real `wisp read_fulltext` & `search_fulltext --in all` that both main PDF and Peer Review supplement PDF pages were indexed.
        let main_ft = Command::new(&real_wisp.path)
            .args(["read_fulltext", "--library", &lib_id, "--paper-id", &paper_id])
            .output()
            .unwrap();
        let main_ft_json: Value = serde_json::from_slice(&main_ft.stdout).unwrap();
        assert_eq!(main_ft_json["pages"].as_array().unwrap().len(), 2, "{main_ft_json}");

        let peer_search = Command::new(&real_wisp.path)
            .args([
                "search_fulltext",
                "--library",
                &lib_id,
                "--paper-id",
                &paper_id,
                "--in",
                "all",
                "--query",
                "gating strategy",
            ])
            .output()
            .unwrap();
        let peer_search_json: Value = serde_json::from_slice(&peer_search.stdout).unwrap();
        assert!(
            !peer_search_json["hits"].as_array().unwrap().is_empty(),
            "expected Peer Review supplement PDF text to be indexed and searchable via `in: all`: {peer_search_json}"
        );

        mcp.shutdown_now();
        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
        }
        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[test]
    fn pmc_interstitial_metadata_ingest_creates_entry_and_renders_diagnostic_logs() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let temp_home = std::env::temp_dir().join(format!("wisp-bridge-pmc-interstitial-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_home);
        std::fs::create_dir_all(&temp_home).unwrap();

        let wisp_bin = build_mock_wisp_binary(&temp_home);
        unsafe {
            std::env::set_var("WISP_STUDY_HOME", &temp_home);
            std::env::remove_var("WISP_BIN");
            std::env::set_var("MOCK_WISP_CONTRACT", "1");
        }
        std::fs::write(
            temp_home.join("cli.json"),
            serde_json::to_vec_pretty(&json!({
                "wisp": wisp_bin,
                "appVersion": "0.26.0",
                "contract": 1
            }))
            .unwrap(),
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mcp = Arc::new(McpPool::new(None, Duration::from_secs(10)));
        let req_lock = Arc::new(Mutex::new(()));
        let server_mcp = mcp.clone();
        let server_lock = req_lock.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(2) {
                let _ = handle_connection(stream, &server_lock, &server_mcp, true);
            }
        });

        let payload = serde_json::to_vec(&json!({
            "libraryId": "L-ibd",
            "lookupMetadata": true,
            "paper": {
                "title": "New Paper From Browser",
                "doi": "10.1038/s41586-026-00001-1",
                "pmid": "36476645",
                "url": "https://pmc.ncbi.nlm.nih.gov/articles/PMC9729309/",
                "publisherUrl": "https://doi.org/10.1038/s41586-026-00001-1"
            },
            "files": [],
            "clientTraces": [
                {
                    "ok": false,
                    "label": "正文 PDF",
                    "requestedUrl": "https://pmc.ncbi.nlm.nih.gov/articles/PMC9729309/pdf/main.pdf",
                    "finalUrl": "https://pmc.ncbi.nlm.nih.gov/articles/PMC9729309/pdf/main.pdf",
                    "via": "window.fetch",
                    "httpStatus": 200,
                    "contentType": "text/html; charset=utf-8",
                    "sizeBytes": 148,
                    "headPreview": "<!DOCTYPE html><html><head><title>Preparing to download ...</title></head>",
                    "retries": 0,
                    "elapsedMs": 85,
                    "error": "站点返回「Preparing to download」下载准备页，未直接返回文件内容"
                }
            ]
        }))
        .unwrap();

        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(
            s1,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        )
        .unwrap();
        s1.write_all(&payload).unwrap();
        let mut resp1 = String::new();
        s1.read_to_string(&mut resp1).unwrap();
        let body1: Value = serde_json::from_str(resp1.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body1["ok"], true, "{body1}");
        assert_eq!(body1["paperAdded"], true, "{body1}");
        assert_eq!(body1["saved"].as_array().unwrap().len(), 0);
        assert_eq!(body1["failed"].as_array().unwrap().len(), 0);

        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(s2, "GET /logs HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        assert!(resp2.contains("新建入库"), "{resp2}");
        assert!(resp2.contains("FAIL"), "{resp2}");
        assert!(resp2.contains("Preparing to download"), "{resp2}");

        mcp.shutdown_now();
        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
            std::env::remove_var("MOCK_WISP_CONTRACT");
        }
        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[test]
    fn wechat_article_markdown_fulltext_and_figures_end_to_end() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
        }

        let Ok(real_wisp) = resolve_wisp_binary(None) else {
            println!("Skipping WeChat real wisp test: no local wisp installation found.");
            return;
        };
        let Ok(ver_out) = Command::new(&real_wisp.path).arg("version").output() else { return };
        let Ok(ver_json) = serde_json::from_slice::<Value>(&ver_out.stdout) else { return };
        if ver_json["contract"].as_u64() != Some(u64::from(SUPPORTED_CONTRACT)) {
            return;
        }

        let temp_home = std::env::temp_dir().join(format!("wisp-bridge-wechat-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_home);
        let temp_data = temp_home.join("data");
        std::fs::create_dir_all(&temp_data).unwrap();

        std::fs::write(
            temp_home.join("settings.json"),
            serde_json::to_vec_pretty(&json!({ "dataDir": temp_data })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            temp_home.join("cli.json"),
            serde_json::to_vec_pretty(&json!({
                "wisp": real_wisp.path,
                "appVersion": ver_json["appVersion"],
                "contract": SUPPORTED_CONTRACT
            }))
            .unwrap(),
        )
        .unwrap();

        unsafe {
            std::env::set_var("WISP_STUDY_HOME", &temp_home);
        }

        let create_out = Command::new(&real_wisp.path)
            .args(["create_library", "--name", "公众号精选", "--topic", "Bioinformatics", "--color", "green"])
            .output()
            .unwrap();
        assert!(create_out.status.success());
        let created_lib: Value = serde_json::from_slice(&create_out.stdout).unwrap();
        let lib_id = created_lib["id"].as_str().unwrap().to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mcp = Arc::new(McpPool::new(None, Duration::from_secs(30)));
        let req_lock = Arc::new(Mutex::new(()));
        let server_mcp = mcp.clone();
        let server_lock = req_lock.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(3) {
                let _ = handle_connection(stream, &server_lock, &server_mcp, true);
            }
        });

        let md_body = "# 微信学习法\n\n- **来源**：微信公众号 · 生信技能树\n- **作者**：xuzhougeng\n\n---\n\n## 核心流程\n\n```r\nlibrary(Seurat)\nobj <- RunUMAP(obj, dims = 1:30)\n```\n";
        let png_1x1 = decode_base64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==").unwrap();

        let payload = serde_json::to_vec(&json!({
            "libraryId": lib_id,
            "lookupMetadata": false,
            "paper": {
                "title": "微信学习法",
                "authors": "xuzhougeng",
                "journal": "微信公众号 · 生信技能树",
                "year": 2026,
                "url": "https://mp.weixin.qq.com/s/test_wechat_01",
                "abstractText": "微信公众号生物信息学方法推文解析与归档。"
            },
            "files": [
                {
                    "url": "https://mp.weixin.qq.com/s/test_wechat_01",
                    "fileName": "微信学习法.md",
                    "kind": "fulltext",
                    "roleHint": "wechat_article",
                    "linkText": "微信推文全文",
                    "dataBase64": encode_b64(md_body.as_bytes())
                },
                {
                    "url": "https://mmbiz.qpic.cn/mmbiz_png/demo123/640?wx_fmt=png",
                    "fileName": "fig-01.png",
                    "kind": "supplement",
                    "roleHint": "wechat_figure",
                    "linkText": "图1 流程概览",
                    "dataBase64": encode_b64(&png_1x1)
                }
            ]
        }))
        .unwrap();

        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(
            s1,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        )
        .unwrap();
        s1.write_all(&payload).unwrap();
        let mut resp1 = String::new();
        s1.read_to_string(&mut resp1).unwrap();
        let body1: Value = serde_json::from_str(resp1.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body1["ok"], true, "{body1}");
        assert_eq!(body1["paperAdded"], true, "{body1}");
        assert_eq!(body1["saved"].as_array().unwrap().len(), 2, "{body1}");
        assert_eq!(body1["saved"][0]["kind"], "fulltext");
        assert_eq!(body1["saved"][0]["format"], "md");
        assert_eq!(body1["saved"][0]["fileName"], "微信学习法.md");
        assert_eq!(body1["saved"][1]["note"], "推文配图 · 微信公众号 · 图1 流程概览");
        let paper_id = body1["paperId"].as_str().unwrap().to_string();

        // Short 5-char CJK title ("微信学习法") matches via `/status` and reports `hasMainPdf: true` (`fulltext: "stored"`).
        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(
            s2,
            "GET /status?title=%E5%BE%AE%E4%BF%A1%E5%AD%A6%E4%B9%A0%E6%B3%95 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        let body2: Value = serde_json::from_str(resp2.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body2["matched"]["id"], paper_id, "{body2}");
        assert_eq!(body2["matched"]["hasMainPdf"], true, "{body2}");
        assert_eq!(body2["matched"]["fulltext"], "stored", "{body2}");

        // Re-sending the same Markdown fulltext skips duplicating `fulltext`.
        let mut s3 = TcpStream::connect(addr).unwrap();
        write!(
            s3,
            "POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        )
        .unwrap();
        s3.write_all(&payload).unwrap();
        let mut resp3 = String::new();
        s3.read_to_string(&mut resp3).unwrap();
        let body3: Value = serde_json::from_str(resp3.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body3["ok"], true, "{body3}");
        assert_eq!(body3["paperAdded"], false, "{body3}");
        assert_eq!(body3["saved"].as_array().unwrap().len(), 0, "{body3}");
        assert_eq!(body3["skipped"].as_array().unwrap().len(), 2, "{body3}");

        // Verify Wisp Study natively indexed the Markdown code snippet into `search_fulltext`.
        let search_out = Command::new(&real_wisp.path)
            .args([
                "search_fulltext",
                "--library",
                &lib_id,
                "--paper-id",
                &paper_id,
                "--query",
                "RunUMAP",
            ])
            .output()
            .unwrap();
        let search_json: Value = serde_json::from_slice(&search_out.stdout).unwrap();
        assert!(!search_json["hits"].as_array().unwrap().is_empty(), "{search_json}");

        mcp.shutdown_now();
        unsafe {
            std::env::remove_var("WISP_STUDY_HOME");
        }
        let _ = std::fs::remove_dir_all(&temp_home);
    }
}
