//! #200: the picture a Codex `imageGeneration` item carries is kept ONCE, as a
//! file in the app's data folder (`<user data>/generated-images`), named by the
//! sha256 of its bytes. The hash is the whole address: no workspace owns a
//! picture, so it shows from every project that references it. The item
//! carries the reference instead of the base64 (`storeCodevalancheGeneratedImageSync`,
//! `workspaceProducedAttachments.ts`). Only PNG, JPEG and WebP, known by their
//! first bytes; at most 16 MiB. A picture that cannot be kept is a reason,
//! never a panic. Replayed against frozen answers of the removed TypeScript store.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const DIRECTORY: &str = "generated-images";
pub const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_BASE64_CHARS: usize = MAX_BYTES.div_ceil(3) * 4;

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `resolveCodevalancheGeneratedImageStoreRoot`: under the app's data folder
/// only (an absolute one); none, no store.
pub fn root(user_data_dir: Option<&str>) -> Option<PathBuf> {
    let dir = user_data_dir?.trim_matches(js_space);
    (!dir.is_empty() && Path::new(dir).is_absolute()).then(|| Path::new(dir).join(DIRECTORY))
}

/// The type the bytes themselves say.
pub fn sniff(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some(("image/png", ".png"))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("image/jpeg", ".jpg"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("image/webp", ".webp"))
    } else {
        None
    }
}

/// Node's `Buffer.from(text, "base64")` over text already proven to be
/// `[A-Za-z0-9+/]+={0,2}`: padding ignored, a lone trailing character and the
/// trailing bits dropped.
fn decode(text: &str) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let digits: Vec<u8> = text.bytes().filter(|c| *c != b'=').map(value).collect();
    let mut out = Vec::with_capacity(digits.len() * 3 / 4);
    for chunk in digits.chunks(4) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, d)| n | (u32::from(*d) << (18 - 6 * i)));
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..chunk.len().saturating_sub(1)]);
    }
    out
}

fn plain_file_size(path: &Path) -> Option<u64> {
    std::fs::symlink_metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len())
}

/// `storeCodevalancheGeneratedImageSync`: `Ok(ref)` with the reference the
/// item carries, or the reason (`not_configured`, `unreadable`, `too_large`,
/// `unsupported_type`, `write_failed`).
pub fn store(base64: &str, root: Option<&Path>) -> Result<Value, &'static str> {
    let Some(root) = root.filter(|r| r.is_absolute()) else { return Err("not_configured") };
    let trimmed = base64.trim_matches(js_space);
    let text = ["png", "jpeg", "webp"]
        .iter()
        .find_map(|kind| trimmed.strip_prefix(&format!("data:image/{kind};base64,")))
        .unwrap_or(trimmed);
    if text.encode_utf16().count() > MAX_BASE64_CHARS {
        return Err("too_large");
    }
    let body = text.trim_end_matches('=');
    let well_formed = !body.is_empty()
        && text.len() - body.len() <= 2
        && body.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/');
    if text.is_empty() || text.len() % 4 == 1 || !well_formed {
        return Err("unreadable");
    }
    let bytes = decode(text);
    if bytes.is_empty() {
        return Err("unreadable");
    }
    if bytes.len() > MAX_BYTES {
        return Err("too_large");
    }
    let Some((mime, extension)) = sniff(&bytes) else { return Err("unsupported_type") };
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let target = root.join(format!("{sha256}{extension}"));
    let written = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(root)?;
        // Named by its own hash: a plain file of the same size is this picture already.
        if plain_file_size(&target) != Some(bytes.len() as u64) {
            // The canonical door stages under a unique name, publishes whole and
            // removes its own stage when it fails.
            codevalanche_fs_journal::atomic::replace_file(&target, &bytes).map_err(std::io::Error::other)?;
        }
        Ok(())
    })();
    if written.is_err() {
        return Err("write_failed");
    }
    Ok(json!({"id":sha256,"mimeType":mime,"sizeBytes":bytes.len(),"sha256":sha256}))
}
