//! Remember the filesystem that a closed native turn observed, without inferring authorship from a snapshot.
use super::{open_store, store, writer, Writer};
use crate::{files::tree, fs, git, registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

fn path_for(chat: &str) -> String {
    format!("file-scopes/{}.json", tree::hash(chat.as_bytes()))
}
pub fn html_file_scopes(
    ctx: &ProjectsContext,
    workspace: &str,
    chat: &str,
) -> ProjectsResult<BTreeMap<String, Value>> {
    let Some(root) = open_store(ctx, workspace)? else {
        return Ok(BTreeMap::new());
    };
    load(&root, chat)
}
fn load(root: &Path, chat: &str) -> ProjectsResult<BTreeMap<String, Value>> {
    let path = fs::checked_path(root, &path_for(chat), false)?;
    match fs::read_json(&path) {
        Ok(doc) => Ok(serde_json::from_value(doc)?),
        Err(e) if e.status == 404 => Ok(BTreeMap::new()),
        Err(e) => Err(e),
    }
}

pub fn record_html_file_scopes(
    ctx: &ProjectsContext,
    workspace: &str,
    chat: &str,
    run_id: &str,
    observed_root: &Path,
    turn: &Value,
) -> ProjectsResult<()> {
    if turn["status"] != "complete" || chat.trim().is_empty() {
        return Ok(());
    }
    let paths = turn["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v["path"].as_str())
        .filter(|s| s.to_ascii_lowercase().ends_with(".html"))
        .filter_map(tree::safe_artifact_path)
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return Ok(());
    }
    let manifest = registry::read_manifest_raw(ctx, workspace)?;
    ctx.authorize_workspace(&manifest, "workspace.edit")?;
    let project_root = ctx.root(&manifest)?;
    fs::assert_physical_directory(observed_root)?;
    let observed = observed_root.canonicalize()?;
    let copy = git::agent_copy_root(ctx, &manifest, chat);
    let (base, witness) = if let Some(copy) = copy.as_ref().filter(|p| observed.starts_with(p)) {
        let identity = registry::capture_folder_identity(copy).ok_or_else(store::corrupt)?;
        (copy, json!({"kind":"copy","identity":identity}))
    } else if observed.starts_with(&project_root) {
        (&project_root, json!({"kind":"project"}))
    } else {
        return Ok(());
    };
    let prefix = observed.strip_prefix(base).map_err(|_| store::corrupt())?;
    let Writer {
        _mutation,
        lease,
        root,
    } = writer(ctx, workspace)?;
    let mut previous = load(&root, chat)?;
    let mut witness = witness;
    witness["runId"] = json!(run_id);
    witness["observedAtMs"] = turn["updatedAtMs"].clone();
    let mut changed = false;
    for relative in paths {
        let Some(path) = tree::safe_artifact_path(&prefix.join(relative).to_string_lossy()) else {
            continue;
        };
        if previous.get(&path).is_some_and(|v| {
            v == &witness || v["observedAtMs"].as_u64() > witness["observedAtMs"].as_u64()
        }) {
            continue;
        }
        previous.insert(path, witness.clone());
        changed = true;
    }
    if changed {
        store::save(&root, &path_for(chat), &previous)?;
    }
    lease.finish()
}
