//! Explicit file selection is bound to the exact manifest the person saw.
//! Identity is an index in that revision, never a caller-provided file path.
use super::*;

#[derive(Debug, Serialize)]
pub struct UndoChoices {
    pub revision: String,
    pub changes: Vec<TurnChange>,
    pub selectable: Vec<usize>,
}

impl TurnStore {
    fn selection_revision(&self, id: &str) -> FsResult<String> {
        let limits =
            FsLimits { max_file_bytes: self.limits.max_journal_record_bytes as u64, ..self.limits };
        crate::meta::hash_file(&self.manifest(id)?, &limits)
    }

    pub fn undo_choices(&self, id: &str) -> FsResult<UndoChoices> {
        let _guard = self.guard(clock_ms())?;
        self.require_no_pending()?;
        let snapshot = self.read(id)?;
        if snapshot.record.status != TurnStatus::Complete {
            return Err(state_error("turn is not complete"));
        }
        let selectable = snapshot
            .record
            .changes
            .iter()
            .enumerate()
            .filter_map(|(i, c)| selectable(&snapshot, c).then_some(i))
            .collect();
        Ok(UndoChoices {
            revision: self.selection_revision(id)?,
            changes: snapshot.record.changes,
            selectable,
        })
    }

    pub fn undo_selected(
        &self,
        id: &str,
        now_ms: i64,
        revision: &str,
        indices: &[usize],
    ) -> FsResult<TurnRecord> {
        self.transition(
            id,
            TurnStatus::Complete,
            TurnStatus::Undone,
            now_ms,
            Some((revision, indices)),
        )
    }

    pub(super) fn select_paths(
        &self,
        snapshot: &Snapshot,
        requested: Option<(&str, &[usize])>,
    ) -> FsResult<BTreeSet<PathBuf>> {
        let Some((revision, indices)) = requested else {
            return Ok(snapshot.record.undone_selection.clone());
        };
        if indices.is_empty()
            || indices.len() > snapshot.record.changes.len()
            || revision != self.selection_revision(&snapshot.record.id)?
        {
            return Err(FsError::new(FsErrorCode::StaleBaseline, "the selection is out of date"));
        }
        let mut selected = BTreeSet::new();
        for index in indices {
            let change =
                snapshot.record.changes.get(*index).ok_or_else(|| state_error("unknown change"))?;
            if !selectable(snapshot, change) || !selected.insert(change.path.clone()) {
                return Err(state_error("invalid selection"));
            }
        }
        Ok(selected)
    }
}

// Directory moves, links and changes requiring a parent to be created or
// removed stay with whole-turn Undo. A rename is always one indivisible pair.
fn selectable(snapshot: &Snapshot, change: &TurnChange) -> bool {
    let Some(after) = snapshot.after.as_ref() else { return false };
    let file = |path: &Path| {
        let a = snapshot.before.get(path);
        let b = after.get(path);
        a != b
            && a.into_iter().chain(b).all(|node| node.kind == NodeKind::File)
            && !is_internal_path(path)
            && !is_volatile(&snapshot.volatile, path)
            && in_scope(path, &snapshot.record.scope)
            && SafeRelPath::parse(path).is_ok()
            && path.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty()).all(|p| {
                snapshot.before.get(p) == after.get(p)
                    && after.get(p).is_some_and(|n| n.kind == NodeKind::Directory)
            })
    };
    if !file(&change.path) {
        return false;
    }
    match (change.kind.as_str(), &change.from_path) {
        ("renamed", Some(from)) => {
            file(from)
                && !after.contains_key(from)
                && !snapshot.before.contains_key(&change.path)
                && snapshot.before.get(from) == after.get(&change.path)
        }
        ("modified" | "created" | "deleted", None) => true,
        _ => false,
    }
}

pub(super) fn selected_restore_paths(
    snapshot: &Snapshot,
    selected: &BTreeSet<PathBuf>,
) -> FsResult<BTreeSet<PathBuf>> {
    // Not `selectable`: `select_paths` holds the person to it, while an Undo that
    // kept later edits may also have taken back new folders and what they hold.
    let changed: BTreeSet<&Path> = snapshot.record.changes.iter().map(|c| c.path.as_path()).collect();
    let mut paths = BTreeSet::new();
    let mut found = 0;
    for change in &snapshot.record.changes {
        if !selected.contains(&change.path) {
            continue;
        }
        found += 1;
        for path in std::iter::once(&change.path).chain(change.from_path.iter()) {
            paths.extend(
                path.ancestors()
                    .filter(|p| !p.as_os_str().is_empty())
                    // A folder that was kept is already where Redo wants it.
                    .filter(|p| *p == path.as_path() || !changed.contains(p) || selected.contains(*p))
                    .map(Path::to_path_buf),
            );
        }
    }
    if found != selected.len() || found == 0 {
        return Err(state_error("missing selected change"));
    }
    Ok(paths)
}
