use anyhow::{Context, Result, anyhow, bail};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use url::Url;
use wisp_core::libraries::{self, LibraryInfo};
use wisp_core::lookup::{self, Identifier};
use wisp_core::model::{Paper, normalize_doi, normalize_pmid, strip_markup, title_key};
use wisp_core::settings::{Session, Settings, default_root, session_file, settings_file};
use wisp_core::store::Store;
use wisp_core::{docx, fulltext, openaccess, table, webpage};

const DEFAULT_PORT: u16 = 19421;
const BRIDGE_HEADER: &str = "wisp-local-v1";
const MAX_BODY_BYTES: usize = 200 << 20; // 200 MB
const NOTE_MAX_CHARS: usize = 200;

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

struct RawHttp {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn main() -> Result<()> {
    let mut port = std::env::var("WISP_BRIDGE_PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(DEFAULT_PORT);
    let mut quiet = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" | "-p" => {
                port = args.next().and_then(|v| v.parse().ok()).ok_or_else(|| anyhow!("--port 需要 1–65535 的端口号"))?;
            }
            "--quiet" | "-q" => quiet = true,
            "--help" | "-h" => {
                println!("Wisp Study Local Browser Bridge\nUsage: wisp_bridge [--port 19421] [--quiet]");
                return Ok(());
            }
            other => bail!("未知参数：{other}"),
        }
    }

    if let Ok(settings) = Settings::load(&settings_file()) {
        wisp_net::set_proxy(&settings.proxy);
        wisp_net::set_contact(settings.contact());
    }

    let addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&addr).with_context(|| format!("无法监听 {addr}（可能已有另一个 wisp_bridge 正在运行）"))?;
    if !quiet {
        let root = current_data_root();
        println!("Wisp Study Bridge 已启动：http://{addr}");
        println!("数据目录：{}", root.display());
        println!("请在浏览器（Tampermonkey）打开文献页面点击右下角「Wisp」浮标即可一键入库。按 Ctrl+C 退出。");
    }

    let lock = Arc::new(Mutex::new(()));
    for stream in listener.incoming().flatten() {
        let lock = lock.clone();
        std::thread::spawn(move || {
            let _ = handle_connection(stream, &lock, quiet);
        });
    }
    Ok(())
}

fn current_data_root() -> PathBuf {
    let default = default_root();
    Settings::load(&settings_file()).map(|s| s.data_root(&default)).unwrap_or(default)
}

fn current_session() -> Session {
    std::fs::read(session_file()).ok().and_then(|b| serde_json::from_slice::<Session>(&b).ok()).unwrap_or_default()
}

