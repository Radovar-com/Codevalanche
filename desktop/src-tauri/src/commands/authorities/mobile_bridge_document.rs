use codevalanche_fs_journal::atomic::{create_new_handle, move_entry};
use serde_json::{Map, Value};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
static QUARANTINE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(crate) fn write_document_atomic(
    path: &Path,
    document: &Map<String, Value>,
) -> std::io::Result<()> {
    write_document_with_sync(path, document, std::fs::File::sync_all)
}

pub(crate) fn write_document_with_sync(
    path: &Path,
    document: &Map<String, Value>,
    sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("preferences have no parent"))?;
    std::fs::create_dir_all(parent)?;
    let serialized = serde_json::to_string_pretty(document).map_err(std::io::Error::other)?;
    let sequence = QUARANTINE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temporary = parent.join(format!(
        ".settings.json.{}.{stamp}.{sequence}.tmp",
        std::process::id()
    ));
    // A failed create does not own an existing temp and must never remove it.
    let mut file = create_new_handle(&temporary)?;
    let written = (|| {
        file.write_all(format!("{serialized}\n").as_bytes())?;
        sync(&file)
    })();
    drop(file);
    let result = written.and_then(|_| move_entry(&temporary, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    if result.is_ok() {
        // Directory flushing is best effort where the platform cannot open it.
        if let Ok(directory) = std::fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
    result
}

pub(crate) fn read_document_for_update(path: &Path) -> std::io::Result<Map<String, Value>> {
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error),
    };
    let json = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&raw);
    match serde_json::from_slice::<Value>(json) {
        Ok(Value::Object(map)) => {
            if json.len() != raw.len() {
                quarantine_document(path)?;
            }
            Ok(map)
        }
        _ => {
            quarantine_document(path)?;
            Ok(Map::new())
        }
    }
}

fn quarantine_document(path: &Path) -> std::io::Result<()> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = QUARANTINE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let mut saved = path.as_os_str().to_os_string();
    saved.push(format!(
        ".corrupt-{stamp}-{}-{sequence}",
        std::process::id()
    ));
    move_entry(path, &std::path::PathBuf::from(saved))
}
