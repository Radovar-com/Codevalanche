//! The shell-owned save flow and identity ledger for USER-BROWSER downloads.
//!
//! Product downloads (models, runtime packs, updates) are not in scope and stay
//! on the existing Rust downloader with its hash and signature policy. This
//! module covers only the other kind: a file an arbitrary web page hands to the
//! embedded browser.
//!
//! # The gap this closes
//!
//! Tauri's own documentation for the hook Codevalanche would otherwise trust
//! (`tauri-2.11.5/src/webview/mod.rs:86-100`, `DownloadEvent::Finished`) says:
//!
//! > **macOS**: The second parameter indicating the path the file was saved to
//! > is always empty, due to API limitations.
//!
//! That is `wry`'s doing: `download_did_finish` calls the completion handler
//! with `None` for the path (`wry-0.55.1/src/wkwebview/download.rs`). So on
//! macOS the engine can tell Codevalanche THAT a download finished and never
//! WHERE it landed — and `WKDownloadDelegate` requires the app to choose that
//! destination in the first place.
//!
//! The consequence for the design: the destination is authoritative at DECISION
//! time, not at completion time. This ledger records the absolute path the
//! shell handed to the engine, and completion is matched by download identity —
//! never by a path the engine reports, because on macOS there is none.
//!
//! `DownloadEvent::Finished` also carries no download id, only the original
//! URL. Two concurrent downloads of the SAME url are therefore ambiguous at the
//! engine boundary; the ledger resolves them first-in-first-out and says so, so
//! nobody later mistakes the match for an identity the engine supplied.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Used when a page suggests a filename that sanitizes away to nothing.
pub const DOWNLOAD_FALLBACK_FILENAME: &str = "download";

/// Longest filename this shell will write, in bytes. Well under every
/// filesystem's 255-byte component limit, with room for the ` (999)` suffix.
pub const DOWNLOAD_FILENAME_MAX_BYTES: usize = 180;

/// How many collision suffixes to try before refusing.
pub const DOWNLOAD_COLLISION_LIMIT: u32 = 999;

/// The ledger file, relative to the Codevalanche Desktop profile directory.
pub const DOWNLOAD_LEDGER_RELATIVE_PATH: &str = "browser/user-browser-downloads.jsonl";

/// Windows reserved device names. A file called `CON.txt` is not a file on
/// Windows, and the user browser is cross-platform, so the same sanitizer runs
/// on both engines and produces the same name.
const WINDOWS_RESERVED_STEMS: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// The URL schemes a user-browser download may come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadSourceScheme {
    Http,
    Https,
    /// `blob:` — a page-generated object URL. Legitimate and common.
    Blob,
    /// `data:` — inline bytes.
    Data,
}

impl DownloadSourceScheme {
    pub const fn as_str(self) -> &'static str {
        match self {
            DownloadSourceScheme::Http => "http",
            DownloadSourceScheme::Https => "https",
            DownloadSourceScheme::Blob => "blob",
            DownloadSourceScheme::Data => "data",
        }
    }
}

/// Closed classification of a download's source URL. `file:` is absent on
/// purpose: a page must never be able to make the shell "download" a local file
/// to a second location.
pub fn classify_download_source(url: &str) -> Option<DownloadSourceScheme> {
    let scheme = url.split_once(':')?.0.to_ascii_lowercase();
    match scheme.as_str() {
        "http" => Some(DownloadSourceScheme::Http),
        "https" => Some(DownloadSourceScheme::Https),
        "blob" => Some(DownloadSourceScheme::Blob),
        "data" => Some(DownloadSourceScheme::Data),
        _ => None,
    }
}

fn strip_directory_components(value: &str) -> &str {
    let after_slash = value.rsplit('/').next().unwrap_or(value);
    after_slash.rsplit('\\').next().unwrap_or(after_slash)
}

