use super::{disk, index, invalid, row_bytes, summary, text, MAX_COUNT};
use crate::{Context, Error, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
#[derive(Debug)]
pub struct ResolvedAttachment {
    pub attachment: Value,
    pub bytes: Vec<u8>,
}
fn requested(body: &Value) -> Result<(Vec<String>, String, Option<String>)> {
    let mut ids = Vec::new();
    for id in body["attachmentIds"].as_array().into_iter().flatten() {
        let id = id
            .as_str()
            .ok_or_else(|| invalid("Attachment ids are invalid."))?;
        if !ids.iter().any(|s| s == id) {
            ids.push(id.to_owned())
        }
    }
    if ids.len() > MAX_COUNT {
        return Err(invalid("A chat prompt can include at most 12 attachments."));
    }
    let run = text(body, "runId").trim().to_owned();
    if !ids.is_empty() && run.is_empty() {
        return Err(invalid("Native attachment resolution requires a run id."));
    }
    let batch = text(body, "batchId").trim();
    let batch = if batch.is_empty() {
        None
    } else {
        if batch.len() > 96
            || !batch
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(invalid("Attachment batch id is invalid."));
        }
        Some(batch.into())
    };
    Ok((ids, run, batch))
}
fn selected(doc: &Value, ids: &[String], run: &str, batch: Option<&str>) -> Result<Vec<Value>> {
    let by_id = doc["attachments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| (text(v, "id"), v))
        .collect::<BTreeMap<_, _>>();
    ids.iter()
        .map(|id| {
            let row = by_id.get(id.as_str()).ok_or_else(|| {
                Error::new(
                    404,
                    "attachment_not_found",
                    format!("Chat attachment {id} was not found."),
                )
            })?;
            if batch.is_some_and(|b| row["batchId"] != b) {
                return Err(Error::new(
                    404,
                    "attachment_not_found",
                    format!("Chat attachment {id} does not belong to this prompt batch."),
                ));
            }
            if !row["runId"].is_null()
                && row["runId"] != run
                && batch.is_none_or(|b| row["batchId"] != b)
            {
                return Err(Error::new(
                    409,
                    "attachment_already_consumed",
                    format!("Chat attachment {id} was already submitted with another run."),
                ));
            }
            Ok((*row).clone())
        })
        .collect()
}
pub fn summaries_for_run(ctx: &Context, wid: &str, body: &Value) -> Result<Vec<Value>> {
    let root = ctx.creator_root(wid, "agent.run")?;
    let (ids, run, batch) = requested(body)?;
    if ids.is_empty() {
        return Ok(vec![]);
    }
    disk::with_ledger_lock(&root, super::INDEX, || {
        let rows = selected(&index(ctx, wid, &root)?, &ids, &run, batch.as_deref())?;
        super::check_restored(ctx, wid, &root, &rows)?;
        Ok(rows.iter().map(summary).collect())
    })
}
pub fn resolve_for_run(ctx: &Context, wid: &str, body: &Value) -> Result<Vec<ResolvedAttachment>> {
    let root = ctx.creator_root(wid, "agent.run")?;
    let (ids, run, batch) = requested(body)?;
    let expected = body.get("expectedAttachments").and_then(Value::as_array);
    let retain = body
        .get("retainForAcceptedSnapshot")
        .and_then(Value::as_str);
    if body.get("retainForAcceptedSnapshot").is_some()
        && (expected.is_none()
            || retain.is_none_or(|s| {
                s.len() != 64
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            }))
    {
        return Err(invalid(
            "Accepted snapshot retention requires exact material constraints.",
        ));
    }
    if ids.is_empty() {
        if expected.is_some_and(|e| !e.is_empty()) {
            return Err(invalid("Accepted attachments are missing."));
        }
        return Ok(vec![]);
    }
    disk::with_ledger_lock(&root, super::INDEX, || {
        let mut doc = index(ctx, wid, &root)?;
        let rows = selected(&doc, &ids, &run, batch.as_deref())?;
        super::check_restored(ctx, wid, &root, &rows)?;
        let mut resolved = Vec::new();
        for row in rows {
            let bytes = row_bytes(&root, &row)?;
            resolved.push(ResolvedAttachment {
                attachment: row,
                bytes,
            });
        }
        if let Some(expected) = expected {
            let by_id = expected
                .iter()
                .map(|v| (text(v, "id"), v))
                .collect::<BTreeMap<_, _>>();
            let matches = by_id.len() == expected.len()
                && resolved.len() == expected.len()
                && resolved.iter().all(|v| {
                    by_id.get(text(&v.attachment, "id")).is_some_and(|e| {
                        ["batchId", "fileName", "mimeType", "kind", "sizeBytes"]
                            .iter()
                            .all(|k| e[*k] == v.attachment[*k])
                            && e["sizeBytes"] == v.bytes.len()
                            && text(e, "sha256") == format!("{:x}", Sha256::digest(&v.bytes))
                    })
                });
            if !matches {
                return Err(invalid("Accepted attachment material changed."));
            }
        }
        let consume = body.get("consume") != Some(&Value::Bool(false));
        if consume || retain.is_some() {
            let now = ctx.now()?;
            let ids = ids.iter().collect::<BTreeSet<_>>();
            for row in doc["attachments"].as_array_mut().unwrap() {
                if !ids.contains(&text(row, "id").to_owned()) {
                    continue;
                }
                if consume {
                    row["runId"] = json!(run);
                    if row["consumedAt"].is_null() {
                        row["consumedAt"] = json!(now)
                    }
                    row.as_object_mut().unwrap().remove("acceptedSnapshotHold");
                } else if let Some(digest) = retain {
                    if row.get("acceptedSnapshotHold").is_none() {
                        row["acceptedSnapshotHold"] = json!({"digest":digest,"runId":run});
                    }
                }
            }
            doc["updatedAt"] = json!(now);
            disk::write_json(&root, super::INDEX, &doc)?;
        }
        Ok(resolved)
    })
}
