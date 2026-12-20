//! A bounded witness of the actual sources read for Studio's newest slice.
//! Cached objects live in the renderer. The host keeps only physical facts.
use crate::{canonical_turns, Context, Result};
use codevalanche_projects::{fs::verified_file_revision, registry};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

pub(crate) const HEADER: &str = "x-codevalanche-transcript-source-revision";
pub(crate) const PROBES_HEADER: &str = "x-codevalanche-transcript-source-probes";
const MAX_FILES: usize = 96;
const MAX_WITNESSES: usize = 32;
type Files = BTreeMap<PathBuf, Option<String>>;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Scope {
    tenant: String,
    owner: String,
    workspace: String,
    conversation: String,
    root: PathBuf,
    profile: PathBuf,
}

impl Scope {
    pub(crate) fn read(ctx: &Context, workspace: &str, conversation: &str) -> Option<Self> {
        let manifest = registry::get_with_manifest_source(&ctx.projects, workspace).ok()?;
        ctx.projects
            .authorize_workspace(&manifest, "workspace.read")
            .ok()?;
        let root = ctx.projects.metadata_root(&manifest).ok()?;
        // The ordinary lease and physical guard cover the managed layout.
        // Retain the full read for external, legacy and draft layouts.
        if root != ctx.projects.workspace_dir(workspace).ok()?
            || manifest["gitManagement"] != "codevalanche"
        {
            return None;
        }
        Some(Self {
            tenant: ctx.projects.tenant_id.clone(),
            owner: ctx.projects.owner_id.clone(),
            workspace: workspace.into(),
            conversation: conversation.into(),
            root,
            profile: ctx.projects.profile_dir.clone(),
        })
    }

    fn observe_fixed(&self) {
        for file in [
            "workspace.json",
            "workspace-root.json",
            "conversations.json",
            "archive-deletions.json",
            "conversation-messages.json",
            "activity.json",
            "agent-loops.json",
            "assistant-history.json",
            "snapshots/index.json",
        ] {
            observe(&self.root.join(".creator").join(file));
        }
        observe(&self.root.join("registry-removed.json"));
        let base = self.profile.join("context-os");
        let identity = canonical_turns::Identity {
            tenant_id: self.tenant.as_str().into(),
            workspace_id: self.workspace.as_str().into(),
            conversation_id: self.conversation.as_str().into(),
        };
        for domain in [
            canonical_turns::Domains::Canonical,
            canonical_turns::Domains::Legacy,
        ] {
            match canonical_turns::paths(&base, &identity, domain) {
                Ok(paths) => observe(&paths.ledger_file),
                Err(_) => refuse(),
            }
        }
    }
}

struct Capture {
    root: PathBuf,
    files: Option<Files>,
}
thread_local! { static ACTIVE: RefCell<Option<Capture>> = const { RefCell::new(None) }; }

struct ActiveCapture;
impl Drop for ActiveCapture {
    fn drop(&mut self) {
        ACTIVE.with(|active| {
            active.borrow_mut().take();
        });
    }
}

pub(crate) fn observe(path: &Path) {
    ACTIVE.with(|active| {
        let mut active = active.borrow_mut();
        let Some(capture) = active.as_mut() else {
            return;
        };
        let Some(files) = capture.files.as_mut() else {
            return;
        };
        if files.contains_key(path) {
            return;
        }
        if files.len() == MAX_FILES {
            capture.files = None;
            return;
        }
        match verified_file_revision(path) {
            Ok(stamp) => {
                files.insert(path.to_owned(), stamp);
            }
            Err(_) => capture.files = None,
        }
    });
}

pub(crate) fn observe_snapshot(id: &str) {
    let root = ACTIVE.with(|active| active.borrow().as_ref().map(|capture| capture.root.clone()));
    if let Some(root) = root {
        observe(&root.join(".creator/snapshots").join(format!("{id}.json")));
    }
}

pub(crate) fn refuse() {
    ACTIVE.with(|active| {
        if let Some(capture) = active.borrow_mut().as_mut() {
            capture.files = None;
        }
    });
}

/// Some journal shapes already prove that the number of physical checks would
/// exceed the witness budget. Drop collection before walking those read paths.
pub(crate) fn need_at_least(additional: usize) {
    ACTIVE.with(|active| {
        if let Some(capture) = active.borrow_mut().as_mut() {
            if capture
                .files
                .as_ref()
                .is_some_and(|files| files.len().saturating_add(additional) > MAX_FILES)
            {
                capture.files = None;
            }
        }
    });
}

#[derive(Clone)]
struct Witness {
    scope: Scope,
    token: String,
    files: Files,
}
fn cache() -> &'static Mutex<VecDeque<Witness>> {
    static WITNESSES: OnceLock<Mutex<VecDeque<Witness>>> = OnceLock::new();
    WITNESSES.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn unchanged(files: &Files) -> bool {
    files.iter().all(|(file, expected)| {
        verified_file_revision(file).is_ok_and(|actual| actual == *expected)
    })
}

pub(crate) fn current(scope: &Scope, token: &str) -> Option<usize> {
    let witness = cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .find(|witness| &witness.scope == scope && witness.token == token)
        .cloned();
    witness
        .filter(|witness| unchanged(&witness.files))
        .map(|witness| witness.files.len())
}

pub(crate) fn capture<T>(
    scope: Scope,
    materialize: impl FnOnce() -> Result<T>,
) -> Result<(T, Option<String>)> {
    if ACTIVE.with(|active| active.borrow().is_some()) {
        return materialize().map(|value| (value, None));
    }
    ACTIVE.with(|active| {
        *active.borrow_mut() = Some(Capture {
            root: scope.root.clone(),
            files: Some(Files::new()),
        })
    });
    let _guard = ActiveCapture;
    scope.observe_fixed();
    let value = materialize()?;
    let files = ACTIVE.with(|active| active.borrow_mut().take().and_then(|capture| capture.files));
    let Some(files) = files.filter(unchanged) else {
        return Ok((value, None));
    };
    let token = uuid::Uuid::new_v4().to_string();
    let mut cache = cache().lock().unwrap_or_else(|p| p.into_inner());
    cache.retain(|witness| witness.scope != scope);
    if cache.len() >= MAX_WITNESSES {
        cache.pop_front();
    }
    cache.push_back(Witness {
        scope,
        token: token.clone(),
        files,
    });
    Ok((value, Some(token)))
}

/// The leased PATCH confirmed that its complete preimage matched the
/// renderer's list, and its only edit was readAt. That field is absent from
/// the transcript projection. Advance just the index fact on that receipt.
pub(crate) fn confirm_read(
    ctx: &Context,
    wid: &str,
    cid: &str,
    file: &Path,
    before: &str,
    after: &str,
) {
    let mut cache = cache().lock().unwrap_or_else(|p| p.into_inner());
    for witness in cache.iter_mut().filter(|w| {
        w.scope.workspace == wid
            && w.scope.conversation == cid
            && w.scope.tenant == ctx.projects.tenant_id
            && w.scope.owner == ctx.projects.owner_id
            && w.scope.profile == ctx.projects.profile_dir
    }) {
        if let Some(revision) = witness.files.get_mut(file) {
            if revision.as_deref() == Some(before) {
                *revision = Some(after.into());
            }
        }
    }
}