fn split_stem_and_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        // A leading dot is not an extension separator (".bashrc" has no
        // extension), so the whole name stays the stem.
        Some(0) | None => (name, ""),
        Some(index) => (&name[..index], &name[index..]),
    }
}

fn truncate_on_char_boundary(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// Turn a page-supplied filename into one this shell will write.
///
/// Total: it always returns a name that `is_safe_download_filename` accepts.
/// The suggested name is NOT percent-decoded — WebKit and WebView2 already hand
/// over a decoded name, and decoding it a second time would let `%2f` become a
/// path separator after the separators were stripped.
pub fn sanitize_download_filename(suggested: &str) -> String {
    let base = strip_directory_components(suggested);
    let mut cleaned = String::with_capacity(base.len());
    for character in base.chars() {
        let replace = character.is_control()
            // NTFS alternate data streams, plus every character Windows refuses.
            || matches!(character, ':' | '*' | '?' | '"' | '<' | '>' | '|' | '/' | '\\');
        cleaned.push(if replace { '_' } else { character });
    }
    // Windows silently drops trailing dots and spaces, which would turn
    // "report.txt " into a different file than the one the ledger recorded.
    let cleaned = cleaned.trim_end_matches(['.', ' ']).trim_start_matches(' ');
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return DOWNLOAD_FALLBACK_FILENAME.to_string();
    }

    let (stem, extension) = split_stem_and_extension(cleaned);
    let extension = truncate_on_char_boundary(extension, 32).to_string();
    let mut stem = truncate_on_char_boundary(
        stem,
        DOWNLOAD_FILENAME_MAX_BYTES.saturating_sub(extension.len()),
    )
    .to_string();
    if stem.is_empty() {
        stem = DOWNLOAD_FALLBACK_FILENAME.to_string();
    }
    if WINDOWS_RESERVED_STEMS.contains(&stem.to_ascii_lowercase().as_str()) {
        stem.insert(0, '_');
    }
    let candidate = format!("{stem}{extension}");
    let candidate = candidate.trim_end_matches(['.', ' ']).to_string();
    if candidate.is_empty() {
        return DOWNLOAD_FALLBACK_FILENAME.to_string();
    }
    candidate
}

/// The post-condition of `sanitize_download_filename`, asserted by its tests
/// and available to any caller that wants to check a name it did not produce.
pub fn is_safe_download_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= DOWNLOAD_FILENAME_MAX_BYTES + 32
        && name != "."
        && name != ".."
        && !name.ends_with('.')
        && !name.ends_with(' ')
        && !name.starts_with(' ')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && !name.chars().any(char::is_control)
        && !WINDOWS_RESERVED_STEMS
            .contains(&split_stem_and_extension(name).0.to_ascii_lowercase().as_str())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadRefusal {
    /// The destination directory the user chose is not absolute. The shell
    /// never resolves a relative path against its own working directory.
    DirectoryNotAbsolute,
    /// The source URL scheme is outside the closed set.
    UnsupportedSourceScheme,
    /// Too many files with this name already exist.
    CollisionLimitExceeded,
    /// The webview label did not name a user-browser child.
    NotAUserBrowserSurface,
}

impl DownloadRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            DownloadRefusal::DirectoryNotAbsolute => "download_refused_directory_not_absolute",
            DownloadRefusal::UnsupportedSourceScheme => "download_refused_source_scheme",
            DownloadRefusal::CollisionLimitExceeded => "download_refused_collision_limit",
            DownloadRefusal::NotAUserBrowserSurface => "download_refused_not_user_browser",
        }
    }
}

