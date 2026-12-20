//! Gemini CLI's own approval setting, read the way the CLI reads it: the port
//! of `readCodevalancheDesktopGeminiCliApprovalSettings`
//! (lib/desktop/settings/codevalancheDesktopGeminiCliApprovalSettings.ts).
//!
//! Two non-secret keys only, `general.defaultApprovalMode` and
//! `general.plan.enabled`, merged over the CLI's scopes (system defaults <
//! user < trusted workspace < system), with its folder-trust rules. No other
//! key, no path and no credential file is ever read or returned.
//! Pinned by scripts/fn3/gemini-approval-settings-oracle.mts.
use serde_json::Value;
use std::path::{Path, PathBuf};

/// What Gemini CLI starts in without `--approval-mode`, and whether its own
/// mode list offers `plan`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GeminiApprovalSettings {
    /// `default`, `auto_edit` or `plan`; `None` when the CLI would refuse to start.
    pub start_mode: Option<&'static str>,
    pub plan_enabled: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Darwin,
    Windows,
}
impl Platform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Darwin
        } else {
            Self::Linux
        }
    }
}

const MAX_SETTINGS_FILE_BYTES: u64 = 1024 * 1024;

enum Document {
    Absent,
    Unreadable,
    Object(Value),
}

/// `readCodevalancheDesktopGeminiCliApprovalSettings({ env, homeDir, workspaceRoot, platform })`.
pub fn read(env: &dyn Fn(&str) -> Option<String>, home_dir: &str, workspace_root: &str, platform: Platform) -> GeminiApprovalSettings {
    let set = |key: &str| env(key).filter(|v| !v.is_empty());
    let home = set("GEMINI_CLI_HOME").or_else(|| (!home_dir.is_empty()).then(|| home_dir.to_owned())).unwrap_or_default();
    let gemini_dir = join(&home, ".gemini", platform);
    let system_path = set("GEMINI_CLI_SYSTEM_SETTINGS_PATH").unwrap_or_else(|| {
        match platform {
            Platform::Darwin => "/Library/Application Support/GeminiCli/settings.json",
            Platform::Windows => "C:\\ProgramData\\gemini-cli\\settings.json",
            Platform::Linux => "/etc/gemini-cli/settings.json",
        }
        .to_owned()
    });
    let system_defaults_path =
        set("GEMINI_CLI_SYSTEM_DEFAULTS_PATH").unwrap_or_else(|| join(&dirname(&system_path, platform), "system-defaults.json", platform));
    let workspace_is_home = normalize(&real_path_or_self(workspace_root), platform) == normalize(&real_path_or_self(&home), platform);
    let system = read_document(&system_path);
    let system_defaults = read_document(&system_defaults_path);
    let user = read_document(&join(&gemini_dir, "settings.json", platform));
    let workspace = if workspace_is_home {
        Document::Absent
    } else {
        read_document(&join(&join(workspace_root, ".gemini", platform), "settings.json", platform))
    };
    let without_workspace = [&system_defaults, &user, &system];
    let unreadable = without_workspace.iter().chain([&&workspace]).any(|d| matches!(d, Document::Unreadable));
    let folder_trust = read_merged(&without_workspace, &["security", "folderTrust", "enabled"]).unwrap_or(Value::Bool(true));
    let trusted = workspace_trusted(
        &set,
        platform,
        workspace_root,
        &folder_trust,
        &set("GEMINI_CLI_TRUSTED_FOLDERS_PATH").unwrap_or_else(|| join(&gemini_dir, "trustedFolders.json", platform)),
    );
    let absent = Document::Absent;
    let scopes = [&system_defaults, &user, if trusted == Trust::Yes { &workspace } else { &absent }, &system];
    let plan_enabled = truthy(&read_merged(&scopes, &["general", "plan", "enabled"]).unwrap_or(Value::Bool(true)));
    if unreadable || trusted == Trust::Unreadable {
        return GeminiApprovalSettings { start_mode: None, plan_enabled };
    }
    let configured = read_merged(&scopes, &["general", "defaultApprovalMode"]).unwrap_or_else(|| Value::from("default"));
    let raw = if configured == "yolo" { Value::from("default") } else { configured };
    let start_mode = match raw.as_str() {
        Some("default") => "default",
        Some("auto_edit") => "auto_edit",
        Some("plan") if plan_enabled => "plan",
        Some("plan") => "default",
        _ => return GeminiApprovalSettings { start_mode: None, plan_enabled },
    };
    GeminiApprovalSettings { start_mode: Some(if trusted == Trust::Yes { start_mode } else { "default" }), plan_enabled }
}

