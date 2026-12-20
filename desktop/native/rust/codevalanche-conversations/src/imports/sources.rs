use super::{claude, codex, cursor};
use codevalanche_conversation_import::{ExternalConversation, JsString};
use codevalanche_harness_registry::qa_profile;
use serde::Serialize;
use std::{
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
                claude_files(&self.physical_path(&self.claude).unwrap()).len(),
                Some(path_js(&self.claude)),
            ),
            "codex" => codex
                .map(|root| (root.is_dir(), codex_files(&root).len(), Some(path_js(&self.codex))))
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
        self.physical_path(Path::new("."))?;
        if source == "cursor" {
            return Ok(cursor::list(self, since).unwrap_or_default());
        }
        let files = match source {
            "claude-code" => claude_files(&self.physical_path(&self.claude)?),
            "codex" => codex_files(&self.physical_codex_path()?),
            _ => Vec::new(),
        };
        let mut rows = Vec::new();
        for p in files {
            let Some(meta) = file_meta(&p, self.max_session_file_bytes) else {
                continue;
            };
            if since.is_some_and(|s| (meta.0 as f64) < s) {
                continue;
            }
            if let Some(row) = parse(source, &p, &meta.1) {
                rows.push(row);
            }
        }
        rows.sort_by(|a, b| stamp(b.updated_at.as_deref()).cmp(&stamp(a.updated_at.as_deref())));
        Ok(rows)
    }
    pub fn find(
        &self,
        source: &str,
        id: &JsString,
        hint: Option<&JsString>,
    ) -> Option<ExternalConversation> {
        if source == "chatgpt-export" || id.is_empty() {
            return None;
        }
        if source == "cursor" {
            return cursor::find(self, id, hint).ok().flatten();
        }
        let parse_one = |p: &Path| {
            let (_, mtime) = file_meta(p, self.max_session_file_bytes)?;
            let row = parse(source, p, &mtime)?;
            (row.external_id == *id).then_some(row)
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
            for p in entries(&root).into_iter().filter(|p| source_kind(p, true)) {
                if let Some(c) = parse_one(&p.join(&file)) {
                    return Some(c);
                }
            }
            return None;
        }
        let files = codex_files(&self.physical_codex_path().ok()?);
        let mut remaining = Vec::new();
        for p in files {
            if path_js(Path::new(p.file_name()?))
                .units()
                .windows(id.len())
                .any(|w| w == id.units())
            {
                if let Some(c) = parse_one(&p) {
                    return Some(c);
                }
            } else if let Some((ms, _)) = file_meta(&p, self.max_session_file_bytes) {
                remaining.push((ms, p));
            }
        }
        remaining.sort_by(|a, b| b.0.cmp(&a.0));
        remaining
            .into_iter()
            .take(200)
            .find_map(|(_, p)| parse_one(&p))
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
fn parse(source: &str, p: &Path, mtime: &str) -> Option<ExternalConversation> {
    match source {
        "claude-code" => claude::parse(p, mtime),
        "codex" => codex::parse(p, mtime),
        _ => None,
    }
}
pub(crate) fn entries(root: &Path) -> Vec<PathBuf> {
    let mut v = fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|e| normalize_path(&e.path())))
        .collect::<Vec<_>>();
    v.sort();
    v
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
pub(crate) fn claude_files(root: &Path) -> Vec<PathBuf> {
    let mut v = Vec::new();
    for p in entries(root) {
        if source_kind(&p, false) && p.extension().is_some_and(|s| s == "jsonl") {
            v.push(p);
        } else if source_kind(&p, true) {
            v.extend(
                entries(&p).into_iter().filter(|p| {
                    source_kind(p, false) && p.extension().is_some_and(|s| s == "jsonl")
                }),
            );
        }
    }
    v
}
pub(crate) fn codex_files(root: &Path) -> Vec<PathBuf> {
    fn walk(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        for p in entries(root) {
            if source_kind(&p, false)
                && p.file_name().is_some_and(|n| {
                    n.to_string_lossy().starts_with("rollout-")
                        && n.to_string_lossy().ends_with(".jsonl")
                })
            {
                out.push(p);
            } else if source_kind(&p, true) && depth < 3 {
                walk(&p, depth + 1, out);
            }
        }
    }
    let mut out = Vec::new();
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
pub(crate) fn file_meta(path: &Path, max: u64) -> Option<(i64, String)> {
    let m = fs::metadata(path).ok()?;
    if !m.is_file() || m.len() > max {
        return None;
    }
    let ms = millis(m.modified().ok()?);
    Some((ms, iso(ms)))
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
    if let Some(s) = content.string() {
        return s.clone();
    }
    let mut result = JsString::default();
    let mut first = true;
    for block in content.array() {
        if types.iter().any(|s| block.get("type").eq(s)) {
            if let Some(text) = block.get("text").string() {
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
