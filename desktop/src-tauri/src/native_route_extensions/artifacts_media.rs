//! Only the Pages board's image and PDF list. Never authorize an open from
//! this cache: all reads of file contents still resolve their record anew.
use super::{artifact_kind, documents, recorded, replies::{ArtifactList, ArtifactRow, Flag, Omit, RecordedMedia}, safe_artifact_path, Kind, Record};
use codevalanche_projects::{fs, git, pages, registry, ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::{
    collections::{BTreeSet, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
};

#[derive(PartialEq)]
struct Project {
    tenant: String,
    owner: String,
    workspace: String,
    created: Value,
    metadata: PathBuf,
    root: PathBuf,
}

#[derive(PartialEq)]
struct History {
    fixed: Vec<Option<String>>,
    heads: Vec<(String, Option<String>)>,
}

impl History {
    fn read(project: &Project) -> Option<Self> {
        let directory = project.metadata.join(".creator");
        let fixed = [
            "activity.json", "assistant-history.json", "agent-loops.json",
            "conversation-messages.json", "archive-deletions.json", "conversations.json",
        ].into_iter().map(|name| fs::verified_file_revision(&directory.join(name)))
            .collect::<ProjectsResult<_>>().ok()?;
        let heads = codevalanche_conversations::messages::journal::publication_revisions(&project.metadata).ok()?;
        Some(Self { fixed, heads })
    }
}

// No record reads the text of a message. Avoid re-encoding that text and
// parsing it back to JSON. Keep the original serializer when a UTF-16
// surrogate could affect whether the whole message can be represented.
pub(super) fn message_fields(mut message: codevalanche_conversations::messages::Message) -> Option<Value> {
    if !message.body.units().iter().any(|&unit| (0xd800..=0xdfff).contains(&unit)) {
        message.body = Default::default();
    }
    serde_json::to_value(message).ok()
}

fn media_path(row: &Record) -> Option<String> {
    let path = safe_artifact_path(&row.path)?;
    (artifact_kind(&path) == Some(Kind::Image) || path.to_ascii_lowercase().ends_with(".pdf")).then_some(path)
}

// Include absent files and both possible places. Delivery from a disappearing
// worktree can change the answer even with an unchanged message journal.
type Targets = Vec<(String, BTreeSet<String>)>;
type Physical = Vec<(Option<Value>, Vec<Option<String>>)>;

fn physical(ctx: &ProjectsContext, manifest: &Value, project: &Project, targets: &Targets) -> Option<Physical> {
    let mut result = Vec::new();
    for (chat, paths) in targets {
        let copy = git::agent_copy_root(ctx, manifest, chat);
        let identity = match &copy {
            Some(root) => Some(registry::capture_folder_identity(root)?),
            None => None,
        };
        let mut files = Vec::new();
        for root in std::iter::once(&project.root).chain(copy.iter()) {
            for path in paths {
                let file = fs::checked_path(root, path, false).ok()?;
                files.push(fs::verified_file_revision(&file).ok()?);
            }
        }
        result.push((identity, files));
    }
    Some(result)
}

struct Entry {
    project: Project,
    history: History,
    chats: Vec<String>,
    scopes: Vec<Option<String>>,
    targets: Targets,
    physical: Physical,
    revision: String,
    documents: Vec<ArtifactRow>,
}

impl Entry {
    fn current(&self, ctx: &ProjectsContext, manifest: &Value) -> bool {
        History::read(&self.project).as_ref() == Some(&self.history)
            && pages::file_scope_revisions(ctx, &self.project.workspace, &self.chats).ok().as_ref() == Some(&self.scopes)
            && physical(ctx, manifest, &self.project, &self.targets).as_ref() == Some(&self.physical)
    }

    fn result(&self, previous: Option<&String>) -> RecordedMedia {
        let same = previous == Some(&self.revision);
        RecordedMedia {
            ok: Flag, workspace_id: self.project.workspace.clone(), media_revision: Omit(Some(self.revision.clone())),
            unchanged: Omit(same.then_some(Flag)), documents: Omit((!same).then(|| self.documents.clone())),
        }
    }
}

// One handler per profile. No message bodies or histories are retained.
// Entries are bounded; eviction or an unverifiable source always means a read.
#[derive(Default)]
pub(super) struct Cache(Mutex<VecDeque<Arc<Entry>>>);

impl super::Artifacts {
    // Match only the two exact board requests. Other queries still go
    // through the normal artifact handler, including its scope checks.
    pub(super) fn board_request(
        &self, session: &super::AdmittedSession, workspace: &str,
        query: &std::collections::BTreeMap<String, String>,
    ) -> Option<super::ExtensionResponse> {
        let index = query.len() == 2 && query.get("includePages").is_some_and(|v| v == "only");
        let previous = query.get("ifMediaRevision");
        if !index && (query.get("recordedMedia").map(String::as_str) != Some("1")
            || previous.is_some_and(|v| v.chars().count() > 64)
            || query.keys().any(|key| !matches!(key.as_str(), "expectedWorkspaceId" | "recordedMedia" | "ifMediaRevision")))
        {
            return None;
        }
        let ctx = match self.context(session) {
            Ok(ctx) => ctx,
            Err(refusal) => return Some(refusal),
        };
        let error = |e| super::super::projects::response(codevalanche_projects::http::error_response(e));
        let board = match pages::BoardRead::open(&ctx, workspace) {
            Ok(board) => board,
            Err(e) => return Some(error(e)),
        };
        if index {
            return Some(match board.index() {
                Ok((rows, boards)) => super::read_reply(ArtifactList {
                    ok: Flag, workspace_id: workspace.into(), documents: Vec::new(), can_open_externally: super::can_open(),
                    pages_at_limit: Omit(Some(rows.len() >= pages::MAX_PAGES)),
                    pages: Omit(Some(rows)), boards: Omit(Some(boards)),
                }),
                Err(e) => error(e),
            });
        }
        Some(match self.media.read(&ctx, &board, workspace, previous) {
            Ok(result) => super::read_reply(result),
            Err(_) => super::refused(true),
        })
    }
}

impl Cache {
    fn read(
        &self, ctx: &ProjectsContext, board: &pages::BoardRead<'_>, workspace: &str, previous: Option<&String>,
    ) -> ProjectsResult<RecordedMedia> {
        let manifest = board.manifest();
        // Without a revision: the next refresh reads the list again.
        let unverified = |documents| RecordedMedia {
            ok: Flag, workspace_id: workspace.into(), media_revision: Omit(None),
            unchanged: Omit(None), documents: Omit(Some(documents)),
        };
        let project = Project {
            tenant: ctx.tenant_id.clone(),
            owner: ctx.owner_id.clone(),
            workspace: workspace.into(),
            created: manifest["createdAt"].clone(),
            metadata: ctx.metadata_root(manifest)?,
            root: ctx.root(manifest)?,
        };
        // The route has already authorized this request. Never hold the lock over I/O.
        let prior = self.0.lock().unwrap_or_else(|e| e.into_inner())
            .iter().find(|row| row.project == project).cloned();
        if let Some(entry) = prior.filter(|row| row.current(ctx, manifest)) {
            return Ok(entry.result(previous));
        }
        let history = History::read(&project);
        let mut chats = Vec::new();
        let mut scopes = None;
        let mut files = None;
        let mut records = recorded(ctx, manifest, workspace, Some(&project.metadata), |ids, rows| {
            let mut all: BTreeSet<_> = ids.iter().cloned().collect();
            // The older history documents can name chats outside the message journal.
            all.extend(rows.iter().filter(|row| media_path(row).is_some()).map(|row| row.conversation_id.clone()));
            chats.extend(all);
            // Message migration may create the store. Open it afterwards.
            let view = files.insert(board.files()?);
            scopes = view.revisions(&chats).ok();
            view.files_left(ids)
        })?;
        let mut paths = std::collections::BTreeMap::<_, BTreeSet<_>>::new();
        records.retain(|row| {
            let Some(path) = media_path(row) else { return false };
            paths.entry(row.conversation_id.clone()).or_default().insert(path);
            true
        });
        let targets = paths.into_iter().collect();
        let places = physical(ctx, manifest, &project, &targets);
        let documents = documents(ctx, manifest, workspace, records, "", files.as_ref())?;
        if let (Some(history), Some(scopes), Some(physical)) = (history, scopes, places) {
            let entry = Entry {
                project, history, chats, scopes, targets, physical,
                revision: uuid::Uuid::new_v4().to_string(), documents,
            };
            // Every fact was captured before its corresponding read. If a
            // writer raced it, don't certify the result for the next refresh.
            if entry.current(ctx, manifest) {
                let result = entry.result(None);
                let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
                cache.retain(|row| row.project != entry.project);
                if cache.len() >= 512 {
                    cache.pop_front();
                }
                cache.push_back(Arc::new(entry));
                return Ok(result);
            }
            return Ok(unverified(entry.documents));
        }
        Ok(unverified(documents))
    }
}

#[cfg(test)]
thread_local! {
    static READS: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}
#[cfg(test)]
pub(super) fn observe_read() {
    READS.with(|count| count.set((count.get().0 + 1, count.get().1)));
}
#[cfg(test)]
pub(super) fn observe_messages(rows: usize) {
    READS.with(|count| count.set((count.get().0, count.get().1 + rows)));
}
#[cfg(test)]
pub(super) fn take_reads() -> (usize, usize) {
    READS.with(|count| count.take())
}
