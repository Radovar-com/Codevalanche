use super::{claude, codex, cursor};
use codevalanche_conversation_import::{ExternalConversation, JsString};
use codevalanche_harness_registry::qa_profile;
use serde::Serialize;
use std::{
    cell::Cell,
    fs,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const SOURCE_IDS: [&str; 4] = ["claude-code", "codex", "cursor", "chatgpt-export"];
pub const SCAN_SOURCE_IDS: [&str; 3] = ["claude-code", "codex", "cursor"];
/// The ordinary Codex CLI home, when the caller is outside QA.
pub fn codex_home(home: &Path, configured: Option<&Path>) -> Option<PathBuf> {
    match configured {
        Some(path) => path.is_absolute().then(|| path.to_path_buf()),
        None => Some(home.join(".codex")),
    }
}

pub fn label(source: &str) -> &str {
    match source {
        "claude-code" => "Claude Code",
        "codex" => "Codex / ChatGPT Desktop",
        "cursor" => "Cursor",
        "chatgpt-export" => "ChatGPT export",
        "zcode" => "ZCode",
        "t3-code" => super::apps::T3_APP.1,
        s => s,
    }
}
#[derive(Clone, Debug)]
pub struct SourceRoots {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub cursor_user: PathBuf,
    pub temporary: PathBuf,
    pub max_session_file_bytes: u64,
    /// Next's explicit standalone directory. Logical source roots retain their
    /// original spelling; this base is used only for filesystem access.
    pub working_directory: Option<PathBuf>,
}
impl SourceRoots {
    pub fn trim_setting(value: &str) -> &str {
        value.trim_matches(js_space)
    }
    pub fn root_override(value: Option<&str>) -> Option<PathBuf> {
        value
            .filter(|value| !Self::trim_setting(value).is_empty())
            .map(PathBuf::from)
    }
    /// Resolve the Codex source for both desktop import entry points. An empty
    /// path means the QA source was refused and must never reach filesystem I/O.
    pub fn codex_sessions(
        home: &Path,
        profile: &Path,
        configured: Option<&Path>,
        alias: Option<&Path>,
    ) -> PathBuf {
        if qa_profile::agent_home(profile).is_some() {
            return qa_profile::codex_home(profile, configured)
                .map(|qa_home| qa_home.join("sessions"))
                .filter(|expected| alias.is_some_and(|alias| alias == expected.as_path()))
                .filter(|expected| directory_or_absent(expected))
                .unwrap_or_default();
        }
        alias
            .filter(|value| !Self::trim_setting(&value.to_string_lossy()).is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| {
                codex_home(home, configured)
                    .unwrap_or_else(|| profile.join("providers/codex-subscription"))
                    .join("sessions")
            })
    }

    fn qa_profile(&self) -> Option<&Path> {
        // Both adapters give this authority the profile's import-tmp child.
        self.temporary
            .parent()
            .filter(|profile| qa_profile::agent_home(profile).is_some())
    }

    fn physical_codex_path(&self) -> Result<PathBuf, String> {
        let refused = || "qa_codex_home_invalid".to_owned();
        if self.codex.as_os_str().is_empty() {
            return Err(refused());
        }
        let root = self.physical_path(&self.codex)?;
        if let Some(profile) = self.qa_profile() {
            let home = root.parent().and_then(|home| qa_profile::codex_home(profile, Some(home)));
            if home.is_none() || root.file_name().is_none_or(|name| name != "sessions")
                || !directory_or_absent(&root)
            {
                return Err(refused());
            }
        }
        Ok(root)
    }

    pub fn resolve_max_session_file_bytes(value: Option<&str>) -> u64 {
        const DEFAULT: u64 = 64 * 1024 * 1024;
        let text = JsString::from(value.unwrap_or("")).trim_start();
        let text =
            String::from_utf16(text.units()).expect("a scalar input remains scalar when trimmed");
        let (negative, digits) = match text.as_bytes().first() {
            Some(b'+') => (false, &text[1..]),
            Some(b'-') => (true, &text[1..]),
            _ => (false, text.as_str()),
        };
        let length = digits.bytes().take_while(u8::is_ascii_digit).count();
        if negative || length == 0 {
            return DEFAULT;
        }
        let parsed = digits[..length].parse::<f64>().unwrap_or(f64::INFINITY);
        if !parsed.is_finite() || parsed <= 0.0 {
            DEFAULT
        } else {
            parsed as u64
        }
    }
    pub fn with_working_directory(mut self, directory: PathBuf) -> Self {
        self.working_directory = Some(directory);
        self
    }
    pub fn physical_path(&self, path: &Path) -> Result<PathBuf, String> {
        match &self.working_directory {
            Some(directory) if !directory.is_absolute() => {
                Err("Import working directory must be absolute.".into())
            }
            Some(directory) => {
                #[cfg(windows)]
                if !path.has_root() {
                    use std::path::Prefix;
                    let drive = |path: &Path| match path.components().next() {
                        Some(Component::Prefix(prefix)) => match prefix.kind() {
                            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
                                Some(drive.to_ascii_lowercase())
                            }
                            _ => None,
                        },
                        _ => None,
                    };
                    if let Some(requested) = drive(path) {
                        if drive(directory) == Some(requested) {
                            return Ok(
                                directory.join(path.components().skip(1).collect::<PathBuf>())
                            );
                        }
                        // Other drives retain their inherited Windows drive
                        // directory, as Node's win32.resolve does; do not use
                        // the unrelated standalone drive as their base.
                        return std::path::absolute(path).map_err(|error| error.to_string());
                    }
                }
                Ok(if path.is_absolute() {
                    path.to_path_buf()
                } else {
                    directory.join(path)
                })
            }
            None => Ok(path.to_path_buf()),
        }
    }
    /// Called by the trusted host after authorization, never from HTTP JSON.
    pub fn from_host(home: &Path, profile: &Path) -> Self {
        let resolve = |key: &str, default: PathBuf| {
            std::env::var_os(key)
                .filter(|s| !Self::trim_setting(&s.to_string_lossy()).is_empty())
                .map(PathBuf::from)
                .unwrap_or(default)
        };
        let user = if cfg!(windows) {
            PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default())
                .join("Cursor")
                .join("User")
        } else if cfg!(target_os = "macos") {
            home.join("Library/Application Support/Cursor/User")
        } else {
            home.join(".config/Cursor/User")
        };
        Self {
            claude: resolve(
                "CODEVALANCHE_IMPORT_CLAUDE_PROJECTS_DIR",
                home.join(".claude").join("projects"),
            ),
            codex: Self::codex_sessions(
                home,
                profile,
                std::env::var_os("CODEX_HOME").as_deref().map(Path::new),
                std::env::var_os("CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR").as_deref().map(Path::new),
            ),
            cursor_user: resolve("CODEVALANCHE_IMPORT_CURSOR_USER_DIR", user),
            temporary: profile.join("import-tmp"),
            max_session_file_bytes: Self::resolve_max_session_file_bytes(
                std::env::var("CODEVALANCHE_IMPORT_MAX_SESSION_FILE_BYTES")
                    .ok()
                    .as_deref(),
            ),
            working_directory: None,
        }
    }
    pub fn cursor_db(&self) -> PathBuf {
        normalize_path(&self.cursor_user.join("globalStorage").join("state.vscdb"))
    }
    pub fn physical_cursor_db(&self) -> Result<PathBuf, String> {
        self.physical_path(&self.cursor_db())
    }
    pub fn watch_paths(&self) -> Vec<(&'static str, PathBuf)> {
        [
            ("claude-code", self.physical_path(&self.claude)),
            ("codex", self.physical_codex_path()),
            (
                "cursor",
                self.physical_path(&normalize_path(&self.cursor_user.join("globalStorage"))),
            ),
        ]
        .into_iter()
        .filter_map(|(id, path)| {
            path.ok().map(|physical| (id, normalize_path(&physical)))
        })
        .collect()
    }
    pub fn detect(&self, source: &str) -> Detection {
        let resolved = if source == "codex" {
            self.physical_codex_path().map(Some)
        } else {
            self.physical_path(Path::new(".")).map(|_| None)
        };
        let codex = match resolved {
            Ok(path) => path,
            Err(reason) => {
                return Detection {
                    source_id: source.into(),
                    label: label(source).into(),
                    installed: false,
                    available: false,
                    unavailable_reason: Some(reason),
                    conversation_count: 0,
                    storage_path: None,
                };
            }
        };
        let (installed, count, path) = match source {
            "claude-code" => (
                self.physical_path(&self.claude).unwrap().is_dir(),
                claude_files(&self.physical_path(&self.claude).unwrap())
                    .files
                    .len(),
                Some(path_js(&self.claude)),
            ),
            "codex" => codex
                .map(|root| {
                    (
                        root.is_dir(),
                        codex_files(&root).files.len(),
                        Some(path_js(&self.codex)),
                    )
                })
                .unwrap_or_default(),
            "cursor" => {
                let db = self.cursor_db();
                (
                    self.physical_cursor_db().unwrap().exists(),
                    cursor::count(self).unwrap_or(0),
                    Some(path_js(&db)),
                )
            }
            _ => (false, 0, None),
        };
        Detection {
            source_id: source.into(),
            label: label(source).into(),
            installed,
            available: true,
            unavailable_reason: None,
            conversation_count: count,
            storage_path: path,
        }
    }
    pub fn list(
        &self,
        source: &str,
        since: Option<f64>,
    ) -> Result<Vec<ExternalConversation>, String> {
        let (rows, unread) = self.list_readable(source, since)?;
        unread.map_or(Ok(rows), Err)
    }
    /// [Self::list], keeping what could be read beside the first error of a
    /// conversation that could not.
    pub fn list_readable(
        &self,
        source: &str,
        since: Option<f64>,
    ) -> Result<(Vec<ExternalConversation>, Option<String>), String> {
        self.scan(source, since)
            .map(|scan| (scan.rows, scan.unread))
    }
    pub(crate) fn scan(&self, source: &str, since: Option<f64>) -> Result<Scan, String> {
        self.physical_path(Path::new("."))?;
        if source == "cursor" {
            // A failed read is this run's error: the next one looks again from the same moment.
            let (rows, unread) = cursor::list_readable(self, since)?;
            return Ok(Scan {
                rows,
                unread,
                ..Default::default()
            });
        }
        let found = match source {
            "claude-code" => claude_files(&self.physical_path(&self.claude)?),
            "codex" => codex_files(&self.physical_codex_path()?),
            _ => SourceFiles::default(),
        };
        let mut scan = Scan {
            unreadable: found.unreadable,
            ..Default::default()
        };
        for p in found.files {
            let meta = match session_meta(&p) {
                Ok(Some(meta)) => meta,
                Ok(None) => continue,
                Err(_) => {
                    scan.unreadable += 1;
                    continue;
                }
            };
            if since.is_some_and(|s| (meta.modified as f64) < s) {
                continue;
            }
            if meta.bytes > self.max_session_file_bytes {
                scan.oversized += 1;
                continue;
            }
            match read_session(source, &p, &iso(meta.modified)) {
                Ok(row) => scan.rows.extend(row),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => scan.unreadable += 1,
            }
        }
        scan.rows
            .sort_by(|a, b| stamp(b.updated_at.as_deref()).cmp(&stamp(a.updated_at.as_deref())));
        Ok(scan)
    }
    /// [Self::find], telling a history that could not be read from a
    /// conversation that is not in it.
    pub fn find_or_unread(
        &self,
        source: &str,
        id: &JsString,
        hint: Option<&JsString>,
    ) -> Result<Option<ExternalConversation>, String> {
        if source == "cursor" && !id.is_empty() {
            return cursor::find(self, id, hint);
        }
        let unread = Cell::new(false);
        match self.find_session(source, id, hint, &unread) {
            None if unread.get() => Err("Source unavailable.".into()),
            found => Ok(found),
        }
    }
    pub fn find(
        &self,
        source: &str,
        id: &JsString,
        hint: Option<&JsString>,
    ) -> Option<ExternalConversation> {
        self.find_or_unread(source, id, hint).ok().flatten()
    }
    /// Sets `unread` when a file or folder that may hold the conversation could not be read.
    fn find_session(
        &self,
        source: &str,
        id: &JsString,
        hint: Option<&JsString>,
        unread: &Cell<bool>,
    ) -> Option<ExternalConversation> {
        if !matches!(source, "claude-code" | "codex") || id.is_empty() {
            return None;
        }
        let parse_one = |p: &Path| {
            let row = self.readable_meta(p).and_then(|meta| match meta {
                Some(meta) => read_session(source, p, &iso(meta.modified)),
                None => Ok(None),
            });
            if row
                .as_ref()
                .is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound)
            {
                unread.set(true);
            }
            row.ok().flatten().filter(|row| row.external_id == *id)
        };
        if source == "claude-code" && !safe_filename(id) {
            return None;
        }
        // A stored/imported path hint is not an authority for a QA Codex read.
        // Look up QA Codex sessions by ID through the validated source walk.
        if let Some(p) = hint
            .filter(|_| source == "claude-code" || self.qa_profile().is_none())
            .map(JsString::trim)
            .filter(|hint| !hint.is_empty())
            .as_ref()
            .and_then(js_path)
            .and_then(|p| self.physical_path(&p).ok())
        {
            if source != "claude-code"
                || p.file_stem().is_some_and(|s| path_js(Path::new(s)) == *id)
            {
                if let Some(c) = parse_one(&p) {
                    return Some(c);
                }
            }
        }
        if source == "claude-code" {
            let mut file = id.clone();
            file.push_str(".jsonl");
            let file = js_path(&file)?;
            let root = self.physical_path(&self.claude).ok()?;
            if let Some(c) = parse_one(&normalize_path(&root.join(&file))) {
                return Some(c);
            }
            let mut found = SourceFiles::default();
            let folders = found.folder(&root);
            if found.unreadable > 0 {
                unread.set(true);
            }
            for p in folders.into_iter().filter(|p| source_kind(p, true)) {
                if let Some(c) = parse_one(&p.join(&file)) {
                    return Some(c);
                }
            }
            return None;
        }
        let found = codex_files(&self.physical_codex_path().ok()?);
        if found.unreadable > 0 {
            unread.set(true);
        }
        let mut remaining = Vec::new();
        for p in found.files {
            if path_js(Path::new(p.file_name()?))
                .units()
                .windows(id.len())
                .any(|w| w == id.units())
            {
                if let Some(c) = parse_one(&p) {
                    return Some(c);
                }
            } else {
                match self.readable_meta(&p) {
                    Ok(Some(meta)) => remaining.push((meta.modified, p)),
                    Ok(None) => {}
                    Err(_) => unread.set(true),
                }
            }
        }
        remaining.sort_by(|a, b| b.0.cmp(&a.0));
        if remaining.len() > 200 {
            unread.set(true);
        }
        remaining
            .into_iter()
            .take(200)
            .find_map(|(_, p)| parse_one(&p))
    }
    /// [session_meta], refusing a file above the size limit.
    fn readable_meta(&self, path: &Path) -> std::io::Result<Option<SessionMeta>> {
        match session_meta(path)? {
            Some(meta) if meta.bytes > self.max_session_file_bytes => {
                Err(std::io::ErrorKind::FileTooLarge.into())
            }
            meta => Ok(meta),
        }
    }
}
fn js_space(value: char) -> bool {
    matches!(value,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detection {
    pub source_id: String,
    pub label: String,
    pub installed: bool,
    pub available: bool,
    pub unavailable_reason: Option<String>,
    pub conversation_count: usize,
    pub storage_path: Option<JsString>,
}
/// What one pass over a source found, and what it had to leave out.
#[derive(Default)]
pub(crate) struct Scan {
    pub rows: Vec<ExternalConversation>,
    /// The first error of a Cursor conversation that could not be read.
    pub unread: Option<String>,
    /// Session files and folders that exist but could not be read this time.
    pub unreadable: usize,
    /// Session files above the size limit.
    pub oversized: usize,
}
struct SessionMeta {
    modified: i64,
    bytes: u64,
}
/// `None` when the file is gone.
fn session_meta(path: &Path) -> std::io::Result<Option<SessionMeta>> {
    let meta = match fs::metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(Some(SessionMeta {
        modified: millis(meta.modified()?),
        bytes: meta.len(),
    }))
}
/// `None` when the file was read and holds nothing to import.
fn read_session(
    source: &str,
    p: &Path,
    mtime: &str,
) -> std::io::Result<Option<ExternalConversation>> {
    let bytes = fs::read(p)?;
    Ok(match source {
        "claude-code" => claude::parse_bytes(p, &bytes, mtime),
        "codex" => codex::parse_bytes(p, &bytes, mtime),
        _ => None,
    })
}
/// A folder that is gone has no entries; one that cannot be read is an error.
fn read_entries(root: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut v = Vec::new();
    match fs::read_dir(root) {
        Ok(listing) => {
            for entry in listing {
                v.push(normalize_path(&entry?.path()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    v.sort();
    Ok(v)
}
/// Node path.join/resolve's lexical dot-segment normalization. This deliberately
/// does not canonicalize or resolve filesystem links.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                Some(Component::ParentDir) | None if !path.has_root() => out.push(".."),
                Some(Component::Prefix(_)) if !path.has_root() => out.push(".."),
                _ => {}
            },
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}
pub(crate) fn absolute_source_path(path: &Path) -> Option<JsString> {
    std::path::absolute(path)
        .ok()
        .map(|path| path_js(&normalize_path(&path)))
}
/// The session files of one source, and how many of its entries could not be read.
#[derive(Default)]
pub(crate) struct SourceFiles {
    pub files: Vec<PathBuf>,
    pub unreadable: usize,
}
impl SourceFiles {
    fn folder(&mut self, folder: &Path) -> Vec<PathBuf> {
        let mut entries = read_entries(folder).unwrap_or_else(|_| {
            self.unreadable += 1;
            Vec::new()
        });
        // A folder may list its entries and still refuse to open them.
        entries.retain(|p| match fs::symlink_metadata(p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                self.unreadable += 1;
                false
            }
            _ => true,
        });
        entries
    }
}
pub(crate) fn claude_files(root: &Path) -> SourceFiles {
    let mut v = SourceFiles::default();
    for p in v.folder(root) {
        if source_kind(&p, false) && p.extension().is_some_and(|s| s == "jsonl") {
            v.files.push(p);
        } else if source_kind(&p, true) {
            let inside = v.folder(&p);
            v.files.extend(
                inside.into_iter().filter(|p| {
                    source_kind(p, false) && p.extension().is_some_and(|s| s == "jsonl")
                }),
            );
        }
    }
    v
}
pub(crate) fn codex_files(root: &Path) -> SourceFiles {
    fn walk(root: &Path, depth: usize, out: &mut SourceFiles) {
        for p in out.folder(root) {
            if source_kind(&p, false)
                && p.file_name().is_some_and(|n| {
                    n.to_string_lossy().starts_with("rollout-")
                        && n.to_string_lossy().ends_with(".jsonl")
                })
            {
                out.files.push(p);
            } else if source_kind(&p, true) && depth < 3 {
                walk(&p, depth + 1, out);
            }
        }
    }
    let mut out = SourceFiles::default();
    walk(root, 0, &mut out);
    out
}
pub(crate) fn directory_or_absent(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => plain_source_kind(&meta, true),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

pub(crate) fn source_kind(path: &Path, directory: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| plain_source_kind(&meta, directory))
}

fn plain_source_kind(meta: &fs::Metadata, directory: bool) -> bool {
    if meta.file_type().is_symlink() {
        return false;
    }
    if codevalanche_platform::paths::is_reparse(&meta) {
        return false;
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}
pub(crate) fn millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
pub(crate) fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub(crate) fn stamp(value: Option<&str>) -> i64 {
    value
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}
pub(crate) fn valid_date(s: &JsString) -> bool {
    String::from_utf16(s.units()).ok().is_some_and(|s| {
        chrono::DateTime::parse_from_rfc3339(&s).is_ok()
            || chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d").is_ok()
    })
}
pub(crate) fn safe_filename(id: &JsString) -> bool {
    !id.is_empty()
        && id.len() <= 255
        && id != "."
        && id != ".."
        && !id.contains_ascii(0)
        && !id.contains_ascii(b'/')
        && !id.contains_ascii(b'\\')
}
#[cfg(windows)]
pub(crate) fn path_js(p: &Path) -> JsString {
    use std::os::windows::ffi::OsStrExt;
    JsString::from_units(p.as_os_str().encode_wide().collect())
}
#[cfg(not(windows))]
pub(crate) fn path_js(p: &Path) -> JsString {
    p.to_string_lossy().to_string().into()
}
#[cfg(windows)]
pub(crate) fn js_path(s: &JsString) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    Some(std::ffi::OsString::from_wide(s.units()).into())
}
#[cfg(not(windows))]
pub(crate) fn js_path(s: &JsString) -> Option<PathBuf> {
    String::from_utf16(s.units()).ok().map(PathBuf::from)
}
pub(crate) fn text_parts(content: &super::raw::Json, types: &[&str]) -> JsString {
    text_parts_without(content, types, |_| false)
}
/// The text of a message without the parts the agent's own app wrote. Each part is
/// judged by itself, so one of those never hides what the person wrote beside it.
pub(crate) fn text_parts_without(
    content: &super::raw::Json,
    types: &[&str],
    added: impl Fn(&JsString) -> bool,
) -> JsString {
    if let Some(s) = content.string() {
        return if added(s) { JsString::default() } else { s.clone() };
    }
    let mut result = JsString::default();
    let mut first = true;
    for block in content.array() {
        if types.iter().any(|s| block.get("type").eq(s)) {
            if let Some(text) = block.get("text").string().filter(|text| !added(text)) {
                if !first {
                    result.push_str("\n\n");
                }
                result.push(text);
                first = false;
            }
        }
    }
    result
}
/// What follows the `<tag>…</tag>` parts at the start of a text. A part that is not
/// closed is no such part: a person may be writing about one.
pub(crate) fn after_tags<'a>(text: &'a str, tags: &[&str]) -> &'a str {
    let mut rest = text.trim();
    while let Some(after) = tags.iter().find_map(|tag| {
        let inside = rest.strip_prefix('<')?.strip_prefix(tag)?.strip_prefix('>')?;
        Some(inside.split_once(&format!("</{tag}>"))?.1)
    }) {
        rest = after.trim();
    }
    rest
}


#[cfg(test)]
mod codex_home_tests {
    use super::*;

    #[test]
    fn s4_codex_home_rejects_an_invalid_override_without_falling_back() {
        let root = tempfile::tempdir().unwrap();
        let host = root.path().join("synthetic-host");
        let isolated = root.path().join("qa").join(".codex");
        assert_eq!(codex_home(&host, None), Some(host.join(".codex")));
        assert_eq!(codex_home(&host, Some(&isolated)), Some(isolated));
        assert_eq!(codex_home(&host, Some(Path::new("relative"))), None);
        assert_eq!(codex_home(&host, Some(Path::new(""))), None);
    }
    #[test]
    fn s4_qa_codex_rejects_external_aliases_and_lookup_hints() {
        let root = tempfile::tempdir().unwrap();
        let host = root.path().join("synthetic-host");
        let external_sessions = host.join(".codex/sessions");
        fs::create_dir_all(&external_sessions).unwrap();
        let external = external_sessions.join("rollout-outside.jsonl");
        fs::write(&external, concat!(
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"outside\"}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"external sentinel\"}}\n",
        )).unwrap();
        let id = JsString::from("outside");
        let hint = path_js(&external);
        assert!(codex::parse(&external, "2026-01-01T00:00:00.000Z").is_some());

        for name in ["creator-desktop-test", "creator-desktop-test-4"] {
            let qa_root = root.path().join(name);
            let profile = qa_root.join("live");
            let qa_home = qa_root.join("agent-home/.codex");
            let qa_sessions = qa_home.join("sessions");
            fs::create_dir_all(&profile).unwrap();
            fs::create_dir_all(&qa_sessions).unwrap();
            let inside = qa_sessions.join("rollout-inside.jsonl");
            fs::write(&inside, concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"inside\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"QA fixture\"}}\n",
            )).unwrap();
            let fixtures = [
                (None, Some(qa_sessions.as_path())),
                (Some(Path::new("")), Some(qa_sessions.as_path())),
                (Some(Path::new("relative")), Some(qa_sessions.as_path())),
                (Some(host.as_path()), Some(qa_sessions.as_path())),
                (Some(qa_home.as_path()), None),
                (Some(qa_home.as_path()), Some(Path::new(""))),
                (Some(qa_home.as_path()), Some(Path::new("sessions"))),
                (Some(qa_home.as_path()), Some(external_sessions.as_path())),
            ];
            let mut roots = SourceRoots {
                claude: profile.join("claude"),
                codex: PathBuf::new(),
                cursor_user: profile.join("cursor"),
                temporary: profile.join("import-tmp"),
                max_session_file_bytes: 4096,
                working_directory: Some(profile.clone()),
            };
            for (configured, alias) in fixtures {
                roots.codex = SourceRoots::codex_sessions(&host, &profile, configured, alias);
                assert!(!roots.detect("codex").available);
                assert!(roots.watch_paths().iter().all(|(source, _)| *source != "codex"));
                assert!(roots.list("codex", None).is_err());
                assert!(roots.find("codex", &id, Some(&hint)).is_none());
            }
            roots.codex = SourceRoots::codex_sessions(&host, &profile, Some(&qa_home), Some(&qa_sessions));
            assert_eq!(roots.codex, qa_sessions);
            assert_eq!(roots.detect("codex").conversation_count, 1);
            assert_eq!(roots.list("codex", None).unwrap().len(), 1);
            assert!(roots.find("codex", &JsString::from("inside"), None).is_some());
            assert!(roots.find("codex", &id, Some(&hint)).is_none());
            assert!(roots.watch_paths().iter().any(|(source, _)| *source == "codex"));
        }
    }
}
