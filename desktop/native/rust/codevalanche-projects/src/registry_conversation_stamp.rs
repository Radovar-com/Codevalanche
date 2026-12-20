//! The stamps that tell whether a project's conversation list changed (split out of `registry.rs`, by move only).
use super::{conversation_list_file_stamp, metadata_root};
use crate::{ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

/// The existing Git stat witness includes file identity and change time. In
/// particular, an atomic replacement is distinguishable at equal size/time.
/// Keep an absent file distinct from an unavailable fact.
pub fn conversation_tombstone_stamp(root: &Path) -> ProjectsResult<String> {
    conversation_list_file_stamp(root, "archive-deletions.json")
}

pub fn conversation_list_storage_stamp(
    ctx: &ProjectsContext, id: &str, root: &Path, tombstones: &str,
) -> ProjectsResult<String> {
    use sha2::{Digest, Sha256};
    let index = conversation_list_file_stamp(root, "conversations.json")?;
    let identities = serde_json::to_vec(&(&ctx.tenant_id, &ctx.owner_id, id, index, tombstones))?;
    Ok(format!("{:x}", Sha256::digest(identities)))
}

pub(super) fn confirmed_conversation_list_stamp<'a>(
    ctx: &ProjectsContext, id: &str, manifest: &Value, query: &'a BTreeMap<String, String>,
) -> Option<&'a str> {
    let expected = query.get("conversationListStorageStamp").filter(|value| value.len() == 64)?;
    let root = metadata_root(ctx, manifest).ok()?;
    let tombstones = conversation_tombstone_stamp(&root).ok()?;
    let actual = conversation_list_storage_stamp(ctx, id, &root, &tombstones).ok()?;
    (actual == *expected).then_some(expected.as_str())
}
