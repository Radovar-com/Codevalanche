use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
#[path = "checkpoint.rs"]
mod checkpoint;
#[path = "journal_append.rs"]
mod journal_append;
pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
pub fn key(value: &str) -> String {
    hash(value)[..24].into()
}
pub fn valid_key(s: &str) -> bool {
    s.len() == 24
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
// Going back one version must not lose a conversation. The records of this store do not refuse a field
// they do not know: a newer version may add one, and an older version reads the record without it. What a
// version cannot read at all is refused by "format" and "v", checked wherever a record is read. Pages,
// commits, checkpoints and segments are written once and never rewritten, so an older version drops nothing
// from them; HEAD and the index records are rewritten whole, so a field added to those must be one an older
// version may drop.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pointer {
    pub revision: u64,
    pub batch_id: String,
    pub page: usize,
    pub offset: usize,
}
impl Pointer {
    fn compare(&self, other: &Self) -> std::cmp::Ordering {
        (self.revision, self.page, self.offset).cmp(&(other.revision, other.page, other.offset))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRef {
    pub revision: u64,
    pub batch_id: String,
    pub sha256: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    pub format: String,
    pub v: u32,
    pub workspace_id: String,
    pub conversation_id: String,
    pub revision: u64,
    pub batch_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<CheckpointRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail_operations: Option<usize>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Row {
    pub message: Message,
    pub order: Pointer,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Operation {
    Put {
        message: Message,
        at: Option<Pointer>,
        #[serde(rename = "previousPending")]
        previous_pending: Option<Pointer>,
    },
    Remove {
        id: String,
    },
}
impl<'de> Deserialize<'de> for Operation {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            kind: String,
            #[serde(default)]
            message: Option<Box<serde_json::value::RawValue>>,
            #[serde(default)]
            at: Option<Pointer>,
            #[serde(default)]
            previous_pending: Option<Pointer>,
            #[serde(default)]
            id: Option<String>,
        }
        let raw = Raw::deserialize(deserializer)?;
        match raw.kind.as_str() {
            "put" => {
                let message = raw
                    .message
                    .ok_or_else(|| serde::de::Error::custom("put requires message"))?;
                let message =
                    serde_json::from_str(message.get()).map_err(serde::de::Error::custom)?;
                Ok(Self::Put {
                    message,
                    at: raw.at,
                    previous_pending: raw.previous_pending,
                })
            }
            "remove" => Ok(Self::Remove {
                id: raw
                    .id
                    .ok_or_else(|| serde::de::Error::custom("remove requires id"))?,
            }),
            _ => Err(serde::de::Error::custom("invalid message operation")),
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Commit {
    format: String,
    v: u32,
    workspace_id: String,
    conversation_id: String,
    revision: u64,
    batch_id: String,
    previous_batch_id: Option<String>,
    page_count: usize,
    operation_count: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    format: String,
    v: u32,
    workspace_id: String,
    conversation_id: String,
    revision: u64,
    batch_id: String,
    page: usize,
    operations: Vec<Operation>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stamp {
    revision: u64,
    batch_id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    format: String,
    v: u32,
    workspace_id: String,
    conversation_id: String,
    domain: String,
    key: String,
    written: Stamp,
    current: Option<Pointer>,
    previous: Option<Pointer>,
}
pub struct Store<'a> {
    root: &'a Path,
    wid: &'a str,
    cid: &'a str,
    pub directory: String,
}
impl<'a> Store<'a> {
    pub fn new(root: &'a Path, wid: &'a str, cid: &'a str, store: &str) -> Result<Self> {
        if !valid_key(store) {
            return Err(fail("conversation_message_store_id_invalid"));
        }
        Ok(Self {
            root,
            wid,
            cid,
            directory: format!(".creator/conversation-messages-v2/{store}/{}", key(cid)),
        })
    }
    fn file(&self, suffix: &str, write: bool) -> Result<PathBuf> {
        path(self.root, &format!("{}/{suffix}", self.directory), write)
    }
    fn identity(&self, wid: &str, cid: &str) -> Result<()> {
        if wid != self.wid || cid != self.cid {
            Err(fail("conversation_message_store_identity_mismatch"))
        } else {
            Ok(())
        }
    }
    fn genesis(&self) -> Head {
        Head {
            format: "codevalanche.conversation-messages.head".into(),
            v: 2,
            workspace_id: self.wid.into(),
            conversation_id: self.cid.into(),
            revision: 0,
            batch_id: None,
            checkpoint: None,
            tail_operations: None,
        }
    }
    pub fn head(&self) -> Result<Option<Head>> {
        let h: Option<Head> = read(&self.file("HEAD.json", false)?)?;
        if let Some(h) = &h {
            self.identity(&h.workspace_id, &h.conversation_id)?;
            if h.format != "codevalanche.conversation-messages.head"
                || h.v != 2
                || (h.revision == 0) != h.batch_id.is_none()
                || h.revision > 9007199254740991
                || h.batch_id
                    .as_ref()
                    .is_some_and(|s| uuid::Uuid::parse_str(s).is_err())
                || h.checkpoint.as_ref().is_some_and(|c| {
                    c.revision > h.revision
                        || (c.revision == h.revision && Some(&c.batch_id) != h.batch_id.as_ref())
                })
            {
                return Err(fail("conversation_message_store_head_invalid"));
            }
        }
        Ok(h)
    }
    fn commit(&self, revision: u64) -> Result<Commit> {
        let c: Commit = read(&self.file(&format!("commits/{revision}.json"), false)?)?
            .ok_or_else(|| fail("conversation_message_store_committed_revision_missing"))?;
        self.identity(&c.workspace_id, &c.conversation_id)?;
        if c.format != "codevalanche.conversation-messages.commit"
            || c.v != 2
            || c.revision != revision
            || c.page_count == 0
            || c.operation_count == 0
            || c.page_count != c.operation_count.div_ceil(128)
            || uuid::Uuid::parse_str(&c.batch_id).is_err()
        {
            return Err(fail("conversation_message_store_revision_mismatch"));
        }
        Ok(c)
    }
    fn committed(&self, head: &Head, p: &Stamp) -> Result<bool> {
        if p.revision > head.revision {
            return Ok(false);
        }
        let c = self.commit(p.revision)?;
        if p.revision == head.revision && Some(&c.batch_id) != head.batch_id.as_ref() {
            return Err(fail("conversation_message_store_head_binding_mismatch"));
        }
        Ok(c.batch_id == p.batch_id)
    }
    fn page(&self, c: &Commit, number: usize) -> Result<Page> {
        let mut p: Page = read(&self.file(
            &format!("pages/{}-{}-{number}.json", c.revision, c.batch_id),
            false,
        )?)?
        .ok_or_else(|| fail("conversation_message_store_committed_page_missing"))?;
        self.identity(&p.workspace_id, &p.conversation_id)?;
        let count = if number + 1 < c.page_count {
            128
        } else {
            c.operation_count - (c.page_count - 1) * 128
        };
        if p.format != "codevalanche.conversation-messages.page"
            || p.v != 2
            || p.revision != c.revision
            || p.batch_id != c.batch_id
            || p.page != number
            || p.operations.len() != count
        {
            return Err(fail("conversation_message_store_page_binding_mismatch"));
        }
        for op in &mut p.operations {
            if let Operation::Put { message, .. } = op {
                validate(message)?;
                if normalize_id(&message.conversation_id) != self.cid {
                    return Err(fail("conversation_message_store_message_binding_mismatch"));
                }
            }
        }
        Ok(p)
    }
    fn replay(&self, h: &Head, from: Option<(u64, String, Vec<Row>)>) -> Result<Vec<Row>> {
        let (start, mut previous, mut rows) =
            from.map_or((0, None, Vec::new()), |(r, b, rows)| (r, Some(b), rows));
        for revision in start + 1..=h.revision {
            let c = self.commit(revision)?;
            if c.previous_batch_id != previous {
                return Err(fail("conversation_message_store_commit_chain_mismatch"));
            }
            for page in 0..c.page_count {
                for (offset, op) in self.page(&c, page)?.operations.into_iter().enumerate() {
                    apply(
                        &mut rows,
                        &op,
                        &Pointer {
                            revision,
                            batch_id: c.batch_id.clone(),
                            page,
                            offset,
                        },
                    )?;
                }
            }
            previous = Some(c.batch_id);
        }
        if previous != h.batch_id {
            return Err(fail("conversation_message_store_head_binding_mismatch"));
        }
        Ok(rows)
    }
    pub fn read_all(&self) -> Result<Vec<Row>> {
        self.read_all_with_send_proofs(&[]).map(|(rows, _)| rows)
    }
    pub(super) fn read_all_with_send_proofs(&self, runs: &[&str]) -> Result<(Vec<Row>, Vec<bool>)> {
        match self.head()? {
            None => Ok((Vec::new(), vec![false; runs.len()])),
            Some(h) => {
                // Each tail revision needs a commit and at least one page.
                // A checkpoint adds more sources, so this is a lower bound.
                let tail = h.revision - h.checkpoint.as_ref().map_or(0, |checkpoint| checkpoint.revision);
                crate::projection::slice_witness::need_at_least(
                    usize::try_from(tail.saturating_mul(2)).unwrap_or(usize::MAX),
                );
                let rows = self.state(&h)?;
                let recorded = runs.iter().map(|run| self.send_prompt_recorded_at(&h, run)).collect::<Result<_>>()?;
                Ok((rows, recorded))
            }
        }
    }
    fn state(&self, h: &Head) -> Result<Vec<Row>> {
        if let Some(r) = &h.checkpoint {
            if let Ok(rows) = checkpoint::read(self, h, r) {
                return self.replay(h, Some((r.revision, r.batch_id.clone(), rows)));
            }
        }
        self.replay(h, None)
    }
    fn index_file(&self, domain: &str, k: &str) -> Result<PathBuf> {
        self.file(
            &format!(
                "index/{}-{}.json",
                &domain[..1],
                &hash(format!("{domain}\0{k}"))[..40]
            ),
            true,
        )
    }
    fn index(&self, h: &Head, domain: &str, k: &str) -> Result<Option<Pointer>> {
        let rec: Option<Index> = read(&self.index_file(domain, k)?)?;
        let Some(rec) = rec else { return Ok(None) };
        self.identity(&rec.workspace_id, &rec.conversation_id)?;
        if rec.format != "codevalanche.conversation-messages.index"
            || rec.v != 2
            || rec.domain != domain
            || rec.key != k
        {
            return Err(fail("conversation_message_store_index_binding_mismatch"));
        }
        let ptr = if self.committed(h, &rec.written)? {
            rec.current
        } else {
            rec.previous
        };
        if let Some(p) = &ptr {
            if !self.committed(
                h,
                &Stamp {
                    revision: p.revision,
                    batch_id: p.batch_id.clone(),
                },
            )? {
                return Err(fail(
                    "conversation_message_store_index_previous_uncommitted",
                ));
            }
        }
        Ok(ptr)
    }
    fn operation(&self, h: &Head, p: &Pointer) -> Result<Option<Operation>> {
        if !self.committed(
            h,
            &Stamp {
                revision: p.revision,
                batch_id: p.batch_id.clone(),
            },
        )? {
            return Ok(None);
        }
        let commit = self.commit(p.revision)?;
        if p.page >= commit.page_count || p.offset >= 128 {
            return Err(fail("conversation_message_store_operation_out_of_range"));
        }
        self.page(&commit, p.page)?
            .operations
            .get(p.offset)
            .cloned()
            .map(Some)
            .ok_or_else(|| fail("conversation_message_store_operation_out_of_range"))
    }
    fn row(&self, h: &Head, id: &str) -> Result<Option<Row>> {
        let Some(p) = self.index(h, "id", id)? else {
            return Ok(None);
        };
        let op = self
            .operation(h, &p)?
            .ok_or_else(|| fail("conversation_message_store_index_uncommitted"))?;
        match op {
            Operation::Put { message, at, .. } => {
                if message.id != id {
                    return Err(fail("conversation_message_store_index_message_mismatch"));
                }
                Ok(Some(Row {
                    message,
                    order: at.unwrap_or(p),
                }))
            }
            Operation::Remove { id: found } => {
                if found != id {
                    return Err(fail("conversation_message_store_index_message_mismatch"));
                }
                Ok(None)
            }
        }
    }
    fn pending_rows(
        &self,
        h: &Head,
        key: &str,
        limit: usize,
        after: &BTreeMap<String, Option<Row>>,
    ) -> Result<Vec<Row>> {
        let mut pointer = self.index(h, "body", key)?;
        let mut newer: Option<Pointer> = None;
        let mut result = Vec::new();
        while let Some(p) = pointer {
            if newer
                .as_ref()
                .is_some_and(|n| p.compare(n) != std::cmp::Ordering::Less)
            {
                return Err(fail("conversation_message_store_pending_chain_order"));
            }
            let op = self
                .operation(h, &p)?
                .ok_or_else(|| fail("conversation_message_store_pending_chain_invalid"))?;
            let Operation::Put {
                message,
                at: None,
                previous_pending,
            } = op
            else {
                return Err(fail("conversation_message_store_pending_chain_invalid"));
            };
            let current = if let Some(value) = after.get(&message.id) {
                value.clone()
            } else {
                self.row(h, &message.id)?
            };
            if let Some(row) = current {
                if row.order == p && pending(&row.message).as_deref() == Some(key) {
                    result.push(row);
                    if result.len() >= limit {
                        break;
                    }
                }
            }
            newer = Some(p);
            pointer = previous_pending;
        }
        Ok(result)
    }
    fn selected(
        &self,
        h: &Head,
        ids: &[&str],
        runs: &[&str],
        bodies: &[String],
    ) -> Result<Vec<Row>> {
        let mut rows = BTreeMap::new();
        for id in ids {
            if let Some(row) = self.row(h, id)? {
                rows.insert(row.message.id.clone(), row);
            }
        }
        for run in runs {
            for role in ["user", "assistant"] {
                let key = serde_json::to_string(&[*run, role])?;
                if let Some(p) = self.index(h, "run", &key)? {
                    if let Some(Operation::Put { message, .. }) = self.operation(h, &p)? {
                        if let Some(row) = self.row(h, &message.id)? {
                            if row.message.run_id.as_deref() == Some(run)
                                && row.message.role == role
                            {
                                rows.insert(row.message.id.clone(), row);
                            }
                        }
                    }
                }
            }
        }
        let mut counts = BTreeMap::<String, usize>::new();
        for body in bodies {
            *counts.entry(body.clone()).or_default() += 1;
        }
        for (key, count) in counts {
            for row in self.pending_rows(h, &key, count, &BTreeMap::new())? {
                rows.insert(row.message.id.clone(), row);
            }
        }
        let mut rows = rows.into_values().collect::<Vec<_>>();
        rows.sort_by(|a, b| a.order.compare(&b.order));
        Ok(rows)
    }
    fn with_head<T>(&self, ctx: &Context, f: impl FnOnce(Head) -> Result<T>) -> Result<T> {
        let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
            &ctx.projects,
            self.root,
            &format!("{}/HEAD.json.lock", self.directory),
            "conversation_message_store_lock_held",
        )?;
        let h = self.head()?.unwrap_or_else(|| self.genesis());
        let result = f(h);
        lease.finish()?;
        result
    }
    fn locked<T>(&self, ctx: &Context, f: impl FnOnce(Head, Vec<Row>) -> Result<T>) -> Result<T> {
        let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
            &ctx.projects,
            self.root,
            &format!("{}/HEAD.json.lock", self.directory),
            "conversation_message_store_lock_held",
        )?;
        let h = self.head()?.unwrap_or_else(|| self.genesis());
        let rows = self.state(&h)?;
        let result = f(h, rows);
        lease.finish()?;
        result
    }
    pub fn seed(&self, ctx: &Context, messages: Vec<Message>) -> Result<()> {
        self.locked(ctx, |head, rows| {
            let next = dedupe(messages);
            if head.revision > 0 {
                if rows.iter().map(|r| &r.message).ne(next.iter()) {
                    return Err(fail("conversation_message_migration_target_mismatch"));
                }
                return Ok(());
            }
            let (operations, result) = plan(&[], next);
            self.publish(ctx, &head, rows, operations, &[])?;
            crate::search::record_delta(&[], &result);
            Ok(())
        })
    }
    pub fn append(&self, ctx: &Context, incoming: Vec<Message>) -> Result<Vec<Message>> {
        self.append_owned(ctx, incoming, None, None, None)
    }
    fn reply_recorded_at(&self, head: &Head, run: &str) -> Result<bool> {
        // The exact-ID index retains a pointer after a committed Remove.
        if self.index(head, "id", &format!("desktop-run-assistant:{run}"))?.is_some() {
            return Ok(true);
        }
        // A run deleted before its assistant row was written can still have
        // a Remove for the prompt in the run/role index.
        let key = serde_json::to_string(&[run, "user"])?;
        match self.index(head, "run", &key)? {
            Some(pointer) => Ok(matches!(self.operation(head, &pointer)?, Some(Operation::Remove { .. }))),
            None => Ok(false),
        }
    }
    pub(super) fn recorded_run_replies(&self, runs: &[&str]) -> Result<Vec<bool>> {
        let Some(head) = self.head()? else { return Ok(vec![false; runs.len()]) };
        runs.iter().map(|run| self.reply_recorded_at(&head, run)).collect()
    }
    fn send_prompt_recorded_at(&self, head: &Head, run: &str) -> Result<bool> {
        if self.index(head, "id", &format!("desktop-run-user:{run}"))?.is_some()
            || self.index(head, "run", &serde_json::to_string(&[run, "user"])?)?.is_some() {
            return Ok(true);
        }
        let key = serde_json::to_string(&[run, "assistant"])?;
        match self.index(head, "run", &key)? {
            Some(pointer) => Ok(matches!(self.operation(head, &pointer)?, Some(Operation::Remove { .. }))),
            None => Ok(false),
        }
    }
    pub(super) fn recorded_send_prompts(&self, runs: &[&str]) -> Result<Vec<bool>> {
        let Some(head) = self.head()? else { return Ok(vec![false; runs.len()]) };
        runs.iter().map(|run| self.send_prompt_recorded_at(&head, run)).collect()
    }
    pub(super) fn append_terminal(
        &self,
        ctx: &Context,
        incoming: Vec<Message>,
        owner: &TerminalEvidence,
    ) -> Result<Vec<Message>> {
        self.append_owned(ctx, incoming, Some(owner), None, None)
    }
    pub(super) fn append_owned(
        &self,
        ctx: &Context,
        incoming: Vec<Message>,
        owner: Option<&TerminalEvidence>,
        only_missing_role: Option<&str>,
        send_admission_key: Option<&str>,
    ) -> Result<Vec<Message>> {
        self.with_head(ctx, |head| {
            self.append_at(ctx, &head, incoming, owner, only_missing_role, send_admission_key)
        })
    }

    pub(super) fn append_import(
        &self,
        ctx: &Context,
        incoming: Vec<Message>,
        begin_mutation: impl FnOnce() -> Result<()>,
    ) -> Result<Option<Vec<Message>>> {
        self.with_head(ctx, |head| {
            // HEAD has no ID summary. Resolve live rows so a removed message
            // cannot claim the mirror. Only import writes pay for the replay.
            if head.revision != 0
                && self.state(&head)?.iter().any(|row| {
                    !codevalanche_conversation_import::is_import_message_id(&row.message.id)
                })
            {
                return Ok(None);
            }
            begin_mutation()?;
            self.append_at(ctx, &head, incoming, None, None, None).map(Some)
        })
    }

    pub fn remove_runs(&self, ctx: &Context, runs: &[String]) -> Result<Vec<Message>> {
        self.with_head(ctx, |h| {
            let refs = runs.iter().map(String::as_str).collect::<Vec<_>>();
            let selected = self.selected(&h, &[], &refs, &[])?;
            let removed = selected
                .iter()
                .map(|r| r.message.clone())
                .collect::<Vec<_>>();
            let (ops, _) = plan(&selected, Vec::new());
            self.publish(ctx, &h, selected.clone(), ops, &selected)?;
            crate::search::record_delta(&removed, &[]);
            Ok(removed)
        })
    }
    pub(crate) fn update_turn<T>(
        &self,
        ctx: &Context,
        run: &str,
        ids: &[&str],
        update: impl FnOnce(Vec<Message>) -> Result<(Vec<Message>, T)>,
    ) -> Result<T> {
        self.with_head(ctx, |h| {
            let selected = self.selected(&h, ids, &[run], &[])?;
            let (next, result) = update(selected.iter().map(|r| r.message.clone()).collect())?;
            let (ops, put) = plan(&selected, next);
            self.publish(ctx, &h, selected.clone(), ops, &selected)?;
            crate::search::record_delta(
                &selected
                    .iter()
                    .map(|r| r.message.clone())
                    .collect::<Vec<_>>(),
                &put,
            );
            Ok(result)
        })
    }
    pub(super) fn inspect_turn<T>(
        &self,
        ctx: &Context,
        run: &str,
        ids: &[&str],
        read: impl FnOnce(Vec<Message>) -> Result<T>,
    ) -> Result<T> {
        self.with_head(ctx, |h| {
            read(
                self.selected(&h, ids, &[run], &[])?
                    .into_iter()
                    .map(|r| r.message)
                    .collect(),
            )
        })
    }
    fn publish(
        &self,
        ctx: &Context,
        h: &Head,
        mut rows: Vec<Row>,
        mut operations: Vec<Operation>,
        selected: &[Row],
    ) -> Result<()> {
        if operations.is_empty() {
            return Ok(());
        }
        let revision = h
            .revision
            .checked_add(1)
            .filter(|r| *r <= 9007199254740991)
            .ok_or_else(|| fail("conversation_message_store_revision_exhausted"))?;
        let batch = ctx.next_id();
        if uuid::Uuid::parse_str(&batch).is_err() {
            return Err(fail("conversation_message_store_batch_id_invalid"));
        }
        let ptr = |i: usize| Pointer {
            revision,
            batch_id: batch.clone(),
            page: i / 128,
            offset: i % 128,
        };
        let mut staged: BTreeMap<(String, String), Option<Pointer>> = BTreeMap::new();
        let mut bodies = BTreeSet::new();
        let mut held = BTreeMap::new();
        let mut released = BTreeMap::new();
        let mut future = rows.clone();
        for (i, op) in operations.iter().enumerate() {
            apply(&mut future, op, &ptr(i))?;
        }
        let mut after = selected
            .iter()
            .map(|r| (r.message.id.clone(), None))
            .collect::<BTreeMap<String, Option<Row>>>();
        for row in &future {
            after.insert(row.message.id.clone(), Some(row.clone()));
        }
        let first = |key: &str| -> Result<Option<Pointer>> {
            Ok(self
                .pending_rows(h, key, 1, &after)?
                .into_iter()
                .next()
                .map(|r| r.order))
        };
        let mut insertions: BTreeMap<String, Pointer> = BTreeMap::new();
        for (i, op) in operations.iter_mut().enumerate() {
            let id = match op {
                Operation::Put { message, .. } => message.id.clone(),
                Operation::Remove { id } => id.clone(),
            };
            let before = selected
                .iter()
                .find(|r| r.message.id == id)
                .map(|r| &r.message);
            if let Some(b) = before {
                if let Some(k) = pending(b) {
                    bodies.insert(k);
                }
                if b.run_id.is_some() {
                    released.insert(runkey(b), ptr(i));
                }
            }
            match op {
                Operation::Remove { .. } => {}
                Operation::Put {
                    message,
                    at,
                    previous_pending,
                } => {
                    if let Some(k) = pending(message) {
                        bodies.insert(k.clone());
                        if at.is_none() {
                            *previous_pending = insertions.get(&k).cloned().or(first(&k)?);
                            insertions.insert(k, ptr(i));
                        }
                    }
                    if message.run_id.is_some() {
                        held.insert(runkey(message), ptr(i));
                    }
                }
            }
            staged.insert(("id".into(), id), Some(ptr(i)));
        }
        for (k, p) in released {
            if !held.contains_key(&k) {
                staged.insert(("run".into(), k), Some(p));
            }
        }
        for (k, p) in held {
            staged.insert(("run".into(), k), Some(p));
        }
        for k in bodies {
            let current = insertions.get(&k).cloned().or(first(&k)?);
            if current != self.index(h, "body", &k)? {
                staged.insert(("body".into(), k), current);
            }
        }
        for (page, chunk) in operations.chunks(128).enumerate() {
            write(
                &self.file(&format!("pages/{revision}-{batch}-{page}.json"), true)?,
                &Page {
                    format: "codevalanche.conversation-messages.page".into(),
                    v: 2,
                    workspace_id: self.wid.into(),
                    conversation_id: self.cid.into(),
                    revision,
                    batch_id: batch.clone(),
                    page,
                    operations: chunk.to_vec(),
                },
            )?;
        }
        write(
            &self.file(&format!("commits/{revision}.json"), true)?,
            &Commit {
                format: "codevalanche.conversation-messages.commit".into(),
                v: 2,
                workspace_id: self.wid.into(),
                conversation_id: self.cid.into(),
                revision,
                batch_id: batch.clone(),
                previous_batch_id: h.batch_id.clone(),
                page_count: operations.len().div_ceil(128),
                operation_count: operations.len(),
            },
        )?;
        for ((domain, k), current) in staged {
            let previous = self.index(h, &domain, &k)?;
            write(
                &self.index_file(&domain, &k)?,
                &Index {
                    format: "codevalanche.conversation-messages.index".into(),
                    v: 2,
                    workspace_id: self.wid.into(),
                    conversation_id: self.cid.into(),
                    domain,
                    key: k,
                    written: Stamp {
                        revision,
                        batch_id: batch.clone(),
                    },
                    current,
                    previous,
                },
            )?;
        }
        let due = (h.revision != 0 && h.tail_operations.is_none())
            || revision - h.checkpoint.as_ref().map_or(0, |r| r.revision) >= 32
            || h.tail_operations.unwrap_or(0) + operations.len() >= 1024;
        let checkpoint = if due {
            rows = self.state(h)?;
            for (i, op) in operations.iter().enumerate() {
                apply(&mut rows, op, &ptr(i))?;
            }
            Some(checkpoint::write(
                self,
                revision,
                &batch,
                &rows,
                h.checkpoint.as_ref(),
            )?)
        } else {
            h.checkpoint.clone()
        };
        let head = Head {
            format: h.format.clone(),
            v: 2,
            workspace_id: self.wid.into(),
            conversation_id: self.cid.into(),
            revision,
            batch_id: Some(batch),
            checkpoint,
            tail_operations: Some(if due {
                0
            } else {
                h.tail_operations.unwrap_or(0) + operations.len()
            }),
        };
        write(&self.file("HEAD.json", true)?, &head)
    }
}
fn pending(m: &Message) -> Option<String> {
    (m.role == "user" && m.run_id.as_ref().is_none_or(|r| r.trim().is_empty()))
        .then(|| hash(m.body.trim().to_utf8_lossy()))
}
fn runkey(m: &Message) -> String {
    serde_json::to_string(&[m.run_id.as_deref().unwrap_or(""), m.role.as_str()]).unwrap()
}
fn apply(rows: &mut Vec<Row>, op: &Operation, ptr: &Pointer) -> Result<()> {
    match op {
        Operation::Remove { id } => {
            let i = rows
                .iter()
                .position(|r| r.message.id == *id)
                .ok_or_else(|| fail("conversation_message_store_remove_missing"))?;
            rows.remove(i);
        }
        Operation::Put { message, at, .. } => {
            if let Some(at) = at {
                let row = rows
                    .iter_mut()
                    .find(|r| r.message.id == message.id)
                    .filter(|r| r.order == *at)
                    .ok_or_else(|| fail("conversation_message_store_order_mismatch"))?;
                row.message = message.clone();
            } else {
                rows.retain(|r| r.message.id != message.id);
                rows.push(Row {
                    message: message.clone(),
                    order: ptr.clone(),
                });
            }
        }
    }
    Ok(())
}
fn plan(selected: &[Row], next: Vec<Message>) -> (Vec<Operation>, Vec<Message>) {
    let mut cursor = 0;
    let mut positions = Vec::new();
    let mut appended = Vec::new();
    let mut ordered = Vec::new();
    for m in next {
        if let Some(i) = (cursor..selected.len()).find(|i| selected[*i].message.id == m.id) {
            positions.push(i);
            ordered.push(m);
            cursor = i + 1;
        } else {
            appended.push(m)
        }
    }
    ordered.extend(appended);
    let survivors = dedupe_survivors(ordered);
    let kept = survivors
        .iter()
        .filter_map(|(source, m)| positions.get(*source).map(|i| (*i, m)))
        .collect::<BTreeMap<_, _>>();
    let final_appended = survivors
        .iter()
        .filter(|(source, _)| *source >= positions.len())
        .map(|(_, m)| m)
        .collect::<Vec<_>>();
    let mut ops = Vec::new();
    for (i, r) in selected.iter().enumerate() {
        if !kept.contains_key(&i) && !final_appended.iter().any(|m| m.id == r.message.id) {
            ops.push(Operation::Remove {
                id: r.message.id.clone(),
            })
        }
    }
    for (i, m) in kept {
        if *m != selected[i].message {
            ops.push(Operation::Put {
                message: m.clone(),
                at: Some(selected[i].order.clone()),
                previous_pending: None,
            })
        }
    }
    for m in final_appended {
        ops.push(Operation::Put {
            message: m.clone(),
            at: None,
            previous_pending: None,
        })
    }
    (ops, survivors.into_iter().map(|(_, m)| m).collect())
}
pub fn heads(root: &Path, wid: &str, store: &str) -> Result<Vec<Head>> {
    let directory = path(
        root,
        &format!(".creator/conversation-messages-v2/{store}"),
        false,
    )?;
    let entries = match std::fs::read_dir(directory) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut names = entries
        .map(|r| r.map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<Vec<_>>>()?;
    names.retain(|s| valid_key(s));
    names.sort();
    let mut result = Vec::new();
    for name in names {
        let h: Option<Head> = read(&path(
            root,
            &format!(".creator/conversation-messages-v2/{store}/{name}/HEAD.json"),
            false,
        )?)?;
        if let Some(h) = h {
            if h.workspace_id != wid || key(&h.conversation_id) != name {
                return Err(fail(
                    "conversation_message_store_directory_binding_mismatch",
                ));
            }
            Store::new(root, wid, &h.conversation_id, store)?.head()?;
            result.push(h)
        }
    }
    Ok(result)
}
pub fn all(root: &Path, wid: &str, store: &str) -> Result<Vec<Message>> {
    let mut rows = Vec::new();
    for h in heads(root, wid, store)? {
        rows.extend(
            Store::new(root, wid, &h.conversation_id, store)?
                .state(&h)?
                .into_iter()
                .map(|r| r.message),
        );
    }
    Ok(rows)
}
#[cfg(test)]
mod rollback_tests {
    use super::*;

    fn reads<T: serde::de::DeserializeOwned>(json: &str) {
        if let Err(error) = serde_json::from_str::<T>(json) {
            panic!(
                "an older version refuses a record with a field from a newer one: {error}: {json}"
            );
        }
    }

    #[test]
    fn a_record_with_a_field_from_a_newer_version_is_still_read() {
        let pointer = r#"{"revision":1,"batchId":"b","page":0,"offset":0,"addedLater":1}"#;
        reads::<Pointer>(pointer);
        reads::<CheckpointRef>(r#"{"revision":1,"batchId":"b","sha256":"00","addedLater":1}"#);
        reads::<Stamp>(r#"{"revision":1,"batchId":"b","addedLater":1}"#);
        reads::<Head>(
            r#"{"format":"codevalanche.conversation-messages.head","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","checkpoint":{"revision":1,"batchId":"b","sha256":"00","addedLater":1},"addedLater":{"any":"shape"}}"#,
        );
        reads::<Commit>(
            r#"{"format":"codevalanche.conversation-messages.commit","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","previousBatchId":null,"pageCount":1,"operationCount":1,"addedLater":1}"#,
        );
        reads::<Page>(
            r#"{"format":"codevalanche.conversation-messages.page","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","page":0,"operations":[{"kind":"remove","id":"m1","addedLater":true}],"addedLater":1}"#,
        );
        reads::<Index>(&format!(
            r#"{{"format":"codevalanche.conversation-messages.index","v":2,"workspaceId":"w","conversationId":"c","domain":"d","key":"k","written":{{"revision":1,"batchId":"b","addedLater":1}},"current":{pointer},"previous":null,"addedLater":1}}"#
        ));
    }

    #[test]
    fn a_record_still_needs_every_field_it_had() {
        // Tolerating what is new is not tolerating what is missing.
        assert!(serde_json::from_str::<Commit>(
            r#"{"format":"codevalanche.conversation-messages.commit","v":2}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Page>(
            r#"{"format":"codevalanche.conversation-messages.page","v":2,"workspaceId":"w","conversationId":"c","revision":1,"batchId":"b","page":0,"operations":[{"kind":"renamed"}]}"#
        )
        .is_err());
    }
}
