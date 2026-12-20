//! Recoverable checkpoints belong to exactly one page version. Advancing
//! the manifest atomically retires the checkpoint, including after a crash.
use super::*;
use std::path::Path;
use uuid::Uuid;

fn current(root: &Path, id: Uuid, base: u64) -> ProjectsResult<Option<Value>> {
    let path = crate::fs::checked_path(root, &format!("{id}/draft.json"), false)?;
    let value = match crate::fs::read_json(&path) {
        Ok(v) if v.is_null() => return Ok(None),
        Ok(v) => v,
        Err(e) if e.status == 404 => return Ok(None),
        Err(e) => return Err(e),
    };
    let version = value["version"].as_u64().ok_or_else(store::corrupt)?;
    if version < base {
        return Ok(None);
    }
    if version != base || value["pageId"] != id.to_string()
        || value["requestId"].as_str().and_then(|v|request_id(v).ok()).is_none()
        || !value["source"].as_str().is_some_and(|s| valid(s)) {
        return Err(store::corrupt());
    }
    Ok(Some(value))
}

fn valid(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= super::super::MAX_BYTES && !s.contains('\0')
}

pub(crate) fn has_draft(root: &Path, id: Uuid, base: u64) -> ProjectsResult<bool> {
    Ok(current(root, id, base)?.is_some())
}

fn conflict() -> ProjectsError {
    ProjectsError::new(409, "page_draft_conflict", "This page has a different pending edit.")
}

pub(crate) fn guard_draft(root: &Path, page: &store::Page, html: &str) -> ProjectsResult<()> {
    if current(root,page.page_id,page.latest_version)?.is_some_and(|v| v["source"] != html) {
        return Err(conflict());
    }
    Ok(())
}

pub fn read_draft(ctx: &ProjectsContext, ws: &str, page: &str) -> ProjectsResult<Option<Value>> {
    let page = id(page)?;
    let w = writer(ctx, ws)?;
    let base = store::page(&w.root, ws, page)?.latest_version;
    current(&w.root, page, base)
}

pub fn write_draft(ctx: &ProjectsContext, ws: &str, page: &str, base: u64,
    request: &str, source: String) -> ProjectsResult<Value> {
    let page = id(page)?;
    let request = request_id(request)?;
    if !source.is_empty() && !valid(&source) {
        return Err(invalid("Invalid page draft."));
    }
    let w = writer(ctx, ws)?;
    let p = store::page(&w.root, ws, page)?;
    require_base(&p, base)?;
    if current(&w.root,page,base)?.is_some_and(|v| v["requestId"] != request) {
        return Err(conflict());
    }
    let value = if source.is_empty() || tree::hash(source.as_bytes()) == p.latest()?.sha256 {
        Value::Null
    } else {
        json!({"pageId":page,"requestId":request,"version":base,"source":source})
    };
    w.lease.check()?;
    store::save(&w.root, &format!("{page}/draft.json"), &value)?;
    w.lease.finish()?;
    Ok(json!({"version":base}))
}