/// Pick the absolute path this download will be written to.
///
/// Collision handling matches what a browser does: `report.txt`,
/// `report (1).txt`, `report (2).txt`. Note that `wry` splits the suggested
/// name at the FIRST dot (`wry-0.55.1/src/wkwebview/download.rs`), which turns
/// `archive.tar.gz` into `archive (1).tar.gz`; this splits at the LAST dot, so
/// the extension the OS actually uses is the one preserved.
///
/// `exists` is injected so the whole table is unit-testable without touching
/// the filesystem.
pub fn resolve_download_destination(
    directory: &Path,
    sanitized_filename: &str,
    exists: &dyn Fn(&Path) -> bool,
) -> Result<PathBuf, DownloadRefusal> {
    if !directory.is_absolute() {
        return Err(DownloadRefusal::DirectoryNotAbsolute);
    }
    let candidate = directory.join(sanitized_filename);
    if !exists(&candidate) {
        return Ok(candidate);
    }
    let (stem, extension) = split_stem_and_extension(sanitized_filename);
    for counter in 1..=DOWNLOAD_COLLISION_LIMIT {
        let candidate = directory.join(format!("{stem} ({counter}){extension}"));
        if !exists(&candidate) {
            return Ok(candidate);
        }
    }
    Err(DownloadRefusal::CollisionLimitExceeded)
}

/// What the shell measured about the bytes that actually landed on disk.
///
/// The engine supplies neither a hash nor, on macOS, a path. The shell reads
/// the file it chose and hashes it itself, so the ledger's identity is its own
/// evidence rather than a claim forwarded from the webview.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadIdentity {
    pub bytes: u64,
    pub sha256: String,
}

