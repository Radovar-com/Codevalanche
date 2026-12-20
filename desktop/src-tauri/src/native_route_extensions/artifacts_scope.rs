//! The producer's observed filesystem decides which HTML opens, even after its copy disappears.
use super::{artifact_kind, project, records, safe_artifact_path, Kind, Record};
use codevalanche_projects::{git, pages, registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) struct Selection {
    pub manifest: Option<Value>,
    pub copy: bool,
}
impl Selection {
    fn project(m: &Value) -> Self {
        Self {
            manifest: Some(m.clone()),
            copy: false,
        }
    }
}

struct Conversation {
    scoped: Value,
    identity: Option<Value>,
    witnesses: BTreeMap<String, Value>,
}
impl Conversation {
    fn load(ctx: &ProjectsContext, manifest: &Value, ws: &str, chat: &str) -> ProjectsResult<Self> {
        let scoped = git::scope_to_agent_copy(ctx, manifest.clone(), Some(chat));
        let identity = if git::scoped_to_agent_copy(&scoped) {
            registry::capture_folder_identity(&ctx.root(&scoped)?)
        } else {
            None
        };
        Ok(Self {
            scoped,
            identity,
            witnesses: pages::html_file_scopes(ctx, ws, chat)?,
        })
    }
    fn selection(&self, manifest: &Value, path: &str) -> Selection {
        match self.witnesses.get(path) {
            Some(witness) if witness["kind"] == "project" => Selection::project(manifest),
            Some(witness) => Selection {
                copy: true,
                manifest: (witness["kind"] == "copy"
                    && self.identity.as_ref() == Some(&witness["identity"]))
                .then(|| self.scoped.clone()),
            },
            None => Selection {
                copy: git::scoped_to_agent_copy(&self.scoped),
                manifest: Some(self.scoped.clone()),
            },
        }
    }
}

pub(super) fn group(
    ctx: &ProjectsContext,
    manifest: &Value,
    ws: &str,
    rows: Vec<Record>,
    active: &str,
) -> ProjectsResult<Vec<(Record, Selection)>> {
    let mut cache = BTreeMap::new();
    let mut groups: BTreeMap<String, Vec<Record>> = BTreeMap::new();
    for row in rows {
        let mut key = String::new();
        if artifact_kind(&row.path) == Some(Kind::Html) {
            let Some(path) = safe_artifact_path(&row.path) else {
                continue;
            };
            let chat = match cache.entry(row.conversation_id.clone()) {
                std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::btree_map::Entry::Vacant(e) => {
                    e.insert(Conversation::load(ctx, manifest, ws, &row.conversation_id)?)
                }
            };
            if chat.selection(manifest, &path).copy {
                key = row.conversation_id.clone();
            }
        }
        groups.entry(key).or_default().push(row);
    }
    let mut out = Vec::new();
    for (key, rows) in groups {
        for row in project(&rows, active) {
            let selection = cache.get(&key).filter(|_| !key.is_empty()).map_or_else(
                || Selection::project(manifest),
                |chat| chat.selection(manifest, &row.path),
            );
            out.push((row, selection));
        }
    }
    out.sort_by(|(a, _), (b, _)| {
        (b.conversation_id == active)
            .cmp(&(a.conversation_id == active))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(out)
}

pub(super) fn select(
    ctx: &ProjectsContext,
    manifest: &Value,
    ws: &str,
    path: Option<&str>,
    record: Option<&str>,
    require_copy: Option<&str>,
    files: Option<&str>,
) -> ProjectsResult<Value> {
    let bad = || {
        ProjectsError::new(
            400,
            "artifact_scope_invalid",
            "The requested artifact scope is invalid.",
        )
    };
    let missing =
        || ProjectsError::new(404, "artifact_missing", "This file is no longer available.");
    if record.is_none() && files.is_none() && require_copy.is_none() {
        return Ok(manifest.clone());
    }
    let path = path.and_then(safe_artifact_path).ok_or_else(bad)?;
    if require_copy.is_some_and(|s| s != "1" || record.is_none())
        || (record.is_some() && files.is_some())
    {
        return Err(bad());
    }
    let chat = record
        .or(files)
        .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
        .ok_or_else(bad)?;
    if record.is_none() {
        return Ok(git::scope_to_agent_copy(ctx, manifest.clone(), Some(chat)));
    }
    if !records(ctx, manifest, ws)?.iter().any(|r| {
        r.conversation_id == chat && safe_artifact_path(&r.path).as_deref() == Some(path.as_str())
    }) {
        return Err(missing());
    }
    if artifact_kind(&path) != Some(Kind::Html) {
        return Ok(manifest.clone());
    }
    let choice = Conversation::load(ctx, manifest, ws, chat)?.selection(manifest, &path);
    if require_copy.is_some() && !choice.copy {
        return Err(missing());
    }
    choice.manifest.ok_or_else(missing)
}
