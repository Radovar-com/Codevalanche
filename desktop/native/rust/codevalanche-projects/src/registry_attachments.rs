//! Creation-time evidence, stored in the existing chat attachment index without conversation state.
use super::*;
use base64::{
    engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD},
    Engine,
};
fn invalid(message: &str) -> ProjectsError {
    error(400, "invalid_attachment", message)
}
pub(super) fn extensions(mime: &str) -> Option<&'static [&'static str]> {
    Some(match mime {
        "image/png" => &["png"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/webp" => &["webp"],
        "application/pdf" => &["pdf"],
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => &["docx"],
        "image/svg+xml" | "application/svg+xml" => &["svg"],
        "text/plain" => &[
            "txt", "yaml", "yml", "xml", "csv", "log", "ts", "tsx", "js", "jsx", "mjs", "cjs",
            "py", "css", "html", "sql", "toml",
        ],
        "text/markdown" | "text/x-markdown" | "application/markdown" => &["md", "markdown"],
        "application/json" => &["json"],
        _ => return None,
    })
}
pub(super) fn integrity(name: &str, mime: &str, bytes: &[u8]) -> ProjectsResult<()> {
    let accepted = extensions(mime).ok_or_else(|| {
        invalid(&format!(
            "Attachment \"{name}\": type {mime} has no accepted file extension."
        ))
    })?;
    if let Some((_, ext)) = name.rsplit_once('.').filter(|(_, ext)| !ext.is_empty()) {
        let ext = ext.to_lowercase();
        if !accepted.contains(&ext.as_str()) {
            return Err(error(
                400,
                "attachment_mime_extension_mismatch",
                &format!(
                    "Attachment \"{name}\": extension .{ext} does not match the declared type {mime}. Expected {}.",
                    accepted
                        .iter()
                        .map(|x| format!(".{x}"))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ));
        }
    }
    let signature = match mime {
        "image/png" => bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "image/jpeg" => bytes.starts_with(&[255, 216, 255]),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "application/pdf" => bytes.starts_with(b"%PDF-"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            [b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"]
                .iter()
                .any(|sig| bytes.starts_with(*sig))
        }
        _ => true,
    };
    if !signature {
        return Err(invalid(&format!(
            "Attachment \"{name}\": contents are not a valid {mime} file. Upload the original file rather than a renamed copy."
        )));
    }
    Ok(())
}
pub(super) fn decode(value: &str) -> ProjectsResult<Vec<u8>> {
    let value = value.trim();
    let value = if value.starts_with("data:") {
        value.split_once(',').map(|(_, b)| b).unwrap_or(value)
    } else {
        value
    };
    let compact = value
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>();
    if compact.is_empty() {
        return Err(invalid("Attachment content cannot be empty."));
    }
    if compact.len() % 4 != 0
        || !regex::Regex::new(r"^[A-Za-z0-9+/]+={0,2}$")
            .unwrap()
            .is_match(&compact)
    {
        return Err(invalid("Attachment content must be valid base64."));
    }
    GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
    )
    .decode(compact)
    .map_err(|_| invalid("Attachment content must be valid base64."))
}
pub fn validate(s: &Value) -> ProjectsResult<()> {
    if !s.is_object()
        || s.as_object().unwrap().len() != 3
        || text(s, "fileName").trim().is_empty()
        || text(s, "fileName").trim().chars().count() > 240
        || text(s, "mimeType").trim().is_empty()
        || text(s, "mimeType").trim().chars().count() > 160
        || text(s, "contentBase64").is_empty()
        || text(s, "contentBase64").len() > 13_981_016
    {
        return Err(error(
            400,
            "invalid_workspace_request",
            "Invalid workspace request",
        ));
    }
    let bytes = decode(text(s, "contentBase64"))?;
    if bytes.is_empty() {
        return Err(invalid("Attachment content cannot be empty."));
    }
    if bytes.len() > 10 * 1024 * 1024 {
        return Err(invalid("Attachment is too large. Keep files under 10 MB."));
    }
    integrity(
        text(s, "fileName").trim(),
        text(s, "mimeType").trim(),
        &bytes,
    )
}
pub fn ensure(ctx: &ProjectsContext, m: &Value, s: Option<&Value>) -> ProjectsResult<()> {
    let root = metadata_root(ctx, m)?;
    let index_path = metadata_file(&root, "chat-attachments/index.json", true)?;
    let mut index = if index_path.exists() {
        disk::read_json(&index_path)?
    } else {
        json!({"version":1,"workspaceId":m["id"],"attachments":[],"updatedAt":ctx.timestamp()?})
    };
    if index["workspaceId"] != m["id"] || !index["attachments"].is_array() {
        return Err(error(
            500,
            "invalid_attachment_index",
            "Invalid workspace attachment index.",
        ));
    }
    let batch = format!("cab_start_{}", text(m, "id"));
    let exists = index["attachments"]
        .as_array()
        .unwrap()
        .iter()
        .any(|a| a["batchId"] == batch && a["consumedAt"].is_null());
    if exists {
        return Ok(());
    }
    let Some(s) = s else {
        if !text(m, "imageReference").is_empty() {
            return Err(error(
                409,
                "start_screenshot_required",
                &format!(
                    "Reattach {} to finish starting this project.",
                    text(m, "imageReference")
                ),
            ));
        }
        return Ok(());
    };
    validate(s)?;
    let file = text(s, "fileName").trim().replace('\\', "/");
    let file = file.rsplit('/').next().unwrap_or("");
    if file.is_empty() || file == "." || file == ".." {
        return Err(invalid("Attachment file name is required."));
    }
    let mime = text(s, "mimeType")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let bytes = decode(text(s, "contentBase64"))?;
    let id = format!("cwaa_{}", uuid::Uuid::new_v4());
    let safe = regex::Regex::new(r"[^a-z0-9._-]+")
        .unwrap()
        .replace_all(&file.to_lowercase(), "-")
        .trim_matches('-')
        .chars()
        .take(120)
        .collect::<String>();
    let safe = if safe.is_empty() {
        "image".into()
    } else {
        safe
    };
    let relative = format!(".creator/chat-attachments/{batch}/{id}-{safe}.b64");
    let attachment = json!({"id":id,"batchId":batch,"runId":null,"fileName":file,"mimeType":mime,"sizeBytes":bytes.len(),"assetRelativePath":relative,"kind":if mime.starts_with("image/")&&!mime.contains("svg"){"image"}else{"document"},"createdAt":ctx.timestamp()?,"consumedAt":null});
    let payload = format!("{}\n", STANDARD.encode(bytes));
    disk::write_atomic(
        &disk::checked_path(&root, &relative, true)?,
        payload.as_bytes(),
    )?;
    index["attachments"]
        .as_array_mut()
        .unwrap()
        .push(attachment);
    index["updatedAt"] = json!(ctx.timestamp()?);
    disk::write_json(&index_path, &index)
}
