use super::{archive, check, profile::project, Result};
use codevalanche_conversations::{
    canonical_turns::{paths, Domains, Identity},
    messages,
};
use codevalanche_projects::ProjectsContext;
use serde_json::Value;
use std::{collections::BTreeSet, path::Path};

/// Skip only ledger files identified by the product's own path derivation.
/// Recheck the sealed archive against the source before publishing it.
pub(super) fn excluded_turns(
    root: &Path,
    deletion_profile: &Path,
    inventory: &[String],
) -> Result<BTreeSet<String>> {
    let names: BTreeSet<_> = inventory.iter().map(String::as_str).collect();
    let mut omitted = BTreeSet::new();
    for &name in &names {
        let Some(folder) = name.strip_suffix("/.creator/workspace.json") else {
            continue;
        };
        let (mut authority, wid) = project(root, folder)?;
        authority.profile_dir = deletion_profile.to_owned();
        verify_deletions(root, folder, &names, &authority, wid, &mut omitted)?;
    }
    Ok(omitted)
}

// A restored project can have a current deletion ledger and still contain
// stale summaries or journal generations. Hidden rows are still raw archive
// bytes. Refuse publication instead of modifying the source or a hashed log.
fn verify_deletions(
    root: &Path,
    folder: &str,
    names: &BTreeSet<&str>,
    ctx: &ProjectsContext,
    wid: &str,
    omitted: &mut BTreeSet<String>,
) -> Result<()> {
    let prefix = format!("{folder}/.creator/");
    let ledger = format!("{prefix}archive-deletions.json");
    let data = if names.contains(ledger.as_str()) {
        archive::bytes(&root.join(ledger))?
    } else {
        b"[]".to_vec()
    };
    let ids = codevalanche_projects::registry::snapshot_deletion_ids(ctx, wid, &data)
        .map_err(|_| "deletions")?;
    if ids.is_empty() {
        return Ok(());
    }
    for id in &ids {
        let identity = Identity {
            tenant_id: ctx.tenant_id.as_str().into(),
            workspace_id: wid.into(),
            conversation_id: id.as_str().into(),
        };
        for domain in [Domains::Canonical, Domains::Legacy] {
            let path = paths(&root.join("context-os"), &identity, domain)
                .map_err(|_| "turn identity")?
                .ledger_file;
            let name = path
                .strip_prefix(root)?
                .to_str()
                .ok_or("turn path")?
                .replace('\\', "/");
            if names.contains(name.as_str()) {
                omitted.insert(name);
            }
        }
    }
    let keys: BTreeSet<_> = ids.iter().map(|id| messages::journal::key(id)).collect();
    for &name in names.range(prefix.as_str()..) {
        let Some(tail) = name.strip_prefix(&prefix) else {
            break;
        };
        if let Some(store) = tail.strip_prefix("conversation-messages-v2/") {
            check(!keys.contains(store.split('/').nth(1).ok_or("journal")?))?;
        } else if tail == "studio-ui-state.json" {
            let doc: Value = serde_json::from_slice(&archive::bytes(&root.join(name))?)?;
            if let Some(drafts) = doc.get("composerDrafts") {
                for id in drafts.as_object().ok_or("drafts")?.keys() {
                    check(!ids.contains(codevalanche_projects::studio::ui::conversation_of(id)))?;
                }
            }
        } else if tail == "conversations.json"
            || tail == "conversation-messages.json"
            || tail.starts_with("conversation-messages.v1-")
        {
            let doc: Value = serde_json::from_slice(&archive::bytes(&root.join(name))?)?;
            for (list, key) in [("conversations", "id"), ("messages", "conversationId")] {
                if let Some(rows) = doc.get(list) {
                    for row in rows.as_array().ok_or("rows")? {
                        check(!ids.contains(row[key].as_str().ok_or("conversation")?))?;
                    }
                }
            }
        }
    }
    Ok(())
}
