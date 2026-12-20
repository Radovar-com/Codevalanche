//! Conserved Studio preview package, environment and output policies.
use codevalanche_workspace_web_core::{ProjectsError, WebResult};
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    None,
    Static,
    Vite,
    Next,
    Angular,
}
impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Static => "static",
            Self::Vite => "vite",
            Self::Next => "next",
            Self::Angular => "angular",
        }
    }
}
#[derive(Clone, Debug)]
pub struct PackagePolicy {
    pub kind: Kind,
    pub script: String,
    pub isolated: bool,
}
fn blocked(message: impl Into<String>) -> ProjectsError {
    ProjectsError::new(422, "PREVIEW_PACKAGE_POLICY", message)
}
fn record<'a>(
    value: &'a Value,
    name: &str,
) -> WebResult<Option<&'a serde_json::Map<String, Value>>> {
    if !value.is_object() {
        return Err(blocked(
            "Preview package policy blocked workspace: package.json must be an object.",
        ));
    }
    match value.get(name) {
        None => Ok(None),
        Some(Value::Object(map)) => {
            for (k, v) in map {
                if !v.is_string() {
                    return Err(blocked(format!("Preview package policy blocked workspace: package.json {name}.{k} must be a string.")));
                }
            }
            Ok(Some(map))
        }
        _ => Err(blocked(format!(
            "Preview package policy blocked workspace: package.json {name} must be an object."
        ))),
    }
}
pub fn inspect_package(value: &Value) -> WebResult<PackagePolicy> {
    let scripts = record(value, "scripts")?;
    let script = |name: &str| {
        scripts
            .and_then(|s| s.get(name))
            .and_then(Value::as_str)
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let dev = script("dev");
    let start = script("start");
    let recognize = |s: &str| match s {
        "next dev" => Kind::Next,
        "vite"
        | "vite --host 127.0.0.1"
        | "vite --host=127.0.0.1"
        | "vite --host localhost"
        | "vite --host=localhost" => Kind::Vite,
        "ng serve" => Kind::Angular,
        _ => Kind::None,
    };
    let mut kind = recognize(&dev);
    let mut chosen = dev.clone();
    let preview_like = Regex::new(r"(?i)^(?:next\s+dev\b|vite\b|ng\s+serve\b)").unwrap();
    if kind == Kind::None && preview_like.is_match(&dev) {
        return Err(unsupported("dev"));
    }
    if kind == Kind::None {
        if start == "ng serve" {
            kind = Kind::Angular;
            chosen = start.clone()
        } else if preview_like.is_match(&start) {
            return Err(unsupported("start"));
        }
    }
    let fields = if kind == Kind::Next {
        vec![
            "bundleDependencies",
            "bundledDependencies",
            "npmConfig",
            "overrides",
            "pnpm",
            "publishConfig",
            "resolutions",
            "workspaces",
        ]
    } else {
        vec![
            "bundleDependencies",
            "bundledDependencies",
            "npmConfig",
            "publishConfig",
        ]
    };
    let present: Vec<_> = value
        .as_object()
        .unwrap()
        .keys()
        .filter(|k| fields.contains(&k.as_str()))
        .cloned()
        .collect();
    if !present.is_empty() {
        return Err(blocked(format!(
            "Preview package policy blocked workspace package manager fields: {}.",
            present.join(", ")
        )));
    }
    let forbidden = [
        "preinstall",
        "install",
        "postinstall",
        "predev",
        "postdev",
        "prestart",
        "poststart",
        "prepack",
        "postpack",
    ];
    let found: Vec<_> = forbidden
        .iter()
        .filter(|name| !script(name).is_empty())
        .copied()
        .collect();
    if !found.is_empty() {
        return Err(blocked(format!(
            "Preview package policy blocked workspace lifecycle scripts: {}.",
            found.join(", ")
        )));
    }
    let package_name =
        Regex::new(r"(?i)^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$").unwrap();
    let strict = Regex::new(r"^[\^~]?(?:\d+|\d+\.\d+|\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$").unwrap();
    let remote = Regex::new(
        r"(?i)^(?:github:|git(?:\+|:)|https?:|ssh:|file:)|^[a-z0-9_.-]+/[a-z0-9_.-]+(?:#.*)?$",
    )
    .unwrap();
    for label in [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    ] {
        if let Some(deps) = record(value, label)? {
            if kind == Kind::Next {
                let allowed = match label {
                    "dependencies" => vec!["next", "react", "react-dom"],
                    "devDependencies" => vec![
                        "@types/node",
                        "@types/react",
                        "@types/react-dom",
                        "typescript",
                    ],
                    _ => vec![],
                };
                let disallowed: Vec<_> = deps
                    .keys()
                    .filter(|k| !allowed.contains(&k.as_str()))
                    .cloned()
                    .collect();
                if !disallowed.is_empty() {
                    return Err(blocked(format!(
                        "Preview package policy blocked workspace {label}: {}.",
                        disallowed.join(", ")
                    )));
                }
            }
            for (name, version) in deps {
                if !package_name.is_match(name) {
                    return Err(blocked(format!("Preview package policy blocked workspace {label}.{name}: only npm registry package names are allowed.")));
                }
                let v = version.as_str().unwrap().trim();
                let valid = if kind == Kind::Next {
                    strict.is_match(v)
                } else {
                    !v.is_empty() && !remote.is_match(v)
                };
                if !valid {
                    return Err(blocked(format!(
                        "Preview package policy blocked workspace {label}.{name} version: {}.",
                        if kind == Kind::Next {
                            "only pinned, caret, or tilde registry semver is allowed"
                        } else {
                            "remote git, http, ssh, and file dependency specifiers are not allowed"
                        }
                    )));
                }
            }
        }
    }
    Ok(PackagePolicy {
        kind,
        script: chosen,
        isolated: isolated(value)?,
    })
}
pub(crate) fn isolated(package: &Value) -> WebResult<bool> {
    match package.pointer("/codevalanche/isolatedPreview") {
        Some(Value::Bool(value)) => Ok(*value),
        None => Ok(false),
        Some(_) => Err(blocked("package.json codevalanche.isolatedPreview must be a boolean.")),
    }
}
fn unsupported(name: &str) -> ProjectsError {
    blocked(format!("Preview package policy blocked workspace: package.json scripts.{name} must be exactly `next dev`, `vite`, `vite --host 127.0.0.1`, or `ng serve`."))
}
pub fn inspect_root(root: &Path) -> WebResult<PackagePolicy> {
    let mut present = vec![];
    for file in [
        ".npmrc",
        ".pnpmfile.cjs",
        ".pnpmfile.js",
        ".yarnrc",
        ".yarnrc.yml",
        "npm-shrinkwrap.json",
    ] {
        let path = root.join(file);
        if std::fs::symlink_metadata(path).is_ok() {
            present.push(file)
        }
    }
    if !present.is_empty() {
        present.sort();
        return Err(blocked(format!(
            "Preview package policy blocked workspace package manager files: {}.",
            present.join(", ")
        )));
    }
    match read_text(root, "package.json", 1024 * 1024)? {
        Some(source) => inspect_package(
            &serde_json::from_str(source.trim_start_matches('\u{feff}')).map_err(|_| {
                blocked("Preview package policy blocked workspace: package.json is not valid JSON.")
            })?,
        ),
        None => Ok(PackagePolicy {
            kind: Kind::None,
            script: String::new(),
            isolated: false,
        }),
    }
}
pub fn read_text(root: &Path, relative: &str, max: u64) -> WebResult<Option<String>> {
    let path = codevalanche_projects::fs::checked_path(root, relative, false)?;
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(meta) => {
            if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > max {
                return Err(blocked(format!("Preview package policy blocked workspace: {relative} must be a real bounded file.")));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() > 1 {
                    return Err(blocked(format!(
                        "Preview package policy blocked workspace: {relative} must be a real file."
                    )));
                }
            }
            read_document(&path, relative, max).map(Some)
        }
    }
}
fn read_document(path: &Path, relative: &str, max: u64) -> WebResult<String> {
    use std::io::Read;
    // A package file can grow between symlink_metadata and the final read.
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        return Err(blocked(format!("Preview package policy blocked workspace: {relative} must be a real bounded file.")));
    }
    Ok(String::from_utf8(bytes)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?)
}

