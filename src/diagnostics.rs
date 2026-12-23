//! Both log formats and the viewer use the same redaction boundary, including legacy events.
use super::*;

pub(super) fn safe_url(raw: &str) -> String {
    let Ok(mut u) = Url::parse(raw) else {
        return String::new();
    };
    if !matches!(u.scheme(), "http" | "https") {
        return String::new();
    }
    let _ = u.set_username("");
    let _ = u.set_password(None);
    u.set_query(None);
    u.set_fragment(None);
    u.to_string()
}

// Persist only stable provenance for signed downloads. Keep ordinary article
// parameters (e.g. a public WeChat article key) separate from diagnostic URLs.
pub(super) fn source_url(raw: &str) -> String {
    let Ok(url) = Url::parse(raw) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https") {
        return String::new();
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query_pairs().any(|(k, _)| {
            let k = k.to_ascii_lowercase();
            k.starts_with("x-amz-")
                || matches!(
                    k.as_str(),
                    "token"
                        | "signature"
                        | "key-pair-id"
                        | "md5"
                        | "guestaccesskey"
                        | "policy"
                        | "sig"
                        | "access_token"
                        | "auth"
                )
        })
    {
        return safe_url(raw);
    }
    url.to_string()
}

fn scrub(v: &mut Value, key: &str) {
    match v {
        Value::Object(fields) => {
            fields.retain(|k, _| {
                let k = k.to_ascii_lowercase();
                ![
                    "headpreview",
                    "database64",
                    "cookie",
                    "authorization",
                    "token",
                    "signature",
                    "password",
                    "headers",
                    "key-pair-id",
                    "md5",
                    "guestaccesskey",
                    "sig",
                    "access_token",
                    "abstracttext",
                ]
                .contains(&k.as_str())
                    && !k.starts_with("x-amz-")
            });
            for (k, val) in fields {
                scrub(val, k);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|t| scrub(t, key)),
        Value::String(s) => {
            let low = s.to_ascii_lowercase();
            if key.to_ascii_lowercase().ends_with("url") {
                *s = safe_url(s);
            } else if low.contains("://")
                || [
                    "token=",
                    "signature=",
                    "x-amz-",
                    "md5=",
                    "key-pair-id=",
                    "guestaccesskey=",
                    "authorization:",
                    "cookie:",
                ]
                .iter()
                .any(|k| low.contains(k))
            {
                // Error messages and publisher labels can contain arbitrary embedded URLs.
                *s = "[已省略含链接或凭据的文字]".to_owned();
            } else {
                *s = s.replace(['\r', '\n'], " ");
            }
        }
        _ => {}
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn formatted(v: &Value) -> String {
    use std::fmt::Write;
    let mut body = format!(
        "============================================================\n[{}] [{}] {}\n页面 {}\n",
        text(&v["ts"]),
        text(&v["event"]),
        text(&v["paperTitle"]),
        text(&v["pageUrl"])
    );
    for field in [
        "doi",
        "summary",
        "error",
        "libraryName",
        "runId",
        "scriptVersion",
        "bridgeVersion",
        "wispVersion",
        "stage",
    ] {
        if let Some(s) = v[field].as_str().filter(|s| !s.is_empty()) {
            let _ = writeln!(body, "  {field} {s}");
        }
    }
    for (key, label) in [
        ("candidates", "候选"),
        ("clientTraces", "拉取"),
        ("saved", "保存"),
        ("skipped", "已存"),
        ("failed", "失败"),
    ] {
        if let Some(arr) = v[key].as_array() {
            for item in arr {
                let _ = writeln!(body, "  [{label}] {item}");
            }
        }
    }
    body
}

pub(super) fn log_client_event(entry: &Value) {
    let mut record = entry.clone();
    if !record.is_object() {
        return;
    }
    record["ts"] = json!(now_iso());
    record["bridgeVersion"] = json!(env!("CARGO_PKG_VERSION"));
    scrub(&mut record, "");
    append_log_record(&record, &formatted(&record));
}

pub(super) fn log_ingest_run(req: &IngestRequest, result: &Value) {
    let mut record = json!({
        "event":"ingest", "doi":clean_doi_param(&req.paper.doi), "pmid":req.paper.pmid,
        "pageUrl":req.paper.url, "clientTraces":req.client_traces,
    });
    if req.client_traces.is_empty() {
        record["clientTraces"] = Value::Array(
            req.files
                .iter()
                .filter(|f| !f.trace.is_null())
                .map(|f| f.trace.clone())
                .collect(),
        );
    }
    for field in [
        "paperId",
        "paperTitle",
        "paperAdded",
        "libraryId",
        "libraryName",
        "saved",
        "skipped",
        "failed",
        "wispVersion",
    ] {
        record[field] = result[field].clone();
    }
    for field in [
        "runId",
        "scriptVersion",
        "candidateCount",
        "selectedCount",
        "matchedBy",
        "elapsedMs",
        "stage",
        "batch",
        "hasMain",
        "missingCount",
        "sourcePageUrl",
    ] {
        if !req.diagnostics[field].is_null() {
            record[field] = req.diagnostics[field].clone();
        }
    }
    log_client_event(&record);
}

fn render(raw: &str) -> String {
    let events: Vec<Value> = raw
        .lines()
        .rev()
        .filter_map(|line| {
            let mut entry: Value = serde_json::from_str(line).ok()?;
            if !entry.is_object() {
                return None;
            }
            scrub(&mut entry, "");
            Some(entry)
        })
        .collect();
    let data = serde_json::to_string(&events)
        .unwrap_or_else(|_| "[]".to_owned())
        .replace('<', "\\u003c");
    include_str!("logs.html")
        .replace("__VERSION__", env!("CARGO_PKG_VERSION"))
        .replacen("__EVENTS__", &data, 1)
}

pub(super) fn render_logs_html() -> String {
    let path = logs_dir().join("bridge.jsonl");
    render(&std::fs::read_to_string(path).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scrubs_current_and_old_records_in_both_formats() {
        let url = "https://user:SECRET@example.org/a.pdf?token=SECRET&Signature=SECRET#SECRET";
        let raw = json!({"event":"page_snapshot","pageUrl":url,"token":"SECRET","paperTitle":"</script><b>title</b>",
            "clientTraces":[{"requestedUrl":url,"finalUrl":url,"headPreview":"SECRET"}],
            "candidates":[{"url":url}],"failed":[{"url":url,"reason":format!("error {url}")}]});
        let old_html = render(&raw.to_string());
        assert!(!old_html.contains("</script><b>title"));
        let mut record = raw;
        scrub(&mut record, "");
        assert_eq!(record["pageUrl"], "https://example.org/a.pdf");
        for output in [old_html, record.to_string(), formatted(&record)] {
            assert!(!output.contains("SECRET"));
            assert!(output.contains("example.org/a.pdf"));
        }
        assert!(safe_url("javascript:demo").is_empty());
        assert_eq!(source_url(url), "https://example.org/a.pdf");
        assert_eq!(
            source_url("https://example.org/article?pii=ABC"),
            "https://example.org/article?pii=ABC"
        );
    }
}
