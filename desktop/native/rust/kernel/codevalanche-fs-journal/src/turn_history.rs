//! History scans validate each full manifest, but never hold multiple
//! workspaces in memory. Only retention scans may supply blob references.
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
    blobs: Vec<String>,
}

impl TurnStore {
    pub(super) fn owners(&self) -> FsResult<Vec<TurnHeader>> {
        let mut out = self.collect_snapshots(|s| TurnHeader::from(s.record))?;
        out.retain(|entry| entry.status == TurnStatus::Active);
        out.sort_by(|a, b| (a.created_at_ms, &a.id).cmp(&(b.created_at_ms, &b.id)));
        Ok(out)
    }

    pub(super) fn snapshots(&self) -> FsResult<Vec<RetentionEntry>> {
        let mut out = self.collect_snapshots(|s| {
            let has_after = s.after.is_some();
            let mut blobs: Vec<_> = s
                .before
                .into_values()
                .chain(s.after.into_iter().flat_map(|tree| tree.into_values()))
                .filter_map(|node| node.blob)
                .collect();
            blobs.sort_unstable();
            blobs.dedup();
            blobs.shrink_to_fit();
            RetentionEntry { record: s.record.into(), has_after, blobs }
        })?;
        out.sort_by(|a, b| {
            (a.record.created_at_ms, &a.record.id).cmp(&(b.record.created_at_ms, &b.record.id))
        });
        Ok(out)
    }
}

pub(super) fn blob_refs(entries: &[RetentionEntry]) -> BTreeSet<String> {
    entries.iter().flat_map(|s| s.blobs.iter().cloned()).collect()
}
