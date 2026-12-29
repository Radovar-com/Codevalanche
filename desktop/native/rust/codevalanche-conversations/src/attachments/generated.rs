use super::{disk, response_headers, Asset};
use crate::{
    http::{Request, Response},
    routes::GENERATED_UPLOAD_BYTES,
    Context, Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};
const MAX: usize = 16 * 1024 * 1024;
const IMAGE_ID_LENGTH: usize = 64;
fn not_found() -> Error {
    Error::new(
        404,
        "generated_image_not_found",
        "That image is not available.",
    )
}
fn sniff(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("image/jpeg", "jpg"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("image/webp", "webp"))
    } else {
        None
    }
}
fn ensure(root: &Path) -> Result<()> {
    let mut ancestor = root;
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or_else(not_found)?
    }
    codevalanche_projects::fs::assert_physical_directory(ancestor)?;
    fs::create_dir_all(root)?;
    codevalanche_projects::fs::assert_physical_directory(root)
}
pub fn store_generated(root: &Path, source: &str) -> Result<Value> {
    if !root.is_absolute() {
        return Err(not_found());
    }
    let compact = source
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>();
    if compact.len() > MAX.div_ceil(3) * 4 {
        return Err(Error::new(
            413,
            "generated_image_too_large",
            "That image is too large to preview.",
        ));
    }
    let bytes = STANDARD.decode(compact).map_err(|_| not_found())?;
    if bytes.is_empty() {
        return Err(not_found());
    }
    if bytes.len() > MAX {
        return Err(Error::new(
            413,
            "generated_image_too_large",
            "That image is too large to preview.",
        ));
    }
    let (mime, ext) = sniff(&bytes).ok_or_else(not_found)?;
    let id = keep(root, &bytes, ext)?;
    Ok(json!({"id":id,"mimeType":mime,"sizeBytes":bytes.len(),"sha256":id}))
}
fn keep(root: &Path, bytes: &[u8], ext: &str) -> Result<String> {
    let id = format!("{:x}", Sha256::digest(bytes));
    ensure(root)?;
    disk::with_ledger_lock(root, &format!(".generated-image-{id}"), || {
        disk::write(root, &format!("{id}.{ext}"), bytes)?;
        Ok(())
    })?;
    Ok(id)
}
#[derive(serde::Serialize)]
#[serde(untagged)]
enum PickReply {
    Saved { ok: bool, id: String },
    Rejected { ok: bool },
    Failed { ok: bool, reason: &'static str },
}

/// POST `chat-attachments/generated`, user-picked visual assets (Node
/// 17ddd0228): withSession resolves the workspace first, then the declared and
/// the read length, then the store's verdict.
pub fn pick(ctx: &Context, wid: &str, request: &Request<'_>) -> Result<Response> {
    ctx.workspace(wid, "workspace.edit")?;
    let declared = request
        .header("content-length")
        .map_or(Some(0.0), |v| v.trim().parse::<f64>().ok());
    if declared.is_some_and(|n| n > GENERATED_UPLOAD_BYTES as f64)
        || request.body.len() > GENERATED_UPLOAD_BYTES
    {
        return Response::json(413, &PickReply::Rejected { ok: false });
    }
    if request.body.is_empty() {
        return Response::json(400, &PickReply::Rejected { ok: false });
    }
    let root = ctx.projects.profile_dir.join("generated-images");
    match store_uploaded(&root, request.body) {
        Ok(id) => Response::json(200, &PickReply::Saved { ok: true, id }).map(Response::no_store),
        Err(reason) => Response::json(400, &PickReply::Failed { ok: false, reason }),
    }
}
/// The bytes Node's POST hands `storeCodevalancheGeneratedImageSync` (user-picked
/// visual assets, `chat-attachments/generated` POST, 17ddd0228). The route bounds
/// them at 5 000 000 bytes, so the store's own `too_large`/`unreadable` answers
/// cannot be reached; the reasons left are the ones Node can return.
pub fn store_uploaded(root: &Path, bytes: &[u8]) -> std::result::Result<String, &'static str> {
    if !root.is_absolute() {
        return Err("not_configured");
    }
    let (_, ext) = sniff(bytes).ok_or("unsupported_type")?;
    keep(root, bytes, ext).map_err(|_| "write_failed")
}
pub fn read_generated(
    ctx: &Context,
    wid: &str,
    id: &str,
    root: &Path,
    dest: Option<&str>,
) -> Result<Asset> {
    // The session may read the workspace named in the URL. The picture itself is
    // addressed by its hash alone: no workspace owns it, so it shows from every project.
    ctx.workspace(wid, "workspace.read")?;
    if id.len() != IMAGE_ID_LENGTH
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(Error::new(
            400,
            "generated_image_id_refused",
            "That is not a generated image id.",
        ));
    }
    if !root.is_absolute() || !root.is_dir() {
        return Err(not_found());
    }
    codevalanche_projects::fs::assert_physical_directory(root).map_err(|_| not_found())?;
    for (mime, ext) in [
        ("image/png", "png"),
        ("image/jpeg", "jpg"),
        ("image/webp", "webp"),
    ] {
        let filename = format!("{id}.{ext}");
        let path = disk::path(root, &filename, false).map_err(|_| not_found())?;
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(not_found()),
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err(not_found());
        }
        if meta.len() > MAX as u64 {
            return Err(too_large());
        }
        let bytes = fs::read(&path).map_err(|_| not_found())?;
        if bytes.len() > MAX {
            return Err(too_large());
        }
        if sniff(&bytes).map(|(m, _)| m) != Some(mime) || format!("{:x}", Sha256::digest(&bytes)) != id
        {
            return Err(not_found());
        }
        let name = format!("generated-image-{}.{ext}", &id[..12]);
        return Ok(Asset {
            headers: response_headers(
                &name,
                mime,
                bytes.len(),
                "private, max-age=31536000, immutable",
                dest,
            ),
            bytes,
        });
    }
    Err(not_found())
}
fn too_large() -> Error {
    Error::new(
        413,
        "generated_image_too_large",
        "That image is too large to preview.",
    )
}
