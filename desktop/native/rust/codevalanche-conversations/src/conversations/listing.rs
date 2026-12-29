//! A paged sidebar read is commonly followed by a full read of the same ledger.
//! Keep normalized rows only across verified revisions. Authorization and deletion
//! checks run on every request, including hits.
use super::*;
mod http_row;
pub(crate) use http_row::list_schema;
use codevalanche_projects::fs::verified_file_revision;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
};

/// An activity saved with a time that has not come yet: the computer's clock went back since.
/// Until that time the card would keep it over every later reply, a failed one included.
/// An order that names no time is not from the future; it stays as it was written.
pub(super) fn ahead_of_the_clock(order: &JsString) -> bool {
    let order = order.to_utf8_lossy();
    let time = order.split('|').next().and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok());
    time.is_some_and(|time| time > chrono::Utc::now() + chrono::Duration::seconds(1))
}

#[derive(PartialEq)]
struct Key {
    file: PathBuf,
    tenant: String,
    owner: String,
    workspace: String,
    archived: String,
    revision: String,
}

struct Entry {
    key: Key,
    deleted: Option<Weak<BTreeSet<String>>>,
    snapshot: Arc<Snapshot>,
    bytes: usize,
}

// Bounds apply only to reuse. Oversized or unverifiable ledgers still use
// exactly the same reader and page selection.
static RECENT: Mutex<VecDeque<Entry>> = Mutex::new(VecDeque::new());

fn remember(entry: Entry) {
    const MAX_ROWS: usize = 4096;
    const MAX_BYTES: usize = 4 * 1024 * 1024;
    if entry.snapshot.rows.len() > MAX_ROWS || entry.bytes > MAX_BYTES {
        return;
    }
    let Ok(mut recent) = RECENT.lock() else { return };
    recent.retain(|old| old.key.file != entry.key.file || old.key.archived != entry.key.archived);
    recent.push_front(entry);
    let mut bytes = 0;
    let mut rows = 0;
    let keep = recent.iter().take(8).take_while(|item| {
        bytes += item.bytes;
        rows += item.snapshot.rows.len();
        bytes <= MAX_BYTES && rows <= MAX_ROWS
    }).count();
    recent.truncate(keep);
}

pub(crate) struct Snapshot {
    rows: Vec<Summary>,
    revision: Option<String>,
    page_order: OnceLock<Vec<usize>>,
}

pub(crate) fn load(ctx: &Context, wid: &str, archived: &str, paged: bool) -> Result<Arc<Snapshot>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let deleted = messages::deletions(&root)?;
    let file = messages::path(&root, ".creator/conversations.json", false)?;
    let key = verified_file_revision(&file).ok().flatten().map(|revision| Key {
        file: file.clone(),
        tenant: ctx.projects.tenant_id.clone(),
        owner: ctx.projects.owner_id.clone(),
        workspace: wid.to_owned(),
        archived: archived.to_owned(),
        revision,
    });
    let tombstones = (!deleted.is_empty()).then(|| Arc::downgrade(&deleted));
    if let (Some(key), Ok(recent)) = (&key, RECENT.lock()) {
        // The deletion reader shares its set only for a verified unchanged
        // file. Missing ledgers return a fresh empty set each time.
        if let Some(hit) = recent.iter().find(|entry| {
            &entry.key == key && match (&entry.deleted, &tombstones) {
                (Some(old), Some(new)) => Weak::ptr_eq(old, new),
                (None, None) => true,
                _ => false,
            }
        }) {
            return Ok(hit.snapshot.clone());
        }
    }

    let bytes = read_bytes(&file)?;
    let mut rows = ordered(decode_index(&bytes, wid)?, archived, &deleted);
    if paged {
        rows.shrink_to_fit();
    }
    let revision = if archived == "include" {
        Some(list_revision(ctx, wid, &deleted, &messages::journal::hash(&bytes))?)
    } else {
        None
    };
    let snapshot = Arc::new(Snapshot { rows, revision, page_order: OnceLock::new() });
    // Only paged reads populate the cache. An ordinary full read may reuse
    // the first page's snapshot without evicting other workspaces.
    if let Some(key) = key.filter(|_| paged) {
        if verified_file_revision(&file).ok().flatten().as_ref() == Some(&key.revision) {
            remember(Entry { key, deleted: tombstones, snapshot: snapshot.clone(), bytes: bytes.len() });
        }
    }
    Ok(snapshot)
}

pub(super) fn ordered(mut rows: Vec<Summary>, archived: &str, deleted: &BTreeSet<String>) -> Vec<Summary> {
    rows.retain(|row| visible(row, archived) && !deleted.contains(&row.id));
    // Full lists keep ledger order at equal timestamps.
    rows.sort_by(|a, b| activity(b).cmp(&activity(a)));
    rows
}

fn activity(row: &Summary) -> (bool, &str) {
    (row.rest["pinned"] == true, row.rest["updatedAt"].as_str().unwrap_or_default())
}

fn key(row: &Summary) -> (bool, &str, &str) {
    let (pinned, updated) = activity(row);
    (pinned, updated, &row.id)
}

impl Snapshot {
    pub(crate) fn full(&self) -> Result<(String, Option<String>)> {
        Ok((serde_json::to_string(&http_row::Rows(self.rows.iter()))?, self.revision.clone()))
    }

    pub(crate) fn len(&self) -> usize {
        self.rows.len()
    }

    pub(crate) fn page(&self, limit: usize, cursor: Option<&Value>) -> Result<(String, Option<String>)> {
        // The v1 cursor breaks ties by id, unlike a full list. Only reorder
        // offsets in tied groups and never clone a summary to sort it.
        let order = self.page_order.get_or_init(|| {
            let mut offsets: Vec<_> = (0..self.rows.len()).collect();
            for group in offsets.chunk_by_mut(|&a, &b| activity(&self.rows[a]) == activity(&self.rows[b])) {
                group.sort_by(|&a, &b| self.rows[b].id.cmp(&self.rows[a].id));
            }
            offsets
        });
        let start = cursor.map_or(0, |c| {
            let boundary = (c["p"] == 1, c["u"].as_str().unwrap_or(""), c["i"].as_str().unwrap_or(""));
            order.partition_point(|&i| key(&self.rows[i]) >= boundary)
        });
        let end = (start + limit).min(order.len());
        let next = if end < order.len() {
            let (pinned, updated, id) = key(&self.rows[order[end - 1]]);
            Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
                "v": 1, "p": u8::from(pinned), "u": updated, "i": id
            }))?))
        } else {
            None
        };
        let page = order[start..end].iter().map(|&i| &self.rows[i]);
        Ok((serde_json::to_string(&http_row::Rows(page))?, next))
    }
}