fn handle_connection(mut stream: TcpStream, lock: &Mutex<()>, quiet: bool) -> Result<()> {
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

    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let (status, body) = match (req.method.as_str(), path) {
        ("GET", "/status") => match handle_status(&params) {
            Ok(val) => (200, val),
            Err(err) => (500, json!({"ok": false, "error": format!("{err:#}")})),
        },
        ("POST", "/log") => match serde_json::from_slice::<Value>(&req.body) {
            Ok(entry) => {
                log_client_event(&entry);
                (200, json!({"ok": true, "logDir": logs_dir()}))
            }
            Err(err) => (400, json!({"ok": false, "error": format!("日志 JSON 解析失败：{err}")})),
        },
        ("POST", "/ingest") => match serde_json::from_slice::<IngestRequest>(&req.body).context("请求 JSON 解析失败").and_then(handle_ingest) {
            Ok(val) => {
                if !quiet {
                    println!(
                        "[ingest] {} -> 保存 {} 个文件，跳过 {} 个，失败 {} 个",
                        val["paperTitle"].as_str().unwrap_or(""),
                        val["saved"].as_array().map_or(0, Vec::len),
                        val["skipped"].as_array().map_or(0, Vec::len),
                        val["failed"].as_array().map_or(0, Vec::len),
                    );
                }
                (200, val)
            }
            Err(err) => {
                append_log_record(
                    &json!({"ts": wisp_core::time::now_iso(), "event": "ingest_error", "error": format!("{err:#}")}),
                    &format!("[{}] [INGEST_ERROR] {err:#}\n", wisp_core::time::now_iso()),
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

fn list_usable_libraries() -> (PathBuf, Session, Vec<LibraryInfo>) {
    let root = current_data_root();
    let session = current_session();
    let mut libs = libraries::shelved(&root);
    if libs.is_empty() {
        libs = libraries::list(&root);
    } else if !session.library.is_empty()
        && !libs.iter().any(|l| l.id == session.library)
        && let Some(draft) = libraries::list(&root).into_iter().find(|l| l.id == session.library)
    {
        libs.insert(0, draft);
    }
    (root, session, libs)
}

fn pick_library<'a>(libs: &'a [LibraryInfo], requested: &str, session_lib: &str) -> Option<&'a LibraryInfo> {
    if !requested.trim().is_empty() {
        return libs.iter().find(|l| l.id == requested.trim() || l.name == requested.trim());
    }
    if !session_lib.is_empty() && let Some(active) = libs.iter().find(|l| l.id == session_lib) {
        return Some(active);
    }
    libs.first()
}

fn find_matching_paper(store: &Store, doi: &str, pmid: &str, title: &str) -> Result<Option<(Paper, bool)>> {
    let norm_doi = normalize_doi(doi);
    let norm_pmid = normalize_pmid(pmid);
    let tkey = title_key(title);
    if norm_doi.is_empty() && norm_pmid.is_empty() && tkey.is_empty() {
        return Ok(None);
    }
    let inbox_ids: std::collections::HashSet<String> = store.inbox()?.into_iter().map(|p| p.id).collect();
    let all = store.papers_with_inbox()?;
    if !norm_doi.is_empty() && let Some(p) = all.iter().find(|p| normalize_doi(&p.doi) == norm_doi) {
        return Ok(Some((p.clone(), inbox_ids.contains(&p.id))));
    }
    if !norm_pmid.is_empty() && let Some(p) = all.iter().find(|p| normalize_pmid(&p.pmid) == norm_pmid) {
        return Ok(Some((p.clone(), inbox_ids.contains(&p.id))));
    }
    if tkey.len() >= 12 && let Some(p) = all.iter().find(|p| title_key(&p.title) == tkey) {
        return Ok(Some((p.clone(), inbox_ids.contains(&p.id))));
    }
    Ok(None)
}

fn handle_status(params: &HashMap<String, String>) -> Result<Value> {
    let (root, session, libs) = list_usable_libraries();
    let requested_lib = params.get("library").map(String::as_str).unwrap_or("");
    let chosen = pick_library(&libs, requested_lib, &session.library);
    let doi = params.get("doi").map(String::as_str).unwrap_or("");
    let pmid = params.get("pmid").map(String::as_str).unwrap_or("");
    let title = params.get("title").map(String::as_str).unwrap_or("");

    let mut matched = Value::Null;
    if let Some(lib) = chosen
        && let Ok(store) = Store::open(&lib.dir)
        && let Some((paper, in_inbox)) = find_matching_paper(&store, doi, pmid, title)?
    {
        let files = store.paper_files(&paper.id).unwrap_or_default();
        let has_main = files.iter().any(|f| f.kind == "fulltext");
        matched = json!({
            "id": paper.id,
            "title": paper.title,
            "fulltext": paper.fulltext,
            "inInbox": in_inbox,
            "hasMainPdf": has_main,
            "files": files.iter().map(|f| json!({
                "id": f.id,
                "kind": f.kind,
                "title": f.title,
                "format": f.format,
                "note": f.note,
                "sizeBytes": f.size_bytes,
            })).collect::<Vec<_>>(),
        });
    }

    Ok(json!({
        "ok": true,
        "bridgeVersion": env!("CARGO_PKG_VERSION"),
        "dataRoot": root,
        "defaultLibrary": chosen.map(|l| l.id.as_str()).unwrap_or(""),
        "sessionPaper": session.paper,
        "libraries": libs.iter().map(|l| json!({
            "id": l.id,
            "name": l.name,
            "papers": l.paper_count,
            "active": l.id == session.library,
            "draft": l.draft,
        })).collect::<Vec<_>>(),
        "matched": matched,
    }))
}

fn handle_ingest(req: IngestRequest) -> Result<Value> {
    let (_, session, libs) = list_usable_libraries();
    if libs.is_empty() {
        bail!("未找到任何 Wisp Study 文献库，请先在 Wisp Study 中创建一个文献库。");
    }
    let chosen = pick_library(&libs, &req.library_id, &session.library).ok_or_else(|| anyhow!("找不到指定的文献库：{}", req.library_id))?.clone();
    let mut store = Store::open(&chosen.dir)?;

    let (paper, paper_added) = resolve_or_create_paper(&mut store, &req)?;
    let existing_files = store.paper_files(&paper.id)?;
    let existing_ids: std::collections::HashSet<String> = existing_files.iter().map(|f| f.id.clone()).collect();
    let mut has_fulltext = existing_files.iter().any(|f| f.kind == "fulltext");

    let mut saved = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();

    for item in &req.files {
        let bytes = if !item.data_base64.trim().is_empty() {
            match decode_base64(&item.data_base64) {
                Ok(b) => b,
                Err(err) => {
                    failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": format!("Base64 解码失败：{err}")}));
                    continue;
                }
            }
        } else if webpage::is_address(&item.url) {
            match wisp_net::download(&item.url) {
                Ok(b) => b,
                Err(err) => {
                    failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": err}));
                    continue;
                }
            }
        } else {
            failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": "既没有文件内容也没有有效网址"}));
            continue;
        };

        let want_main = item.kind == "fulltext";
        let (clean_name, format) = match inspect_bytes(&item.url, &item.file_name, &bytes, want_main) {
            Ok(pair) => pair,
            Err(reason) => {
                failed.push(json!({"url": item.url, "fileName": item.file_name, "reason": reason}));
                continue;
            }
        };

        let pdf_pages = (format == "pdf").then(|| fulltext::pdf_pages(&bytes));
        let actual_kind = if want_main && !has_fulltext && format == "pdf" { "fulltext" } else { "supplement" };
        let save_name = if actual_kind == "fulltext" { main_pdf_name(&paper) } else { clean_name };
        let source = source_label(&item.url, &req.paper.url);

        let mut stored = match store.import_fetched(
            &paper.id,
            &save_name,
            &bytes,
            actual_kind,
            if item.url.is_empty() { &req.paper.url } else { &item.url },
            &source,
            if actual_kind == "fulltext" { "published" } else { "" },
        ) {
            Ok(f) => f,
            Err(err) => {
                failed.push(json!({"url": item.url, "fileName": save_name, "reason": format!("{err:#}")}));
                continue;
            }
        };

        if actual_kind == "fulltext" {
            has_fulltext = true;
        }
        let already_had = existing_ids.contains(&stored.id);
        if let Some(pages) = &pdf_pages {
            let need_save = if actual_kind == "fulltext" {
                store.needs_structure(&stored.id).unwrap_or(true)
            } else {
                store.fulltext_pages(&stored.id).ok().flatten().is_none()
            };
            if need_save {
                let _ = store.save_fulltext_pages(&stored.id, pages);
            }
        }

        let note = if actual_kind == "supplement" && stored.note.is_empty() {
            let chosen_note = if !item.note.trim().is_empty() {
                truncate_chars(item.note.trim(), NOTE_MAX_CHARS)
            } else {
                infer_note(item, &save_name, &format, &source, pdf_pages.as_ref().and_then(|r| r.as_ref().ok()).map(Vec::as_slice))
            };
            if !chosen_note.is_empty() {
                let _ = store.set_file_note(&stored.id, &chosen_note);
                stored.note = chosen_note.clone();
            }
            chosen_note
        } else {
            stored.note.clone()
        };

        let mut entry = json!({
            "resourceId": stored.id,
            "fileName": stored.title,
            "kind": stored.kind,
            "format": stored.format,
            "sizeBytes": stored.size_bytes,
            "note": note,
        });
        if let Some(Ok(pages)) = &pdf_pages {
            entry["pages"] = json!(pages.len());
        } else if let Some(Err(reason)) = &pdf_pages {
            entry["textError"] = json!(reason);
        }

        if already_had {
            skipped.push(entry);
        } else {
            saved.push(entry);
        }
    }

    let result = json!({
        "ok": true,
        "libraryId": chosen.id,
        "libraryName": chosen.name,
        "paperId": paper.id,
        "paperTitle": paper.title,
        "paperAdded": paper_added,
        "saved": saved,
        "skipped": skipped,
        "failed": failed,
        "logFile": logs_dir().join("bridge.log"),
    });
    log_ingest_run(&req, &result);
    Ok(result)
}

fn resolve_or_create_paper(store: &mut Store, req: &IngestRequest) -> Result<(Paper, bool)> {
    if !req.paper_id.trim().is_empty() {
        let p = store.get_paper(req.paper_id.trim())?;
        if store.in_trash(&p.id)? {
            bail!("「{}」在回收站里，请先在 Wisp Study 回收站恢复它。", p.title);
        }
        return Ok((p, false));
    }

    if let Some((existing, _)) = find_matching_paper(store, &req.paper.doi, &req.paper.pmid, &req.paper.title)? {
        if store.in_trash(&existing.id)? {
            bail!("「{}」在回收站里，请先在 Wisp Study 回收站恢复它。", existing.title);
        }
        return Ok((existing, false));
    }

    let doi = normalize_doi(&req.paper.doi);
    let pmid = normalize_pmid(&req.paper.pmid);
    let page_paper = Paper {
        title: strip_markup(&req.paper.title),
        authors: req.paper.authors.trim().to_string(),
        journal: strip_markup(&req.paper.journal),
        year: req.paper.year.filter(|y| (1800..=2200).contains(y)),
        doi: doi.clone(),
        pmid: pmid.clone(),
        url: req.paper.url.trim().to_string(),
        abstract_text: strip_markup(&req.paper.abstract_text),
        publication_status: if req.paper.url.contains("biorxiv.org") || req.paper.url.contains("medrxiv.org") || req.paper.url.contains("arxiv.org") {
            "preprint".into()
        } else {
            "published".into()
        },
        source: "网址导入".into(),
        ..Default::default()
    };

    let want_lookup = req.lookup_metadata.unwrap_or(true);
    let id = if !doi.is_empty() {
        Some(Identifier::Doi(doi))
    } else if !pmid.is_empty() {
        Some(Identifier::Pmid(pmid))
    } else {
        None
    };

    let mut candidate = match id.filter(|_| want_lookup).and_then(|ident| wisp_net::lookup_paper(&ident).ok()) {
        Some(looked_up) if page_paper.title.is_empty() => looked_up,
        Some(looked_up) => lookup::merge_lookup(looked_up, page_paper),
        None => page_paper,
    };
    if candidate.title.trim().is_empty() {
        bail!("库中尚无此文献，且页面未能识别出文献标题或可查询的 DOI / PMID。");
    }
    if candidate.source.is_empty() {
        candidate.source = "网址导入".into();
    }

    let mut imported = store.import_papers(vec![candidate])?;
    if let Some(added) = imported.added.pop() {
        return Ok((added, true));
    }
    if let Some(held) = imported.skipped.pop() {
        if held.in_trash {
            bail!("「{}」在回收站里，请先在 Wisp Study 回收站恢复它。", held.title);
        }
        return Ok((store.get_paper(&held.existing_id)?, false));
    }
    bail!("无法创建或定位该文献条目。");
}

fn main_pdf_name(paper: &Paper) -> String {
    let base = if paper.authors.trim().is_empty() { paper.title.clone() } else { paper.citation() };
    let clean: String = base.chars().map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { ' ' } else { c }).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("{}.pdf", if clean.is_empty() { "全文".to_string() } else { truncate_chars(&clean, 80) })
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
    let s: String = raw.chars().map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c }).collect();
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

    let format = if openaccess::is_pdf(bytes) {
        "pdf".to_string()
    } else if expect_pdf || ext == "pdf" {
        let hint = html_title_or_snippet(bytes);
        return Err(format!("拿到的不是 PDF（{}）", if hint.is_empty() { "多半是阅读器外壳页、登录页或验证页".into() } else { format!("返回内容：{hint}") }));
    } else if is_html_bytes(bytes) {
        let hint = html_title_or_snippet(bytes);
        return Err(format!("拿到的不是文件而是 HTML 网页（{}）", if hint.is_empty() { "可能需要登录或二次点击下载".into() } else { format!("页面标题/片段：{hint}") }));
    } else if bytes.starts_with(b"PK\x03\x04") {
        match docx::Zip::read(bytes) {
            Ok(z) if z.has("xl/workbook.xml") => if ext == "xlsm" { "xlsm" } else { "xlsx" }.into(),
            Ok(z) if z.has("word/document.xml") => "docx".into(),
            Ok(z) if z.has("ppt/presentation.xml") => "pptx".into(),
            _ => "zip".into(),
        }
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
    } else if !ext.is_empty() {
        ext
    } else if std::str::from_utf8(&bytes[..bytes.len().min(4096)]).is_ok() {
        "txt".into()
    } else {
        "bin".into()
    };

    let generic = matches!(raw_stem.to_ascii_lowercase().as_str(), "" | "download" | "file" | "content" | "pdf" | "pdfft" | "epdf" | "attachment");
    let stem = if generic {
        let host = webpage::host(url);
        if host.is_empty() { "attachment".into() } else { sanitize_name(host) }
    } else {
        raw_stem.to_string()
    };
    Ok((format!("{}.{format}", truncate_chars(&stem, 100)), format))
}

