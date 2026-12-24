//! Receiver lifecycle only. Never persist request bodies, arguments, or panic payloads.
use super::{logs_dir, now_iso, rotate_if_large};
use serde_json::{Value, json};
use std::io::{self, Write};
use std::path::Path;
use std::sync::Mutex;

static WRITER: Mutex<()> = Mutex::new(());

pub fn start(port: u16) {
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info.location().map(|loc| {
            let file = Path::new(loc.file()).file_name().unwrap_or_default();
            format!("{}:{}", file.to_string_lossy(), loc.line())
        });
        event("panic", port, json!({ "location": location }));
        hook(info);
    }));
    event(
        "starting",
        port,
        json!({
            "executable": std::env::current_exe().ok().map(|p| p.to_string_lossy().into_owned()),
            "managed": std::env::var("WISP_BRIDGE_MANAGED").as_deref() == Ok("1"),
        }),
    );
}

pub fn io_error(name: &str, port: u16, err: &io::Error) {
    event(
        name,
        port,
        json!({ "kind": format!("{:?}", err.kind()), "osError": err.raw_os_error() }),
    );
}

pub fn event(name: &str, port: u16, mut record: Value) {
    record["ts"] = json!(now_iso());
    record["event"] = json!(name);
    record["port"] = json!(port);
    record["pid"] = json!(std::process::id());
    record["version"] = json!(env!("CARGO_PKG_VERSION"));
    // A read-only installation or a second panic must not prevent startup.
    if let Ok(_guard) = WRITER.try_lock() {
        let _ = append(&logs_dir(), &record);
    }
}

fn append(dir: &Path, record: &Value) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("runtime.jsonl");
    rotate_if_large(&path, 1 << 20);
    let mut line = serde_json::to_vec(record)?;
    line.push(b'\n');
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(&line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_events_rotate_independently_of_ingest_history() {
        let tmp = crate::TempStagingDir::create().unwrap();
        let dir = tmp.dir.join("logs");
        let path = dir.join("runtime.jsonl");
        let first = json!({"event":"starting","executable":"测试目录\\bridge.exe"});
        append(&dir, &first).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
            first
        );
        std::fs::write(&path, vec![b' '; (1 << 20) + 1]).unwrap();
        let next = json!({"event":"bind_failed","kind":"AddrInUse"});
        append(&dir, &next).unwrap();
        assert!(dir.join("runtime.jsonl.old").exists());
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap(),
            next
        );
        assert!(!dir.join("bridge.jsonl").exists());
    }
}
