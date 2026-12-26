//! ChatGPT keeps every regenerated or edited answer: a conversation is a tree, and
//! an export says which of its branches was open. One copy here follows one branch.
//! When the export has another branch open, that branch gets its own copy and the
//! earlier one stays as it is, ready for the day the person goes back to it.
use super::*;

/// Where a copy lives and under which name its messages are stored.
pub(super) struct Mirror<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub identity: JsString,
    pub generation: u32,
    pub version: Option<u8>,
}
impl Mirror<'_> {
    pub fn message_id(&self, source_id: &str, external_id: &JsString) -> String {
        message_id(source_id, &self.identity, external_id, self.generation, self.version)
    }
}

/// The first copy keeps the plain name every build gave it; another branch adds
/// the message it was opened for.
pub(super) fn identity(external_id: &JsString, branch: Option<&JsString>) -> JsString {
    let mut identity = external_id.clone();
    if let Some(branch) = branch {
        identity.push_str("\0branch\0");
        identity.push(branch);
    }
    identity
}

/// Whether everything in the copy is on the open branch. A copy that is ahead of
/// it still follows it. A source that renamed all its messages is no other branch.
fn follows(tree: &SourceBranches, record: &ImportRecord) -> bool {
    let active: HashSet<_> = tree.active.iter().collect();
    let other: HashSet<_> = tree.other.iter().collect();
    let ids = &record.imported_external_ids;
    !ids.iter().any(|id| other.contains(id))
        && (ids.last().is_none_or(|last| active.contains(last))
            || !ids.iter().any(|id| active.contains(id)))
}

/// The messages of this tree the copy really holds. An import cut short leaves
/// messages its record does not know, perhaps from a branch no longer open.
fn stored(
    conversation: &ExternalConversation,
    tree: &SourceBranches,
    mirror: &Mirror,
    sink: &mut impl ImportSink,
) -> Result<Vec<JsString>, String> {
    let rows: HashSet<_> = sink
        .list_messages(mirror.workspace_id, mirror.conversation_id)?
        .into_iter()
        .map(|row| row.id)
        .collect();
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    Ok(tree
        .other
        .iter()
        .chain(&tree.active)
        .filter(|id| rows.contains(&mirror.message_id(&conversation.source_id, id)))
        .cloned()
        .collect())
}

/// Whether a copy just opened for this branch already holds another one.
pub(super) fn holds_another(
    conversation: &ExternalConversation,
    mirror: &Mirror,
    sink: &mut impl ImportSink,
) -> Result<bool, String> {
    let Some(tree) = &conversation.branches else {
        return Ok(false);
    };
    let held = stored(conversation, tree, mirror, sink)?;
    Ok(held.iter().any(|id| tree.other.contains(id)))
}

fn learn_stored(
    conversation: &ExternalConversation,
    tree: &SourceBranches,
    record: &mut ImportRecord,
    sink: &mut impl ImportSink,
) -> Result<(), String> {
    if !follows(tree, record)
        || select_pending(conversation, Some(record)).is_empty()
        || !sink.conversation_live(&record.workspace_id, &record.conversation_id)?
    {
        return Ok(());
    }
    let held = stored(conversation, tree, &record.mirror(&conversation.external_id), sink)?;
    for id in held {
        if !record.imported_external_ids.contains(&id) {
            record.imported_external_ids.push(id);
        }
    }
    Ok(())
}

/// The copy that follows the open branch, carrying the others. Err holds them all,
/// the current one first, when none does.
pub(super) fn choose(
    conversation: &ExternalConversation,
    tree: &SourceBranches,
    mut current: ImportRecord,
    sink: &mut impl ImportSink,
) -> Result<Result<ImportRecord, Vec<ImportRecord>>, String> {
    let mut copies = current.branches.take().unwrap_or_default();
    copies.insert(0, current);
    for copy in &mut copies {
        learn_stored(conversation, tree, copy, sink)?;
    }
    let shared = |copy: &ImportRecord| {
        copy.imported_external_ids.iter().filter(|id| tree.active.contains(id)).count()
    };
    let chosen = if follows(tree, &copies[0]) {
        Some(0)
    } else {
        (1..copies.len()).filter(|&i| follows(tree, &copies[i])).max_by_key(|&i| shared(&copies[i]))
    };
    Ok(match chosen {
        Some(index) => {
            let mut copy = copies.remove(index);
            copy.keep_branches(copies);
            Ok(copy)
        }
        None => Err(copies),
    })
}

