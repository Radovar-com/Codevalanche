use super::{disk, response_headers, Asset, AssetStatus};
use crate::{Context, Error, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
const MAX: usize = 16 * 1024 * 1024;
/// COR-media (1.1.78.6): a produced video or sound is played by the
/// webview's own `<video>`/`<audio>`, which asks for byte ranges. A media
/// file may be larger than a document preview; each answer still carries at
/// most `MEDIA_CHUNK` bytes, so memory stays bounded.
const MEDIA_MAX: u64 = 2 * 1024 * 1024 * 1024;
const MEDIA_CHUNK: u64 = 8 * 1024 * 1024;
fn refused(message: &str) -> Error {
    Error::new(400, "produced_attachment_path_refused", message)
}
fn mime(path: &str) -> Option<&'static str> {
    Some(
        match path
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_lowercase()
            .as_str()
        {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "pdf" => "application/pdf",
            "txt" | "csv" => "text/plain",
            "md" | "markdown" => "text/markdown",
            "json" => "application/json",
            // COR-media (1.1.78.6): real media types the webview plays.
            "webm" => "video/webm",
            "mp4" | "m4v" => "video/mp4",
            "mov" => "video/quicktime",
            "ogv" => "video/ogg",
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "wav" => "audio/wav",
            "ogg" | "oga" => "audio/ogg",
            "opus" => "audio/ogg",
            "flac" => "audio/flac",
            _ => return None,
        },
    )
}
fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.encode_utf16().count() <= 4096
        && !path.chars().any(|c| c < '\u{20}')
        && !path.starts_with(['/', '\\'])
        && !path.as_bytes().get(1).is_some_and(|b| *b == b':')
        && !path
            .replace('\\', "/")
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..")
}
fn is_media(mime: &str) -> bool {
    mime.starts_with("video/") || mime.starts_with("audio/")
}
/// A single `bytes=` range against a file of `len` bytes, as inclusive
/// `(start, end)`, capped to `MEDIA_CHUNK`. `Err(())` when unsatisfiable;
/// `Ok(None)` when absent or not a single byte range (the whole file then).
pub fn parse_range(header: Option<&str>, len: u64) -> std::result::Result<Option<(u64, u64)>, ()> {
    let Some(spec) = header.map(str::trim).and_then(|h| h.strip_prefix("bytes=")) else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((a, b)) = spec.trim().split_once('-') else {
        return Ok(None);
    };
    let (a, b) = (a.trim(), b.trim());
    let (start, end) = if a.is_empty() {
        let Ok(suffix) = b.parse::<u64>() else { return Ok(None) };
        if suffix == 0 || len == 0 {
            return Err(());
        }
        (len.saturating_sub(suffix), len - 1)
    } else {
        let Ok(start) = a.parse::<u64>() else { return Ok(None) };
        let end = if b.is_empty() {
            len.saturating_sub(1)
        } else {
            match b.parse::<u64>() {
                Ok(end) => end.min(len.saturating_sub(1)),
                Err(_) => return Ok(None),
            }
        };
        if start >= len || end < start {
            return Err(());
        }
        (start, end)
    };
    Ok(Some((start, end.min(start + MEDIA_CHUNK - 1))))
}
struct Checked {
    path: std::path::PathBuf,
    mime: &'static str,
    len: u64,
    name: String,
}
/// `conversation`: the file is the one in that agent's copy, when it has one.
fn check(ctx: &Context, wid: &str, requested: &str, conversation: Option<&str>) -> Result<Checked> {
    let workspace = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, ctx.workspace(wid, "workspace.read")?, conversation);
    let relative = requested.trim();
    if relative.is_empty() {
        return Err(Error::new(400, "", "path is required"));
    }
    if !safe(relative) {
        return Err(refused("That path is not a workspace-relative file."));
    }
    if codevalanche_projects::files::is_protected_path(relative) {
        return Err(Error::new(
            403,
            "protected_workspace_path",
            "Secret, credential, and internal workspace state files cannot be previewed.",
        ));
    }
    let mime = mime(relative).ok_or_else(|| {
        Error::new(
            415,
            "produced_attachment_type_unsupported",
            "That file type cannot be previewed.",
        )
    })?;
    let root = ctx.projects.root(&workspace)?;
    let path =
        disk::path(&root, relative, false).map_err(|_| refused("That path leaves the project."))?;
    let metadata = fs::symlink_metadata(&path).map_err(|_| {
        Error::new(
            404,
            "produced_attachment_not_found",
            "That file is no longer in the project.",
        )
    })?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(refused("That path is not a plain file."));
    }
    let limit = if is_media(mime) { MEDIA_MAX } else { MAX as u64 };
    if metadata.len() > limit {
        return Err(too_large());
    }
    let normalized = relative.replace('\\', "/");
    let name = normalized.rsplit('/').next().unwrap_or("").to_owned();
    Ok(Checked { path, mime, len: metadata.len(), name })
}
fn too_large() -> Error {
    Error::new(
        413,
        "produced_attachment_too_large",
        "That file is too large to preview.",
    )
}
pub fn read_produced(
    ctx: &Context,
    wid: &str,
    requested: &str,
    dest: Option<&str>,
) -> Result<Asset> {
    read_produced_range(ctx, wid, requested, None, dest, None).map(|(_, asset)| asset)
}
/// The produced file, or -- for video and audio -- the byte range the player
/// asked for (`206` with `Content-Range`; `416` when unsatisfiable). Media
/// answers always say `Accept-Ranges: bytes` so the player can seek.
pub fn read_produced_range(
    ctx: &Context,
    wid: &str,
    requested: &str,
    conversation: Option<&str>,
    dest: Option<&str>,
    range: Option<&str>,
) -> Result<(AssetStatus, Asset)> {
    let checked = check(ctx, wid, requested, conversation)?;
    if !is_media(checked.mime) {
        let bytes = fs::read(&checked.path)?;
        if bytes.len() > MAX {
            return Err(too_large());
        }
        return Ok((AssetStatus::Complete, Asset {
            headers: response_headers(&checked.name, checked.mime, bytes.len(), "private, no-store", dest),
            bytes,
        }));
    }
    let len = checked.len;
    let slice = parse_range(range, len).map_err(|_| {
        Error::new(416, "produced_attachment_range_unsatisfiable", "That part of the file does not exist.")
    })?;
    let (status, start, end) = match slice {
        Some((start, end)) => (AssetStatus::Partial, start, end),
        // No range: the whole file, as long as one answer may carry it.
        None if len <= MAX as u64 => (AssetStatus::Complete, 0, len.saturating_sub(1)),
        None => (AssetStatus::Partial, 0, MEDIA_CHUNK.min(len) - 1),
    };
    let count = if len == 0 { 0 } else { end - start + 1 };
    let mut file = fs::File::open(&checked.path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::with_capacity(count as usize);
    file.take(count).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != count {
        return Err(Error::new(409, "produced_attachment_changed", "That file changed while it was read."));
    }
    let mut headers = response_headers(&checked.name, checked.mime, bytes.len(), "private, no-store", dest);
    headers.insert("Accept-Ranges".into(), "bytes".into());
    if status == AssetStatus::Partial {
        headers.insert("Content-Range".into(), format!("bytes {start}-{end}/{len}"));
    }
    Ok((status, Asset { headers, bytes }))
}
pub fn produced_summaries(
    ctx: &Context,
    wid: &str,
    run: &str,
    paths: &[String],
) -> Result<Vec<Value>> {
    ctx.workspace(wid, "workspace.read")?;
    let mut result = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for path in paths {
        if result.len() >= super::MAX_COUNT {
            break;
        }
        let path = path.trim().replace('\\', "/");
        if !seen.insert(path.clone()) {
            continue;
        }
        let Ok(checked) = check(ctx, wid, &path, None) else {
            continue;
        };
        let mime = &checked.mime.to_owned();
        let name = path.rsplit('/').next().unwrap_or("");
        let units = name.encode_utf16().collect::<Vec<_>>();
        let name = if units.len() > 240 {
            let ext = name
                .rsplit_once('.')
                .map(|(_, e)| format!(".{e}"))
                .unwrap_or_default();
            let ext = ext.chars().take(16).collect::<String>();
            format!(
                "{}…{}",
                String::from_utf16_lossy(&units[..240 - ext.encode_utf16().count() - 1]),
                ext
            )
        } else {
            name.to_owned()
        };
        let readable = format!("produced:{run}:{path}");
        let id = if readable.encode_utf16().count() <= 160 {
            readable
        } else {
            let mut hash = Sha256::new();
            hash.update(run);
            hash.update(b"\0");
            hash.update(&path);
            format!("produced:{:x}", hash.finalize())
        };
        let kind =
            if ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(&mime.as_str()) {
                "image"
            } else {
                "document"
            };
        result.push(json!({"id":id,"fileName":name,"mimeType":mime,"sizeBytes":checked.len,"kind":kind,"origin":"agent","sourcePath":path}));
    }
    Ok(result)
}

#[cfg(test)]
#[path = "produced_tests.rs"]
mod tests;
