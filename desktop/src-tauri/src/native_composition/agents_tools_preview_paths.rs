//! Lexical preview paths shared by static assets, project discovery and root matching.
use std::path::{Component, Path, PathBuf};

/// `resolveStaticAssetPath` for a local reference.
pub(super) fn asset_path(root: &Path, reference: &str) -> PathBuf {
    let without_query = reference.split(['?', '#']).next().unwrap_or("");
    let Some(decoded) = decode_component(without_query) else {
        return root.join("__invalid_static_asset_reference__");
    };
    let resolved = normalize(&root.join(decoded.trim_start_matches('/')));
    if inside(&resolved, &normalize(root)) {
        resolved
    } else {
        root.join("__escaped_static_asset_reference__")
    }
}

/// `decodeURIComponent`, `None` where it throws.
fn decode_component(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = input.get(i + 1..i + 3)?;
            out.push(
                u8::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?,
            );
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `path.resolve` for an absolute path: lexical `.`/`..` removal.
pub(super) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !matches!(
                    out.components().next_back(),
                    Some(Component::RootDir | Component::Prefix(_)) | None
                ) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}
pub(super) fn inside(candidate: &Path, root: &Path) -> bool {
    candidate.starts_with(root)
}