/// A new copy, before any message is written by this import.
pub(super) struct Opened {
    pub conversation_id: String,
    pub branch: Option<JsString>,
    /// What an import cut short had already written there.
    pub held: Vec<JsString>,
}

/// Opens the copy of the open branch. Its name depends only on the branch, so an
/// import cut short goes on where it stopped; a place that holds messages of
/// another branch is left alone.
pub(super) fn open(
    conversation: &ExternalConversation,
    workspace_id: &str,
    known: &[ImportRecord],
    sink: &mut impl ImportSink,
    now: &str,
) -> Result<Opened, String> {
    let taken: HashSet<_> = known.iter().flat_map(|copy| &copy.imported_external_ids).collect();
    let plain = known.iter().all(|copy| copy.branch.is_some()).then_some(None);
    let anchors = conversation
        .messages
        .iter()
        .map(|m| &m.external_id)
        .filter(|id| !taken.contains(id))
        .chain(conversation.messages.last().map(|m| &m.external_id))
        .map(|id| Some(id.clone()));
    let mut refused = None;
    for branch in plain.into_iter().chain(anchors) {
        let identity = identity(&conversation.external_id, branch.as_ref());
        let created = sink.create_conversation(&CreateConversation {
            workspace_id: workspace_id.into(),
            title: if known.is_empty() { imported_title(conversation) } else { synced_title(conversation, now) },
            idempotency_key: idempotency_key(&conversation.source_id, &identity, 1, Some(2)),
            forked_from_conversation_id: known.first().map(|copy| copy.conversation_id.clone()),
            forked_at: known.first().map(|_| now.into()),
        });
        let conversation_id = match created {
            Ok(created) => created.id,
            // The person may have deleted what an import cut short had left.
            Err(error) if refused.is_none() && !known.is_empty() => {
                refused = Some(error);
                continue;
            }
            Err(error) => return Err(error),
        };
        let Some(tree) = &conversation.branches else {
            return Ok(Opened { conversation_id, branch, held: Vec::new() });
        };
        if known.iter().any(|copy| copy.is_or_was(&conversation_id)) {
            continue;
        }
        let mirror = Mirror { workspace_id, conversation_id: &conversation_id, identity, generation: 1, version: Some(2) };
        let held = stored(conversation, tree, &mirror, sink)?;
        if !held.iter().any(|id| tree.other.contains(id)) {
            return Ok(Opened { conversation_id, branch, held });
        }
    }
    Err(refused.unwrap_or_else(|| SHARED_MIRROR.into()))
}

impl ImportRecord {
    pub(super) fn mirror(&self, external_id: &JsString) -> Mirror<'_> {
        Mirror {
            workspace_id: &self.workspace_id,
            conversation_id: &self.conversation_id,
            identity: identity(external_id, self.branch.as_ref()),
            generation: self.generation.unwrap_or(1),
            version: Some(self.identity_version.unwrap_or(1)),
        }
    }
    /// This copy and the copies of the other branches of the same conversation.
    pub fn copies(&self) -> impl Iterator<Item = &ImportRecord> {
        std::iter::once(self).chain(self.branches.iter().flatten())
    }
    pub(super) fn keep_branches(&mut self, copies: Vec<ImportRecord>) {
        if !copies.is_empty() {
            self.branches = Some(copies);
            self.touch_fields(&["branches"]);
        }
    }
    /// Whether this copy is that conversation, or followed the source in it before.
    pub fn is_or_was(&self, conversation_id: &str) -> bool {
        self.conversation_id == conversation_id
            || self.released_conversation_ids.iter().flatten().any(|id| id == conversation_id)
    }
}