impl DownloadIdentity {
    pub fn measure(path: &Path) -> std::io::Result<DownloadIdentity> {
        let mut file = File::open(path)?;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut bytes = 0u64;
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            bytes += read as u64;
            hasher.update(&buffer[..read]);
        }
        Ok(DownloadIdentity {
            bytes,
            sha256: hasher
                .finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    /// The shell chose a destination and let the engine start.
    Decided,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadLedgerEntry {
    pub id: String,
    /// Which workspace's browser started it. Never the workspace id itself.
    pub workspace_digest: String,
    pub source_url: String,
    /// The origin of the page that started the download.
    pub initiating_origin: String,
    pub suggested_filename: String,
    /// The absolute path the shell handed to the engine. AUTHORITATIVE: on
    /// macOS the engine never reports where the file landed.
    pub destination: PathBuf,
    pub state: DownloadState,
    pub decided_at_unix_ms: u64,
    pub settled_at_unix_ms: Option<u64>,
    pub identity: Option<DownloadIdentity>,
    pub failure_reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
enum LedgerEvent {
    Decided {
        v: u32,
        id: String,
        #[serde(rename = "workspaceDigest")]
        workspace_digest: String,
        #[serde(rename = "sourceUrl")]
        source_url: String,
        #[serde(rename = "initiatingOrigin")]
        initiating_origin: String,
        #[serde(rename = "suggestedFilename")]
        suggested_filename: String,
        destination: String,
        #[serde(rename = "atUnixMs")]
        at_unix_ms: u64,
    },
    Completed {
        v: u32,
        id: String,
        #[serde(rename = "atUnixMs")]
        at_unix_ms: u64,
        bytes: u64,
        sha256: String,
    },
    Failed {
        v: u32,
        id: String,
        #[serde(rename = "atUnixMs")]
        at_unix_ms: u64,
        reason: String,
    },
    Cancelled {
        v: u32,
        id: String,
        #[serde(rename = "atUnixMs")]
        at_unix_ms: u64,
    },
}

const LEDGER_EVENT_VERSION: u32 = 1;

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// One user-browser download, as the shell decided it.
#[derive(Clone, Debug)]
pub struct DownloadDecision {
    pub id: String,
    pub destination: PathBuf,
}

/// The append-only download ledger.
///
/// Append-only because it is audit evidence: a completed download's record is
/// never rewritten, only followed by a settling event. The in-memory projection
/// is rebuilt by replaying the file.
pub struct DownloadLedger {
    path: PathBuf,
    entries: Vec<DownloadLedgerEntry>,
}

impl DownloadLedger {
    /// Open (and replay) the ledger. A missing file is an empty ledger. A line
    /// that does not parse is SKIPPED and counted rather than aborting the
    /// replay: a truncated last line must not hide every earlier record.
    pub fn open(path: &Path) -> std::io::Result<(DownloadLedger, usize)> {
        let mut ledger = DownloadLedger {
            path: path.to_path_buf(),
            entries: Vec::new(),
        };
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((ledger, 0)),
            Err(error) => return Err(error),
        };
        let mut skipped = 0usize;
        for line in BufReader::new(file).lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<LedgerEvent>(&line) {
                Ok(event) => {
                    if !ledger.apply(event) {
                        skipped += 1;
                    }
                }
                Err(_) => skipped += 1,
            }
        }
        Ok((ledger, skipped))
    }

    fn apply(&mut self, event: LedgerEvent) -> bool {
        match event {
            LedgerEvent::Decided {
                v,
                id,
                workspace_digest,
                source_url,
                initiating_origin,
                suggested_filename,
                destination,
                at_unix_ms,
            } => {
                if v != LEDGER_EVENT_VERSION || self.find_index(&id).is_some() {
                    return false;
                }
                self.entries.push(DownloadLedgerEntry {
                    id,
                    workspace_digest,
                    source_url,
                    initiating_origin,
                    suggested_filename,
                    destination: PathBuf::from(destination),
                    state: DownloadState::Decided,
                    decided_at_unix_ms: at_unix_ms,
                    settled_at_unix_ms: None,
                    identity: None,
                    failure_reason: None,
                });
                true
            }
            LedgerEvent::Completed {
                v,
                id,
                at_unix_ms,
                bytes,
                sha256,
            } => self.settle(v, &id, at_unix_ms, |entry| {
                entry.state = DownloadState::Completed;
                entry.identity = Some(DownloadIdentity { bytes, sha256 });
            }),
            LedgerEvent::Failed {
                v,
                id,
                at_unix_ms,
                reason,
            } => self.settle(v, &id, at_unix_ms, |entry| {
                entry.state = DownloadState::Failed;
                entry.failure_reason = Some(reason);
            }),
            LedgerEvent::Cancelled { v, id, at_unix_ms } => {
                self.settle(v, &id, at_unix_ms, |entry| {
                    entry.state = DownloadState::Cancelled;
                })
            }
        }
    }

    fn settle(
        &mut self,
        version: u32,
        id: &str,
        at_unix_ms: u64,
        mutate: impl FnOnce(&mut DownloadLedgerEntry),
    ) -> bool {
        if version != LEDGER_EVENT_VERSION {
            return false;
        }
        let Some(index) = self.find_index(id) else {
            return false;
        };
        // A settled download stays settled. A second completion for the same id
        // is evidence of an engine bug, not a reason to rewrite history.
        if self.entries[index].state != DownloadState::Decided {
            return false;
        }
        self.entries[index].settled_at_unix_ms = Some(at_unix_ms);
        mutate(&mut self.entries[index]);
        true
    }

    fn find_index(&self, id: &str) -> Option<usize> {
        self.entries.iter().position(|entry| entry.id == id)
    }

    fn append(&self, event: &LedgerEvent) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = codevalanche_fs_journal::atomic::open_append(&self.path)?;
        let line = serde_json::to_string(event)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()
    }

    pub fn entries(&self) -> &[DownloadLedgerEntry] {
        &self.entries
    }

    pub fn get(&self, id: &str) -> Option<&DownloadLedgerEntry> {
        self.find_index(id).map(|index| &self.entries[index])
    }

    /// Record the shell's save decision and return the id the rest of the flow
    /// is keyed by. The caller has already chosen the directory (user save
    /// panel) and sanitized the filename.
    #[allow(clippy::too_many_arguments)]
    pub fn record_decision(
        &mut self,
        id: String,
        workspace_digest: &str,
        source_url: &str,
        initiating_origin: &str,
        suggested_filename: &str,
        destination: &Path,
        at_unix_ms: u64,
    ) -> std::io::Result<DownloadDecision> {
        let event = LedgerEvent::Decided {
            v: LEDGER_EVENT_VERSION,
            id: id.clone(),
            workspace_digest: workspace_digest.to_string(),
            source_url: source_url.to_string(),
            initiating_origin: initiating_origin.to_string(),
            suggested_filename: suggested_filename.to_string(),
            destination: destination.to_string_lossy().to_string(),
            at_unix_ms,
        };
        self.append(&event)?;
        self.apply(event);
        Ok(DownloadDecision {
            id,
            destination: destination.to_path_buf(),
        })
    }

    /// The oldest still-pending download for one source URL.
    ///
    /// This exists because `DownloadEvent::Finished` carries only the URL. It is
    /// the ONLY correlation the engine makes possible, and it is ambiguous for
    /// concurrent downloads of the same URL, so it is named for what it is
    /// rather than dressed up as an id lookup.
    pub fn oldest_pending_for_url(&self, source_url: &str) -> Option<&DownloadLedgerEntry> {
        self.entries
            .iter()
            .filter(|entry| entry.state == DownloadState::Decided && entry.source_url == source_url)
            .min_by_key(|entry| entry.decided_at_unix_ms)
    }

    /// Settle a download as completed, with the identity the SHELL measured.
    /// The destination comes from the ledger, never from the engine.
    pub fn record_completion(
        &mut self,
        id: &str,
        identity: DownloadIdentity,
        at_unix_ms: u64,
    ) -> std::io::Result<bool> {
        let event = LedgerEvent::Completed {
            v: LEDGER_EVENT_VERSION,
            id: id.to_string(),
            at_unix_ms,
            bytes: identity.bytes,
            sha256: identity.sha256,
        };
        self.append(&event)?;
        Ok(self.apply(event))
    }

    pub fn record_failure(
        &mut self,
        id: &str,
        reason: &str,
        at_unix_ms: u64,
    ) -> std::io::Result<bool> {
        let event = LedgerEvent::Failed {
            v: LEDGER_EVENT_VERSION,
            id: id.to_string(),
            at_unix_ms,
            reason: reason.to_string(),
        };
        self.append(&event)?;
        Ok(self.apply(event))
    }

    pub fn record_cancellation(&mut self, id: &str, at_unix_ms: u64) -> std::io::Result<bool> {
        let event = LedgerEvent::Cancelled {
            v: LEDGER_EVENT_VERSION,
            id: id.to_string(),
            at_unix_ms,
        };
        self.append(&event)?;
        Ok(self.apply(event))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizer_defeats_path_escape_and_ads() {
        assert_eq!(sanitize_download_filename("../../etc/passwd"), "passwd");
        assert_eq!(
            sanitize_download_filename("..\\..\\Windows\\System32\\evil.dll"),
            "evil.dll"
        );
        assert_eq!(sanitize_download_filename("note.txt:hidden"), "note.txt_hidden");
        assert_eq!(sanitize_download_filename("a\u{0}b.txt"), "a_b.txt");
        assert_eq!(sanitize_download_filename("re<po>rt|1?.txt"), "re_po_rt_1_.txt");
    }

    #[test]
    fn sanitizer_never_returns_an_empty_or_dotted_name() {
        for input in ["", "   ", ".", "..", "...", "/", "\\", "///", ". ", "/../"] {
            let sanitized = sanitize_download_filename(input);
            assert!(
                is_safe_download_filename(&sanitized),
                "{input:?} -> {sanitized:?}"
            );
        }
        assert_eq!(sanitize_download_filename(""), DOWNLOAD_FALLBACK_FILENAME);
        assert_eq!(sanitize_download_filename(".."), DOWNLOAD_FALLBACK_FILENAME);
    }

    #[test]
    fn sanitizer_escapes_windows_device_names() {
        assert_eq!(sanitize_download_filename("CON"), "_CON");
        assert_eq!(sanitize_download_filename("con.txt"), "_con.txt");
        assert_eq!(sanitize_download_filename("LPT9.log"), "_LPT9.log");
        assert_eq!(sanitize_download_filename("console.txt"), "console.txt");
    }

    #[test]
    fn sanitizer_trims_windows_trailing_dots_and_spaces() {
        assert_eq!(sanitize_download_filename("report.txt "), "report.txt");
        assert_eq!(sanitize_download_filename("report.txt."), "report.txt");
        assert_eq!(sanitize_download_filename("report.txt..."), "report.txt");
    }

    #[test]
    fn sanitizer_bounds_length_on_a_char_boundary() {
        let long = format!("{}.txt", "é".repeat(400));
        let sanitized = sanitize_download_filename(&long);
        assert!(sanitized.len() <= DOWNLOAD_FILENAME_MAX_BYTES);
        assert!(sanitized.ends_with(".txt"));
        assert!(is_safe_download_filename(&sanitized));
    }

    #[test]
    fn sanitizer_keeps_leading_dot_files_whole() {
        assert_eq!(sanitize_download_filename(".bashrc"), ".bashrc");
        assert_eq!(sanitize_download_filename(".env"), ".env");
    }

    #[test]
    fn sanitizer_does_not_percent_decode() {
        // %2f must stay literal; decoding it would reintroduce a separator
        // after separators were stripped.
        assert_eq!(sanitize_download_filename("a%2f..%2fb.txt"), "a%2f..%2fb.txt");
    }

    #[test]
    fn source_scheme_is_closed() {
        assert_eq!(
            classify_download_source("https://example.com/a.zip"),
            Some(DownloadSourceScheme::Https)
        );
        assert_eq!(
            classify_download_source("BLOB:https://example.com/uuid"),
            Some(DownloadSourceScheme::Blob)
        );
        assert_eq!(
            classify_download_source("data:text/plain;base64,QQ=="),
            Some(DownloadSourceScheme::Data)
        );
        for hostile in [
            "file:///C:/Windows/System32/config/SAM",
            "javascript:alert(1)",
            "ftp://example.com/a",
            "no-scheme",
        ] {
            assert_eq!(classify_download_source(hostile), None, "{hostile}");
        }
    }

    #[test]
    fn collision_suffix_preserves_the_real_extension() {
        let dir = Path::new(if cfg!(windows) { r"C:\dl" } else { "/dl" });
        let taken = |path: &Path| path.file_name().unwrap() == "archive.tar.gz";
        let resolved = resolve_download_destination(dir, "archive.tar.gz", &taken).expect("path");
        assert_eq!(resolved.file_name().unwrap(), "archive.tar (1).gz");
    }

    #[test]
    fn collision_resolution_is_bounded_and_refuses_relative_directories() {
        let dir = Path::new(if cfg!(windows) { r"C:\dl" } else { "/dl" });
        let always = |_: &Path| true;
        assert_eq!(
            resolve_download_destination(dir, "a.txt", &always),
            Err(DownloadRefusal::CollisionLimitExceeded)
        );
        let never = |_: &Path| false;
        assert_eq!(
            resolve_download_destination(Path::new("relative/dir"), "a.txt", &never),
            Err(DownloadRefusal::DirectoryNotAbsolute)
        );
    }

    #[test]
    fn identity_is_measured_from_the_bytes_on_disk() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("payload.bin");
        std::fs::write(&path, b"codevalanche").expect("write");
        let identity = DownloadIdentity::measure(&path).expect("measure");
        assert_eq!(identity.bytes, 12);
        // sha256("codevalanche")
        assert_eq!(identity.sha256.len(), 64);
        assert_eq!(
            identity.sha256,
            {
                let digest = Sha256::digest(b"codevalanche");
                digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
            }
        );
    }
}
