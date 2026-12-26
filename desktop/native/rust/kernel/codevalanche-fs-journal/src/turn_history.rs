//! History scans validate each full manifest, but never build the trees of
//! several workspaces (`turn_skim.rs`). Only retention scans may supply blob references.
use super::*;

pub(super) struct TurnHeader {
    pub id: String,
    pub status: TurnStatus,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub scope: Vec<PathBuf>,
    pub owner_pid: u32,
}

impl From<TurnRecord> for TurnHeader {
    fn from(record: TurnRecord) -> Self {
        Self {
            id: record.id,
            status: record.status,
            created_at_ms: record.created_at_ms,
            updated_at_ms: record.updated_at_ms,
            scope: record.scope,
            owner_pid: record.owner_pid,
        }
    }
}

pub(super) struct RetentionEntry {
    pub record: TurnHeader,
    pub has_after: bool,
    pub(super) blobs: Vec<String>,
}

impl TurnStore {
    pub(super) fn owners(&self) -> FsResult<Vec<TurnHeader>> {
        let mut out: Vec<TurnHeader> = self.skim_all()?.into_iter().map(|turn| turn.record).collect();
        out.retain(|entry| entry.status == TurnStatus::Active);
        out.sort_by(|a, b| (a.created_at_ms, &a.id).cmp(&(b.created_at_ms, &b.id)));
        Ok(out)
    }

    pub(super) fn snapshots(&self) -> FsResult<Vec<RetentionEntry>> {
        let mut out = self.skim_all()?;
        out.sort_by(|a, b| {
            (a.record.created_at_ms, &a.record.id).cmp(&(b.record.created_at_ms, &b.record.id))
        });
        Ok(out)
    }
}

pub(super) fn blob_refs(entries: &[RetentionEntry]) -> BTreeSet<String> {
    // The turns of a folder name mostly the same copies: one of each is enough.
    let one_of_each: std::collections::HashSet<&String> = entries.iter().flat_map(|turn| &turn.blobs).collect();
    one_of_each.into_iter().cloned().collect()
}
