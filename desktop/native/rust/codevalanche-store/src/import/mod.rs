//! One-shot import of an old app-data profile (the JSON / JSONL files the app
//! wrote before the one database) into a [`Store`].
//!
//! * **Read-only.** Files are opened for reading only; nothing in the old
//!   folder is created, changed, renamed or deleted. Symlinks and junctions are
//!   not followed. The old folder stays as the fallback until the person
//!   confirms.
//! * **Idempotent.** Each file is recorded as (relative path, SHA-256). A file
//!   already imported with the same content is skipped. Event lines carry an
//!   origin key (path + line content + occurrence), so a log that grew since the
//!   last run adds only its new lines and a re-run never duplicates.
//! * **Tolerant.** A line that is not JSON (half-written tail, garbage) is
//!   skipped and reported with its line number; the rest of the file imports.
//! * **Secrets are never imported.** The catalog lists them and a name check
//!   catches unlisted ones; they are reported as skipped, their content never
//!   read.
//! * **Reported.** [`ImportReport`] says per file what was moved, what was
//!   skipped and why, with stable translatable keys (`import.*`), no UI text.
//!
//! Not wired into the app: no route and no startup hook call this yet.

mod catalog;
mod pattern;

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use rusqlite::OptionalExtension;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{Result, StoreError};
use crate::store::{Expect, Store};

pub use catalog::{catalog, classify, FormatClass, FormatRule};

#[derive(Debug, Clone)]
pub struct ImportOptions {
    /// JSON documents larger than this are left on disk (reported).
    pub max_document_bytes: u64,
    /// Event lines per write transaction. Origins make a run that stops
    /// between chunks safe to repeat.
    pub lines_per_transaction: usize,
}

