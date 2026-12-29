//! Complete read-only Settings > About notices owner. The HTTP session gate
//! remains in the server; candidate selection, regular-file check and disk read
//! happen here. Failed candidates are skipped in the original order.
use std::fs;
use std::path::{Component, Path, PathBuf};

use codevalanche_native_protocol::bulk::base64_encode;
use serde_json::{json, Value};

const FILE_NAME: &str = "THIRD-PARTY-NOTICES.txt";
pub const MAX_BYTES: u64 = 32 * 1024 * 1024;

pub fn read(cwd: &Path, packaged_resources_path: Option<&str>) -> Value {
    for candidate in candidates(cwd, packaged_resources_path) {
        let Ok(metadata) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        // lstat parity: reject a final symlink, directory or special file.
        // Existing regular hardlinks and linked parent directories stay valid.
        if !metadata.is_file() || metadata.len() > MAX_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&candidate) else {
            continue;
        };
        return json!({ "status": 200, "bodyBase64": base64_encode(&bytes) });
    }
    json!({ "status": 404, "error": "third_party_notices_unavailable" })
}

fn candidates(cwd: &Path, resources: Option<&str>) -> Vec<PathBuf> {
    if let Some(resources) = resources.map(js_trim).filter(|value| !value.is_empty()) {
        return vec![resolve_candidate(cwd, &join_dirname(resources))];
    }
    vec![
        normalize(&cwd.join("desktop/src-tauri/build-info").join(FILE_NAME)),
        normalize(
            &cwd.join("../../desktop/src-tauri/build-info")
                .join(FILE_NAME),
        ),
    ]
}

fn is_separator(character: char) -> bool {
    character == '/' || (cfg!(windows) && character == '\\')
}

fn join_dirname(resources: &str) -> PathBuf {
    let path = Path::new(resources);
    // Path::parent discards a final `.` component before finding its parent;
    // Node dirname removes the syntactic final segment, so `installed/.`
    // names `installed/THIRD-PARTY-NOTICES.txt`.
    let last = resources
        .trim_end_matches(is_separator)
        .rsplit(is_separator)
        .next();
    let parent = if last == Some(".") {
        path
    } else {
        path.parent().unwrap_or_else(|| {
            if path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_))) {
                path
            } else {
                Path::new(".")
            }
        })
    };
    #[cfg(windows)]
    {
        let mut components = parent.components();
        if matches!(components.next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
            && components.next().is_none()
        {
            // Node win32.join('C:', name) inserts a root separator; Rust's
            // PathBuf::join would retain a drive-relative path instead.
            let mut root = parent.as_os_str().to_os_string();
            root.push("\\");
            return normalize(&PathBuf::from(root).join(FILE_NAME));
        }
    }
    normalize(&parent.join(FILE_NAME))
}

fn resolve_candidate(cwd: &Path, candidate: &Path) -> PathBuf {
    if candidate.is_absolute() {
        return candidate.to_path_buf();
    }
    #[cfg(windows)]
    {
        let mut components = candidate.components();
        if let Some(Component::Prefix(prefix)) = components.next() {
            if let std::path::Prefix::Disk(drive) = prefix.kind() {
                if matches!(cwd.components().next(), Some(Component::Prefix(cwd_prefix)) if matches!(cwd_prefix.kind(), std::path::Prefix::Disk(cwd_drive) if cwd_drive.eq_ignore_ascii_case(&drive)))
                {
                    return normalize(&cwd.join(components.as_path()));
                }
                // Preserve Windows' per-drive working-directory convention
                // when the named drive differs from the server's cwd drive.
                return normalize(
                    &std::path::absolute(candidate).unwrap_or_else(|_| candidate.to_path_buf()),
                );
            }
        }
    }
    normalize(&cwd.join(candidate))
}

// path.join/resolve normalize dots lexically before touching disk. In
// particular, `missing/../file` must not require `missing` to exist first.
fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(result.components().next_back(), Some(Component::Normal(_))) {
                    result.pop();
                } else if !result.has_root() {
                    result.push(component.as_os_str());
                }
            }
            _ => result.push(component.as_os_str()),
        }
    }
    result
}

// String.prototype.trim uses ECMAScript WhiteSpace/LineTerminator rather than
// Rust's Unicode White_Space: U+FEFF is included and U+0085 is excluded.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|character| {
        matches!(character,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
        '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_root_keeps_its_root() {
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        let cwd = if cfg!(windows) {
            "C:\\profile"
        } else {
            "/profile"
        };
        assert_eq!(
            candidates(Path::new(cwd), Some(root)),
            vec![Path::new(root).join(FILE_NAME)]
        );
    }

    #[test]
    fn syntactic_trailing_dot_is_dirname_input() {
        let cwd = if cfg!(windows) {
            "C:\\profile"
        } else {
            "/profile"
        };
        for resources in [
            "installed/.",
            "installed/./",
            "installed/..",
            "installed/resources",
        ] {
            assert_eq!(
                candidates(Path::new(cwd), Some(resources)),
                vec![Path::new(cwd).join("installed").join(FILE_NAME)],
                "{resources}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_prefix_join_matches_node_win32_join() {
        // Node path.win32.dirname('C:resources') === 'C:'; path.win32.join
        // adds the separator, yielding the drive root rather than C:filename.
        assert_eq!(
            candidates(Path::new("C:\\profile"), Some("C:resources")),
            vec![PathBuf::from(format!("C:\\{FILE_NAME}"))]
        );
    }
}