#[test]
fn preview_budget_rechecks_the_document_after_the_path_size_check() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("package.json");
    std::fs::write(&path, "1234").unwrap();
    let limit = path.metadata().unwrap().len();
    assert_eq!(read_text(dir.path(), "package.json", limit).unwrap().as_deref(), Some("1234"));
    std::fs::write(&path, "12345").unwrap();
    assert!(read_document(&path, "package.json", limit).is_err());
}

pub fn spawn_env(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let allowed = [
        "PATH",
        "HOME",
        "COMSPEC",
        "PATHEXT",
        "NODEFAULTCURRENTDIRECTORYINEXEPATH",
        "NODE_ENV",
        "PORT",
        "HOSTNAME",
        "VITE_APP_API_URL",
        "VITE_APP_ENABLE_API_MOCKING",
    ];
    source
        .iter()
        .filter(|(k, _)| {
            allowed.contains(&k.to_ascii_uppercase().as_str())
                || cfg!(windows)
                    && matches!(k.to_ascii_uppercase().as_str(), "SYSTEMROOT" | "WINDIR")
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}
pub fn preview_approval(value: &Value, id: &str) -> bool {
    value.is_object()
        && value["kind"] == "codevalanche-studio-preview-start-approval:v2"
        && value["verified"] == true
        && value["workspaceId"] == id
        && value["category"] == "browser_preview"
        && value["source"] == "user_approved_once"
}
pub fn line_limit(value: Option<&str>) -> usize {
    let source = value
        .filter(|s| s.len() <= 16 && !s.is_empty())
        .unwrap_or("120")
        .trim();
    let v = if source.is_empty() {
        0.0
    } else if let Some(s) = source
        .strip_prefix("0x")
        .or_else(|| source.strip_prefix("0X"))
    {
        u64::from_str_radix(s, 16)
            .map(|n| n as f64)
            .unwrap_or(120.0)
    } else if let Some(s) = source
        .strip_prefix("0b")
        .or_else(|| source.strip_prefix("0B"))
    {
        u64::from_str_radix(s, 2).map(|n| n as f64).unwrap_or(120.0)
    } else if let Some(s) = source
        .strip_prefix("0o")
        .or_else(|| source.strip_prefix("0O"))
    {
        u64::from_str_radix(s, 8).map(|n| n as f64).unwrap_or(120.0)
    } else {
        source.parse::<f64>().unwrap_or(120.0)
    };
    if v.is_finite() {
        v.trunc().clamp(10.0, 400.0) as usize
    } else {
        120
    }
}
pub fn environment<'a>(source: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    source.get(name).map(String::as_str).or_else(|| {
        if cfg!(windows) {
            source
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        } else {
            None
        }
    })
}
pub fn parse_int(value: &str) -> Option<f64> {
    let value = value.trim_start();
    let sign = if value.starts_with('-') { -1.0 } else { 1.0 };
    let digits = if value.starts_with(['+', '-']) {
        &value[1..]
    } else {
        value
    };
    let end = digits
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(digits.len());
    if end == 0 {
        return None;
    }
    digits[..end]
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| v * sign)
}
pub fn redact(value: &str) -> String {
    let assignment = Regex::new(
        r#"(?i)(?-u:\b)((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)[^\s"',;]+"#,
    )
    .unwrap();
    let value = assignment.replace_all(value, "${1}[REDACTED]");
    let Ok(vendor) = Regex::new(codevalanche_redaction::PREVIEW_VENDOR_PATTERN) else {
        return "[REDACTED]".into();
    };
    let value = vendor.replace_all(&value, "[REDACTED]");
    // Every other vendor shape (github_pat_, xox*, AKIA, glpat-, ...) from the
    // one shared list.
    codevalanche_redaction::mask(&value)
}
pub fn local_url(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.username().is_empty()
            && u.password().is_none()
            && matches!(
                u.host_str(),
                Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
            )
    })
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn every_shared_shape_is_masked() {
        for token in tokens() {
            assert_eq!(redact(&format!("push {token} now")), "push [REDACTED] now");
        }
    }
}