/// The highest-priority scope that sets the key wins (scopes lowest first).
fn read_merged(scopes: &[&Document], keys: &[&str]) -> Option<Value> {
    let mut value = None;
    for scope in scopes {
        let Document::Object(document) = scope else { continue };
        let mut current = Some(document);
        for key in keys {
            current = current.filter(|c| c.is_object()).and_then(|c| c.get(*key));
        }
        if let Some(found) = current.filter(|v| !v.is_null()) {
            value = Some(found.clone());
        }
    }
    value
}

#[derive(PartialEq, Eq)]
enum Trust {
    Yes,
    No,
    Unreadable,
}

fn workspace_trusted(env: &dyn Fn(&str) -> Option<String>, platform: Platform, workspace_root: &str, folder_trust: &Value, trusted_folders_path: &str) -> Trust {
    if env("GEMINI_RESTRICTED_MODE").as_deref() == Some("true") || env("GEMINI_CLI_TRUST_WORKSPACE").as_deref() == Some("false") {
        return Trust::No;
    }
    if env("GEMINI_CLI_TRUST_WORKSPACE").as_deref() == Some("true") {
        return Trust::Yes;
    }
    if !truthy(folder_trust) {
        return Trust::Yes;
    }
    let document = match read_document(trusted_folders_path) {
        Document::Unreadable => return Trust::Unreadable,
        Document::Absent => return Trust::No,
        Document::Object(document) => document,
    };
    let rules: Vec<(String, Value)> = document.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())).collect();
    if rules.iter().any(|(_, level)| !matches!(level.as_str(), Some("TRUST_FOLDER" | "TRUST_PARENT" | "DO_NOT_TRUST"))) {
        return Trust::Unreadable;
    }
    let location = normalize(&real_path_or_self(workspace_root), platform);
    let mut longest: isize = -1;
    let mut trust = None;
    for (rule_path, level) in &rules {
        let normalized_rule = normalize(rule_path, platform);
        let effective = if level == "TRUST_PARENT" { dirname(&normalized_rule, platform) } else { normalized_rule.clone() };
        let parent = normalize(&real_path_or_self(&effective), platform);
        let length = normalized_rule.encode_utf16().count() as isize;
        if inside(&parent, &location) && length > longest {
            longest = length;
            trust = level.as_str();
        }
    }
    if matches!(trust, Some("TRUST_FOLDER" | "TRUST_PARENT")) {
        Trust::Yes
    } else {
        Trust::No
    }
}

/// `path.relative(parent, location)` neither leaves `parent` nor is absolute:
/// over two normalized absolute paths, `location` is `parent` or below it.
fn inside(parent: &str, location: &str) -> bool {
    let segments = |p: &str| p.split('/').filter(|s| !s.is_empty()).map(str::to_owned).collect::<Vec<_>>();
    let (parent, location) = (segments(parent), segments(location));
    parent.len() <= location.len() && parent.iter().zip(&location).all(|(a, b)| a == b)
}

/// `normalizePath`: absolute, forward slashes, lower case where the file
/// system ignores case.
fn normalize(value: &str, platform: Platform) -> String {
    let absolute = resolve(value, platform).replace('\\', "/");
    if platform == Platform::Linux {
        absolute
    } else {
        absolute.to_lowercase()
    }
}