fn source_label(file_url: &str, page_url: &str) -> String {
    let target = if !page_url.trim().is_empty() { page_url } else { file_url };
    let h = webpage::host(target).to_ascii_lowercase();
    let fl = file_url.to_ascii_lowercase();
    if h.ends_with("nature.com") || (h.ends_with("springer.com") && (fl.contains("10.1038") || fl.contains("/41586_") || fl.contains("/41467_") || fl.contains("/41591_"))) {
        "Nature".into()
    } else if h.ends_with("biomedcentral.com") {
        "BMC".into()
    } else if h.ends_with("springer.com") || h.ends_with("springernature.com") {
        "Springer".into()
    } else if h.ends_with("sciencedirect.com")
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
    } else if h.ends_with("oup.com") {
        "Oxford".into()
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
    } else {
        webpage::host(target).to_string()
    }
}

fn infer_note(item: &IncomingFile, save_name: &str, format: &str, source: &str, pages: Option<&[String]>) -> String {
    let hay = format!("{} {} {} {}", item.role_hint, item.link_text, item.url, save_name).to_ascii_lowercase();
    let page_peer = pages.and_then(|p| p.iter().find(|s| !s.trim().is_empty())).is_some_and(|first| {
        first.lines().filter(|l| !l.trim().is_empty()).take(8).any(|l| {
            let low = l.trim().to_ascii_lowercase();
            ["peer review file", "transparent peer review", "open peer review", "peer review report", "reviewer #1", "reviewer 1", "decision letter", "author rebuttal", "author response", "referee report"]
                .iter()
                .any(|m| low.contains(m))
        })
    });
    let is_peer = item.role_hint == "peer_review"
        || page_peer
        || ["peer_review", "peer-review", "peerreview", "review file", "review_file", "reviewer", "decision letter", "decision_letter", "rebuttal", "author response", "author_response", "referee", "同行评议", "审稿"]
            .iter()
            .any(|k| hay.contains(k));

    let role = if is_peer {
        "同行评议"
    } else if table::is_table(format) {
        "补充表格"
    } else {
        "补充材料"
    };

    let mut parts = vec![role.to_string()];
    if !source.is_empty() {
        parts.push(source.to_string());
    }
    let label = item.link_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let stem = split_ext(save_name).0;
    if !label.is_empty() && label.chars().count() <= 60 && !label.eq_ignore_ascii_case(save_name) && !label.eq_ignore_ascii_case(stem) && !matches!(label.to_ascii_lowercase().as_str(), "download" | "pdf" | "download pdf") {
        parts.push(label);
    }
    truncate_chars(&parts.join(" · "), NOTE_MAX_CHARS)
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
            let t = strip_markup(&after[..end]).split_whitespace().collect::<Vec<_>>().join(" ");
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
    let ts = wisp_core::time::now_iso();
    let event = entry["event"].as_str().unwrap_or("client_log");
    let page_url = entry["pageUrl"].as_str().unwrap_or("");
    let title = entry["paperTitle"].as_str().unwrap_or("");
    let mut record = entry.clone();
    if record.is_object() {
        record["ts"] = json!(ts);
    }

    let mut text = format!("============================================================\n[{ts}] [{event}] {title}\n页面: {page_url}\n");
    if let Some(note) = entry["summary"].as_str() && !note.is_empty() {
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
    if !err.is_empty() {
        s.push_str(&format!("    错误: {err}\n"));
    }
    if !head.is_empty() && (!ok || ct.contains("html")) {
        s.push_str(&format!("    首部预览: {head}\n"));
    }
    s
}

fn log_ingest_run(req: &IngestRequest, result: &Value) {
    let ts = wisp_core::time::now_iso();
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
        "============================================================\n[{ts}] [INGEST] 文献库「{}」 | {}\n页面: {} | DOI: {}\n",
        result["libraryName"].as_str().unwrap_or(""),
        result["paperTitle"].as_str().unwrap_or(""),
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
                cards.push_str(&format!("<div class='sub'>页面：<a href='{page_url}' target='_blank'>{page_url}</a>{}</div>", if lib.is_empty() { String::new() } else { format!(" · 目标库：<b>{lib}</b> · 新增 {saved_n} / 跳过 {skip_n} / 异常 {fail_n}") }));
            }
            if let Some(traces) = e["clientTraces"].as_array() && !traces.is_empty() {
                cards.push_str("<div class='sec'>浏览器拉取明细：</div><table><tr><th>状态</th><th>名称</th><th>HTTP / 通道</th><th>类型 / 大小 / 耗时</th><th>URL 与诊断详情</th></tr>");
                for t in traces {
                    let ok = t["ok"].as_bool() == Some(true);
                    let st = t["httpStatus"].as_i64().unwrap_or(0);
                    let retries = t["retries"].as_u64().unwrap_or(0);
                    let detail = format!(
                        "<div><code>{}</code></div>{}{}{}",
                        escape_html(t["requestedUrl"].as_str().unwrap_or("")),
                        if let Some(fu) = t["finalUrl"].as_str() && !fu.is_empty() && Some(fu) != t["requestedUrl"].as_str() { format!("<div class='muted'>↳ 跳转：<code>{}</code></div>", escape_html(fu)) } else { String::new() },
                        if let Some(err) = t["error"].as_str() && !err.is_empty() { format!("<div class='err'>错误：{}</div>", escape_html(err)) } else { String::new() },
                        if let Some(hp) = t["headPreview"].as_str() && !hp.is_empty() && !ok { format!("<div class='muted'>响应头/首部：<code>{}</code></div>", escape_html(hp)) } else { String::new() },
                    );
                    cards.push_str(&format!(
                        "<tr><td><span class='pill {}'>{}</span></td><td>{}</td><td>HTTP {st}<br><span class='muted'>{}</span>{}</td><td>{}<br><span class='muted'>{} B · {} ms</span></td><td>{detail}</td></tr>",
                        if ok { "ok" } else { "bad" },
                        if ok { "OK" } else { "FAIL" },
                        escape_html(t["label"].as_str().unwrap_or("")),
                        escape_html(t["via"].as_str().unwrap_or("")),
                        if retries > 0 { format!("<br><span class='warn'>重试 {retries} 次</span>") } else { String::new() },
                        escape_html(t["contentType"].as_str().unwrap_or("-")),
                        t["sizeBytes"].as_u64().unwrap_or(0),
                        t["elapsedMs"].as_u64().unwrap_or(0),
                    ));
                }
                cards.push_str("</table>");
            }
            if let Some(failed) = e["failed"].as_array() && !failed.is_empty() {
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
        <body><div class='top'><div><h2 style='margin:0 0 4px;'>Wisp Study Local Bridge · 抓取诊断日志</h2>\
        <div class='path'>本地日志文件：<code>{}</code> &nbsp;|&nbsp; JSONL：<code>{}</code></div></div>\
        <a class='btn' href='/logs'>↻ 刷新日志</a></div><div class='wrap'>{cards}</div></body></html>",
        escape_html(&dir.join("bridge.log").display().to_string()),
        escape_html(&jsonl_path.display().to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_pdf(pages: &[&str]) -> Vec<u8> {
        let mut objects: Vec<String> = vec![
            "<< /Type /Catalog /Pages 2 0 R >>".into(),
            String::new(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".into(),
        ];
        let mut kids = vec![];
        for text in pages {
            let lines: Vec<String> = text
                .lines()
                .map(|line| format!("({}) Tj T*", line.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)")))
                .collect();
            let content = format!("BT /F1 11 Tf 14 TL 72 720 Td {} ET", lines.join(" "));
            let page = objects.len() + 1;
            kids.push(format!("{page} 0 R"));
            objects.push(format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
                page + 1
            ));
            objects.push(format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()));
        }
        objects[1] = format!("<< /Type /Pages /Kids [{}] /Count {} >>", kids.join(" "), kids.len());
        let mut out = String::from("%PDF-1.4\n");
        let mut offsets = vec![];
        for (n, object) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.push_str(&format!("{} 0 obj\n{object}\nendobj\n", n + 1));
        }
        let xref = out.len();
        out.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1));
        for offset in offsets {
            out.push_str(&format!("{offset:010} 00000 n \n"));
        }
        out.push_str(&format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1));
        out.into_bytes()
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
    fn base64_and_file_inspection_work() {
        let raw = b"%PDF-1.7\nhello world!";
        let b64 = encode_b64(raw);
        assert_eq!(decode_base64(&b64).unwrap(), raw);

        assert_eq!(inspect_bytes("https://www.gastrojournal.org/article/S0016/pdfft", "", raw, true).unwrap(), ("www.gastrojournal.org.pdf".into(), "pdf".into()));
        let html = b"<!DOCTYPE html><html><head><title>Cloudflare</title></head></html>";
        assert!(inspect_bytes("https://www.gastrojournal.org/article/S0016/pdfft", "main.pdf", html, true).is_err());

        let mut z = docx::Zip::default();
        z.set("xl/workbook.xml", b"<workbook/>");
        let xlsx = z.write();
        assert_eq!(inspect_bytes("https://ars.els-cdn.com/content/image/1-s2.0-mmc2.xlsx", "mmc2.xlsx", &xlsx, false).unwrap(), ("mmc2.xlsx".into(), "xlsx".into()));
    }

    #[test]
    fn note_inference_marks_peer_review_and_tables() {
        let peer_item = IncomingFile {
            url: "https://static-content.springer.com/esm/41586_2025_MOESM2_ESM.pdf".into(),
            link_text: "Transparent Peer Review File".into(),
            ..Default::default()
        };
        assert_eq!(infer_note(&peer_item, "41586_2025_MOESM2_ESM.pdf", "pdf", "Nature", None), "同行评议 · Nature · Transparent Peer Review File");

        let table_item = IncomingFile {
            url: "https://ars.els-cdn.com/content/image/mmc2.xlsx".into(),
            link_text: "Table S1. Differentially expressed genes".into(),
            ..Default::default()
        };
        assert_eq!(infer_note(&table_item, "mmc2.xlsx", "xlsx", "Elsevier", None), "补充表格 · Elsevier · Table S1. Differentially expressed genes");
    }

    #[test]
    fn end_to_end_http_status_and_ingest_into_isolated_library() {
        let temp_home = std::env::temp_dir().join(format!("wisp-bridge-e2e-{}", wisp_core::model::new_id("T")));
        std::fs::create_dir_all(&temp_home).unwrap();
        // Point wisp_core at our isolated temporary home for this test.
        unsafe { std::env::set_var("WISP_STUDY_HOME", &temp_home) };

        let lib = libraries::create(&temp_home, "IBD 单细胞", "Crohn disease", "green").unwrap();
        let related_id = {
            let mut store = Store::open(&lib.dir).unwrap();
            store
                .add_paper(Paper {
                    title: "A Myeloid Lineage Signifying Anti-tumor Necrosis Factor Resistance in Crohn's Disease".into(),
                    authors: "Li, Wei; Chen, Yu".into(),
                    year: Some(2025),
                    doi: "10.1053/j.gastro.2025.01.001".into(),
                    pmid: "39000001".into(),
                    source: "PubMed".into(),
                    ..Default::default()
                })
                .unwrap();
            let mut related = store
                .add_paper(Paper {
                    title: "Background Epithelial Atlas in Ulcerative Colitis".into(),
                    doi: "10.1053/j.gastro.2024.09.009".into(),
                    ..Default::default()
                })
                .unwrap();
            related.decide("excluded", "留作背景对照");
            store.save_paper(&mut related).unwrap();
            related.id
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let lock = Arc::new(Mutex::new(()));
        let server_lock = lock.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(3) {
                let _ = handle_connection(stream, &server_lock, true);
            }
        });

        // 1. Request without X-Wisp-Bridge header is rejected with 403.
        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(s1, "GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").unwrap();
        let mut resp1 = String::new();
        s1.read_to_string(&mut resp1).unwrap();
        assert!(resp1.starts_with("HTTP/1.1 403"), "{resp1}");

        // 2. GET /status with X-Wisp-Bridge finds the existing Crohn's Disease paper by DOI.
        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(
            s2,
            "GET /status?doi=10.1053%2Fj.gastro.2025.01.001 HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wisp-Bridge: {BRIDGE_HEADER}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        let body2: Value = serde_json::from_str(resp2.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body2["ok"], true);
        assert_eq!(body2["matched"]["hasMainPdf"], false);
        let paper_id = body2["matched"]["id"].as_str().unwrap().to_string();

        // 3. POST /ingest attaches main PDF + Peer Review PDF + XLSX table in one shot.
        let main_pdf = text_pdf(&["A Myeloid Lineage\nAbstract\nSIRPa+ cells in Crohn disease.", "Results\nAnti-TNF resistance."]);
        let peer_pdf = text_pdf(&["Peer Review File\nReviewer #1:\nPlease clarify gating strategy."]);
        let mut z = docx::Zip::default();
        z.set("xl/workbook.xml", b"<workbook/>");
        let xlsx = z.write();

        let payload = json!({
            "libraryId": lib.id,
            "paperId": paper_id,
            "lookupMetadata": false,
            "paper": {
                "title": "A Myeloid Lineage Signifying Anti-tumor Necrosis Factor Resistance in Crohn's Disease",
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
                    "roleHint": "peer_review",
                    "linkText": "Peer Review Report",
                    "dataBase64": encode_b64(&peer_pdf)
                },
                {
                    "url": "https://ars.els-cdn.com/content/image/mmc2.xlsx",
                    "fileName": "mmc2.xlsx",
                    "kind": "supplement",
                    "roleHint": "table",
                    "linkText": "Table S1",
                    "dataBase64": encode_b64(&xlsx)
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
        assert_eq!(body3["ok"], true);
        assert_eq!(body3["saved"].as_array().unwrap().len(), 3);

        let store = Store::open(&lib.dir).unwrap();
        let updated = store.get_paper(&paper_id).unwrap();
        assert_eq!(updated.fulltext, "stored");
        let files = store.paper_files(&paper_id).unwrap();
        assert_eq!(files.len(), 3);
        assert_eq!((files[0].kind.as_str(), files[1].kind.as_str(), files[2].kind.as_str()), ("fulltext", "supplement", "supplement"));
        assert_eq!(files[1].note, "同行评议 · Elsevier · Peer Review Report");
        assert_eq!(files[2].note, "补充表格 · Elsevier · Table S1");
        assert_eq!(store.fulltext_pages(&files[0].id).unwrap().unwrap().unwrap().len(), 2);
        assert_eq!(store.fulltext_pages(&files[1].id).unwrap().unwrap().unwrap().len(), 1);
        // Pinning to released v0.24.0 preserves v0.24.0's 4-decision screening state (`excluded` = 相关) without silent main-branch migration.
        assert_eq!(store.get_paper(&related_id).unwrap().screening, "excluded");

        unsafe { std::env::remove_var("WISP_STUDY_HOME") };
        let _ = std::fs::remove_dir_all(&temp_home);
    }
}