impl Default for ImportOptions {
    fn default() -> Self {
        ImportOptions {
            max_document_bytes: 64 * 1024 * 1024,
            lines_per_transaction: 2_000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// New content moved into the database.
    Imported,
    /// The file was imported before with other content; the new content was
    /// merged (document replaced, new event lines added).
    Updated,
    /// Same path and same content as an earlier run: nothing to do.
    AlreadyImported,
    Skipped,
}

#[derive(Debug, Clone, Serialize)]
pub struct LineSkip {
    /// 1-based line number in the source file.
    pub line: u64,
    pub reason: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileReport {
    /// Path relative to the profile root, `/`-separated.
    pub path: String,
    /// Catalog format id, when one matched.
    pub format: Option<&'static str>,
    pub outcome: Outcome,
    /// Translatable key explaining the outcome (`import.file.*` / `import.skip.*`).
    pub reason: &'static str,
    pub bytes: u64,
    /// Documents or event lines newly written.
    pub items_written: u64,
    /// Event lines already present from an earlier run.
    pub items_already_present: u64,
    pub skipped_lines: Vec<LineSkip>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ImportTotals {
    pub files_seen: u64,
    pub files_imported: u64,
    pub files_updated: u64,
    pub files_already_imported: u64,
    pub files_skipped: u64,
    pub secrets_skipped: u64,
    pub documents_written: u64,
    pub events_written: u64,
    pub lines_skipped: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportReport {
    /// Report schema, for the UI that renders it.
    pub report_version: u32,
    pub totals: ImportTotals,
    pub files: Vec<FileReport>,
}

impl ImportReport {
    pub fn file(&self, rel_path: &str) -> Option<&FileReport> {
        self.files.iter().find(|f| f.path == rel_path)
    }
}

pub mod keys {
    //! Every reason key the importer can emit. The UI translates these.
    pub const FILE_IMPORTED: &str = "import.file.imported";
    pub const FILE_UPDATED: &str = "import.file.updated";
    pub const FILE_ALREADY_IMPORTED: &str = "import.file.already_imported";
    pub const SKIP_SECRET: &str = "import.skip.secret";
    pub const SKIP_EPHEMERAL: &str = "import.skip.ephemeral";
    pub const SKIP_BINARY: &str = "import.skip.binary";
    pub const SKIP_UNKNOWN: &str = "import.skip.unknown_format";
    pub const SKIP_LINK: &str = "import.skip.link_not_followed";
    pub const SKIP_UNREADABLE: &str = "import.skip.unreadable";
    pub const SKIP_EMPTY: &str = "import.skip.empty";
    pub const SKIP_TOO_LARGE: &str = "import.skip.too_large";
    pub const SKIP_INVALID_DOCUMENT: &str = "import.skip.invalid_json_document";
    pub const SKIP_CHANGED: &str = "import.skip.changed_during_import";
    pub const SKIP_NO_VALID_LINES: &str = "import.skip.no_valid_lines";
    pub const LINE_INVALID_JSON: &str = "import.line.invalid_json";
    pub const LINE_TRUNCATED_TAIL: &str = "import.line.truncated_tail";
    pub const LINE_NOT_UTF8: &str = "import.line.not_utf8";
}

/// Imports every non-secret file under `root` into `store`.
pub fn import_profile(store: &Store, root: &Path, options: &ImportOptions) -> Result<ImportReport> {
    let root_meta = fs::metadata(root).map_err(|e| StoreError::io("read profile", root, e))?;
    if !root_meta.is_dir() {
        return Err(StoreError::InvalidInput(
            "profile root is not a folder".into(),
        ));
    }
    let mut files = Vec::new();
    walk(root, root, 0, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut report = ImportReport {
        report_version: 1,
        totals: ImportTotals::default(),
        files: Vec::new(),
    };
    for (rel, entry) in files {
        let fr = match entry {
            Entry::Link => skipped(rel, None, keys::SKIP_LINK, 0),
            Entry::Unreadable => skipped(rel, None, keys::SKIP_UNREADABLE, 0),
            Entry::File(abs, len) => import_file(store, &abs, rel, len, options)?,
        };
        tally(&mut report.totals, &fr);
        report.files.push(fr);
    }
    Ok(report)
}

enum Entry {
    File(PathBuf, u64),
    Link,
    Unreadable,
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<(String, Entry)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        out.push((rel_of(root, dir), Entry::Unreadable));
        return;
    };
    for entry in rd.filter_map(|e| e.ok()) {
        let path = entry.path();
        let rel = rel_of(root, &path);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            out.push((rel, Entry::Unreadable));
            continue;
        };
        if is_link(&meta) {
            out.push((rel, Entry::Link));
        } else if meta.is_dir() {
            if depth < 32 {
                walk(root, &path, depth + 1, out);
            }
        } else if meta.is_file() {
            out.push((rel, Entry::File(path, meta.len())));
        }
    }
}

fn is_link(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn rel_of(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn skipped(
    path: String,
    format: Option<&'static str>,
    reason: &'static str,
    bytes: u64,
) -> FileReport {
    FileReport {
        path,
        format,
        outcome: Outcome::Skipped,
        reason,
        bytes,
        items_written: 0,
        items_already_present: 0,
        skipped_lines: Vec::new(),
    }
}

fn tally(t: &mut ImportTotals, f: &FileReport) {
    t.files_seen += 1;
    match f.outcome {
        Outcome::Imported => t.files_imported += 1,
        Outcome::Updated => t.files_updated += 1,
        Outcome::AlreadyImported => t.files_already_imported += 1,
        Outcome::Skipped => t.files_skipped += 1,
    }
    if f.reason == keys::SKIP_SECRET {
        t.secrets_skipped += 1;
    }
    match f.format.map(catalog::class_of) {
        Some(Some(FormatClass::Document)) => t.documents_written += f.items_written,
        Some(Some(FormatClass::EventLog | FormatClass::EventLogGzip)) => {
            t.events_written += f.items_written
        }
        _ => {}
    }
    t.lines_skipped += f.skipped_lines.len() as u64;
}

fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn import_file(
    store: &Store,
    abs: &Path,
    rel: String,
    len: u64,
    options: &ImportOptions,
) -> Result<FileReport> {
    let (format, class) = match catalog::classify(&rel) {
        Some(rule) => (Some(rule.id), rule.class),
        None => return Ok(skipped(rel, None, keys::SKIP_UNKNOWN, len)),
    };
    let reason = match class {
        FormatClass::Secret => Some(keys::SKIP_SECRET),
        FormatClass::Ephemeral => Some(keys::SKIP_EPHEMERAL),
        FormatClass::Binary => Some(keys::SKIP_BINARY),
        FormatClass::Document | FormatClass::EventLog | FormatClass::EventLogGzip => None,
    };
    if let Some(reason) = reason {
        return Ok(skipped(rel, format, reason, len));
    }
    let format_id = format.expect("importable classes come from a rule");
    if len == 0 {
        return Ok(skipped(rel, format, keys::SKIP_EMPTY, len));
    }
    if class == FormatClass::Document && len > options.max_document_bytes {
        return Ok(skipped(rel, format, keys::SKIP_TOO_LARGE, len));
    }
    let Ok(hash) = hash_file(abs) else {
        return Ok(skipped(rel, format, keys::SKIP_UNREADABLE, len));
    };
    let (seen_same, seen_before) = {
        let (r, h) = (rel.clone(), hash.clone());
        store.read(move |v| {
            let c = v.connection();
            let same: bool = c
                .query_row(
                    "SELECT 1 FROM import_files WHERE source_path = ?1 AND content_hash = ?2",
                    [&r, &h],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            let any: bool = c
                .query_row(
                    "SELECT 1 FROM import_files WHERE source_path = ?1 LIMIT 1",
                    [&r],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            Ok((same, any))
        })?
    };
    if seen_same {
        let mut fr = skipped(rel, format, keys::FILE_ALREADY_IMPORTED, len);
        fr.outcome = Outcome::AlreadyImported;
        return Ok(fr);
    }
    let mut fr = match class {
        FormatClass::Document => import_document(store, abs, &rel, format_id, &hash, len)?,
        FormatClass::EventLogGzip => {
            import_event_log(store, abs, &rel, format_id, &hash, len, options, true)?
        }
        _ => import_event_log(store, abs, &rel, format_id, &hash, len, options, false)?,
    };
    if fr.outcome == Outcome::Imported && seen_before {
        fr.outcome = Outcome::Updated;
        fr.reason = keys::FILE_UPDATED;
    }
    Ok(fr)
}

fn record_file(
    w: &crate::store::WriteTxn<'_>,
    rel: &str,
    hash: &str,
    format: &str,
    class: &str,
    items: u64,
    skipped: u64,
) -> Result<()> {
    w.connection().execute(
        "INSERT OR IGNORE INTO import_files
           (source_path, content_hash, format, class, items, skipped_lines, imported_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            rel,
            hash,
            format,
            class,
            items as i64,
            skipped as i64,
            w.now_ms()
        ],
    )?;
    Ok(())
}

fn strip_bom(s: &str) -> &str {
    s.strip_prefix('\u{feff}').unwrap_or(s)
}

fn import_document(
    store: &Store,
    abs: &Path,
    rel: &str,
    format: &'static str,
    hash: &str,
    len: u64,
) -> Result<FileReport> {
    let Ok(bytes) = fs::read(abs) else {
        return Ok(skipped(
            rel.into(),
            Some(format),
            keys::SKIP_UNREADABLE,
            len,
        ));
    };
    if hex(&Sha256::digest(&bytes)) != hash {
        return Ok(skipped(rel.into(), Some(format), keys::SKIP_CHANGED, len));
    }
    let text = match std::str::from_utf8(&bytes) {
        Ok(t) => strip_bom(t).trim().to_owned(),
        Err(_) => {
            return Ok(skipped(
                rel.into(),
                Some(format),
                keys::SKIP_INVALID_DOCUMENT,
                len,
            ))
        }
    };
    if serde_json::from_str::<serde_json::Value>(&text).is_err() {
        return Ok(skipped(
            rel.into(),
            Some(format),
            keys::SKIP_INVALID_DOCUMENT,
            len,
        ));
    }
    let (r, h) = (rel.to_owned(), hash.to_owned());
    let written = store.write(move |w| {
        let domain = format!("legacy.{format}");
        let current = w.get_document(&domain, &r)?;
        let same = current.as_ref().is_some_and(|d| {
            d.body == serde_json::from_str::<serde_json::Value>(&text).unwrap_or_default()
        });
        if !same {
            w.put_document_json(&domain, &r, &format!("{format}.legacy"), &text, Expect::Any)?;
        }
        record_file(w, &r, &h, format, "document", 1, 0)?;
        Ok(!same)
    })?;
    Ok(FileReport {
        path: rel.into(),
        format: Some(format),
        outcome: Outcome::Imported,
        reason: keys::FILE_IMPORTED,
        bytes: len,
        items_written: u64::from(written),
        items_already_present: u64::from(!written),
        skipped_lines: Vec::new(),
    })
}

struct Line {
    origin: String,
    kind: String,
    body: String,
}

#[allow(clippy::too_many_arguments)]
fn import_event_log(
    store: &Store,
    abs: &Path,
    rel: &str,
    format: &'static str,
    hash: &str,
    len: u64,
    options: &ImportOptions,
    gzip: bool,
) -> Result<FileReport> {
    let Ok(file) = File::open(abs) else {
        return Ok(skipped(
            rel.into(),
            Some(format),
            keys::SKIP_UNREADABLE,
            len,
        ));
    };
    let stream = format!("legacy/{rel}");
    let mut reader: Box<dyn BufRead> = if gzip {
        Box::new(BufReader::new(flate2::read::MultiGzDecoder::new(file)))
    } else {
        Box::new(BufReader::new(file))
    };
    let mut occurrences: std::collections::HashMap<[u8; 32], u32> =
        std::collections::HashMap::new();
    let mut skipped_lines = Vec::new();
    let mut batch: Vec<Line> = Vec::new();
    let (mut written, mut present, mut valid) = (0u64, 0u64, 0u64);
    let mut line_no = 0u64;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let n = match reader.read_until(b'\n', &mut raw) {
            Ok(n) => n,
            Err(_) => {
                return Ok(skipped(
                    rel.into(),
                    Some(format),
                    keys::SKIP_UNREADABLE,
                    len,
                ))
            }
        };
        if n == 0 {
            break;
        }
        line_no += 1;
        let terminated = raw.last() == Some(&b'\n');
        let Ok(text) = std::str::from_utf8(&raw) else {
            skipped_lines.push(LineSkip {
                line: line_no,
                reason: keys::LINE_NOT_UTF8,
            });
            continue;
        };
        let text = if line_no == 1 { strip_bom(text) } else { text };
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let value: serde_json::Value = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(_) => {
                let reason = if terminated {
                    keys::LINE_INVALID_JSON
                } else {
                    keys::LINE_TRUNCATED_TAIL
                };
                skipped_lines.push(LineSkip {
                    line: line_no,
                    reason,
                });
                continue;
            }
        };
        valid += 1;
        let digest: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        let occurrence = occurrences.entry(digest).or_insert(0);
        *occurrence += 1;
        let mut origin = Sha256::new();
        origin.update(rel.as_bytes());
        origin.update([0]);
        origin.update(digest);
        origin.update(occurrence.to_le_bytes());
        batch.push(Line {
            origin: hex(&origin.finalize()),
            kind: kind_of(&value, format),
            body: text.to_owned(),
        });
        if batch.len() >= options.lines_per_transaction {
            let (w, p) = write_lines(store, &stream, std::mem::take(&mut batch))?;
            written += w;
            present += p;
        }
    }
    drop(reader);
    if hash_file(abs).ok().as_deref() != Some(hash) {
        // Rolled forward lines stay (origins make them safe); the file is not
        // recorded as imported, so the next run looks at it again.
        let mut fr = skipped(rel.into(), Some(format), keys::SKIP_CHANGED, len);
        fr.items_written = written;
        return Ok(fr);
    }
    if valid == 0 {
        let mut fr = skipped(rel.into(), Some(format), keys::SKIP_NO_VALID_LINES, len);
        fr.skipped_lines = skipped_lines;
        return Ok(fr);
    }
    let (r, h, skipped_count) = (rel.to_owned(), hash.to_owned(), skipped_lines.len() as u64);
    let s = stream.clone();
    let (w, p) = store.write(move |tx| {
        let counts = insert_lines(tx, &s, batch)?;
        record_file(tx, &r, &h, format, "event-log", valid, skipped_count)?;
        Ok(counts)
    })?;
    written += w;
    present += p;
    Ok(FileReport {
        path: rel.into(),
        format: Some(format),
        outcome: Outcome::Imported,
        reason: keys::FILE_IMPORTED,
        bytes: len,
        items_written: written,
        items_already_present: present,
        skipped_lines,
    })
}

fn write_lines(store: &Store, stream: &str, lines: Vec<Line>) -> Result<(u64, u64)> {
    let s = stream.to_owned();
    store.write(move |w| insert_lines(w, &s, lines))
}

fn insert_lines(
    w: &crate::store::WriteTxn<'_>,
    stream: &str,
    lines: Vec<Line>,
) -> Result<(u64, u64)> {
    let (mut written, mut present) = (0, 0);
    for line in lines {
        let exists = w
            .connection()
            .query_row(
                "SELECT 1 FROM import_event_origins WHERE origin = ?1",
                [&line.origin],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if exists {
            present += 1;
            continue;
        }
        let event = w.append_event_json(stream, &line.kind, &line.body)?;
        w.connection().execute(
            "INSERT INTO import_event_origins (origin, seq) VALUES (?1, ?2)",
            rusqlite::params![line.origin, event.seq as i64],
        )?;
        written += 1;
    }
    Ok((written, present))
}

/// The event kind: the line's own `type` / `kind` / `event` string when it has
/// one (bounded), else `<format>.line`.
fn kind_of(value: &serde_json::Value, format: &str) -> String {
    for field in ["type", "kind", "event"] {
        if let Some(s) = value.get(field).and_then(|v| v.as_str()) {
            let s = s.trim();
            if !s.is_empty() && s.len() <= 96 {
                return s.to_owned();
            }
        }
    }
    format!("{format}.line")
}