/// `path.posix.resolve` (and, approximately, `path.win32.resolve`) of one path.
fn resolve(value: &str, platform: Platform) -> String {
    if platform == Platform::Windows {
        let text = value.replace('/', "\\");
        let absolute = if Path::new(&text).is_absolute() {
            text
        } else {
            format!("{}\\{text}", std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
        };
        let mut parts: Vec<&str> = Vec::new();
        let (prefix, rest) = absolute.split_at(absolute.find('\\').unwrap_or(absolute.len()));
        for part in rest.split('\\') {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                other => parts.push(other),
            }
        }
        return format!("{prefix}\\{}", parts.join("\\"));
    }
    let absolute = if value.starts_with('/') {
        value.to_owned()
    } else {
        format!("{}/{value}", std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in absolute.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.dirname`.
fn dirname(value: &str, platform: Platform) -> String {
    let separator = |c: char| c == '/' || (platform == Platform::Windows && c == '\\');
    if value.is_empty() {
        return ".".into();
    }
    let rooted = value.starts_with(separator);
    let trimmed = value.trim_end_matches(separator);
    let root = || if rooted { value[..1].to_owned() } else { ".".to_owned() };
    match trimmed.rfind(separator) {
        None if trimmed.is_empty() => root(),
        None => ".".into(),
        Some(index) => {
            let head = trimmed[..index].trim_end_matches(separator);
            if head.is_empty() {
                root()
            } else {
                head.to_owned()
            }
        }
    }
}

/// `path.join(base, name)` for a plain file name.
fn join(base: &str, name: &str, platform: Platform) -> String {
    let separator = if platform == Platform::Windows { '\\' } else { '/' };
    if base.is_empty() {
        return name.into();
    }
    let raw = format!("{base}{separator}{name}");
    if platform == Platform::Windows {
        return raw;
    }
    // `path.posix.normalize` of the joined path.
    let absolute = raw.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            other => parts.push(other),
        }
    }
    let joined = parts.join("/");
    if absolute {
        format!("/{joined}")
    } else if joined.is_empty() {
        ".".into()
    } else {
        joined
    }
}

fn real_path_or_self(value: &str) -> String {
    std::fs::canonicalize(value).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| value.to_owned())
}

/// `null` = absent; unreadable = present but not a JSON object.
fn read_document(file_path: &str) -> Document {
    let path = PathBuf::from(file_path);
    let entry = match std::fs::metadata(&path) {
        Ok(entry) => entry,
        Err(error) => return absent_or_unreadable(&error),
    };
    if !entry.is_file() {
        return Document::Absent;
    }
    if entry.len() > MAX_SETTINGS_FILE_BYTES {
        return Document::Unreadable;
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) => return absent_or_unreadable(&error),
    };
    let text = String::from_utf8_lossy(&bytes);
    match serde_json::from_str::<Value>(&strip_json_comments(&text)) {
        Ok(value) if value.is_object() => Document::Object(value),
        _ => Document::Unreadable,
    }
}

fn absent_or_unreadable(error: &std::io::Error) -> Document {
    // ENOENT, ENOTDIR.
    if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(20) {
        Document::Absent
    } else {
        Document::Unreadable
    }
}

/// Removes `//` and `/* */` comments outside strings, as `strip-json-comments`
/// does for the CLI.
pub fn strip_json_comments(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut output = String::with_capacity(text.len());
    let mut in_string = false;
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if in_string {
            output.push(c);
            if c == '\\' {
                if let Some(next) = chars.get(index + 1) {
                    output.push(*next);
                }
                index += 1;
            } else if c == '"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            output.push(c);
            index += 1;
            continue;
        }
        if c == '/' && chars.get(index + 1) == Some(&'/') {
            while index < chars.len() && chars[index] != '\n' {
                index += 1;
            }
            output.push('\n');
            index += 1;
            continue;
        }
        if c == '/' && chars.get(index + 1) == Some(&'*') {
            let end = (index + 2..chars.len().saturating_sub(1)).find(|i| chars[*i] == '*' && chars[*i + 1] == '/');
            index = end.map_or(chars.len(), |end| end + 1);
            output.push(' ');
            index += 1;
            continue;
        }
        output.push(c);
        index += 1;
    }
    output
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
