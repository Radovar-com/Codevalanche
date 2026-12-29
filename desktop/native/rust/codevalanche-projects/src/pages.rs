//! Publish from the authenticated run's working copy into the owning project's durable page registry.
use crate::{
    files::lease::DirectoryLease,
    fs, registry, ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Map, Value};
use std::{
    io::Read,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[path = "pages_store.rs"]
mod store;
use store::{Author, Call, Page, Pending};

pub const MAX_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PAGES: usize = 200;
const MAX_VERSIONS: usize = 50;
const MAX_CALLS: usize = 6;

fn missing() -> ProjectsError {
    ProjectsError::new(
        404,
        "page_not_found",
        "This page could not be found in this project.",
    )
}
fn invalid(message: &str) -> ProjectsError {
    ProjectsError::new(400, "invalid_publication", message)
}
// Keep status, code and diagnostic intact for agents and earlier clients.
// Studio uses only this additional reason to choose translated text.
fn invalid_issue(issue: &'static str, legacy: &'static str) -> ProjectsError {
    invalid(legacy).with_details(json!({"pageIssue": issue}))
}
fn scope(ctx: &ProjectsContext, id: &str, action: &str) -> ProjectsResult<PathBuf> {
    let manifest = registry::read_manifest_raw(ctx, id)?;
    ctx.authorize_workspace(&manifest, action)?;
    ctx.workspace_dir(id)
}

#[path = "pages_journal.rs"]
mod journal;

#[path = "pages_location.rs"]
mod location;
use location::{open_store, storage_root};

fn id(raw: &str) -> ProjectsResult<Uuid> {
    Uuid::parse_str(raw)
        .ok()
        .filter(|id| id.to_string() == raw)
        .ok_or_else(missing)
}

fn too_large() -> ProjectsError {
    invalid_issue("page_too_large", "The page exceeds the 2 MiB size limit.")
}

fn empty_page() -> ProjectsError {
    invalid_issue("page_empty", "The page body is empty.")
}

fn validate_page_check(html: &str, checks: &Value) -> ProjectsResult<()> {
    if checks["emptyBody"] == true || html.trim().is_empty() {
        return Err(empty_page());
    }
    if checks["bytes"].as_u64() != Some(html.len() as u64) {
        return Err(invalid_issue("page_check_mismatch", "The page check does not describe this document."));
    }
    Ok(())
}

fn document(root: &Path, relative: &str) -> ProjectsResult<String> {
    let path = fs::checked_path(root, relative, false)?;
    let mut file = fs::open_verified(&path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(invalid_issue("page_html", "Choose a regular HTML file in the working folder."));
    }
    if meta.len() > MAX_BYTES as u64 {
        return Err(too_large());
    }
    let changed = || invalid("The file changed while it was being read. Try publishing again.");
    let before = crate::file_identity::file_signature_parts(&file).ok_or_else(changed)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.by_ref()
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Err(too_large());
    }
    let current = fs::open_verified(&fs::checked_path(root, relative, false)?)?;
    if before.1 == 0
        || crate::file_identity::file_signature_parts(&current) != Some(before)
        || crate::file_identity::file_signature_parts(&file) != Some(before)
        || bytes.len() as u64 != meta.len()
    {
        return Err(changed());
    }
    let invalid_encoding = || invalid_issue("page_html", "Choose a UTF-8 HTML text file.");
    if bytes.contains(&0) {
        return Err(invalid_encoding());
    }
    String::from_utf8(bytes).map_err(|_| invalid_encoding())
}

#[path = "pages_request.rs"]
mod request;
use request::{CallIdentity, Request};

struct Writer {
    _mutation: crate::files::MutationGuard,
    lease: DirectoryLease,
    root: PathBuf,
}

fn writer(ctx: &ProjectsContext, workspace_id: &str) -> ProjectsResult<Writer> {
    // Queue in-process writers before taking the cross-process lease, in deletion's lock order.
    let _mutation = crate::files::mutation_lock();
    let manifest = registry::read_manifest_raw(ctx, workspace_id)?;
    ctx.authorize_workspace(&manifest, "workspace.edit")?;
    let workspace = ctx.workspace_dir(workspace_id)?;
    // Publishing into a legacy adopted project is also a project open. Migrate its metadata
    // through the registry owner so a later direct Delete finds the sidecar manifest.
    if !workspace.try_exists()? {
        return Err(invalid("Reopen this project before publishing a page."));
    }
    if manifest["gitManagement"] == "external_read_only" {
        let sidecar = fs::checked_path(&workspace, ".creator/workspace.json", false)?;
        if !sidecar.try_exists()? {
            registry::get_read(ctx, workspace_id, manifest)?;
        }
    }
    // Deletion takes this same registry lease before it relocates project metadata.
    let lease = DirectoryLease::workspace_at(ctx, &workspace)?;
    scope(ctx, workspace_id, "workspace.edit")?;
    let root = storage_root(&workspace, workspace_id, true)?.ok_or_else(store::corrupt)?;
    journal::saves(&root, workspace_id)?;
    journal::deletion(&root, workspace_id)?;

    Ok(Writer {
        _mutation,
        lease,
        root,
    })
}
fn require_agent_base(root: &Path, page: &Page, request: &Request<'_>) -> ProjectsResult<()> {
    if request.base_version != Some(page.latest_version) {
        return Err(ProjectsError::new(409, "page_version_conflict", format!(
            "Call codevalanche_page_read for version {}. Reapply only the requested change and publish with base_version {}.",
            page.latest_version, page.latest_version
        )));
    }
    if person::has_draft(root, page.page_id, page.latest_version)? {
        return Err(ProjectsError::new(409, "page_draft_active",
            "This page has a pending edit. Wait for it to be saved, then call codevalanche_page_read again."));
    }
    Ok(())
}

// Kept for native callers which already publish a version without a browser checker.
pub fn publish(
    ctx: &ProjectsContext,
    workspace_id: &str,
    conversation_id: &str,
    agent: &str,
    run_id: &str,
    call_id: &str,
    run_root: &Path,
    arguments: &Map<String, Value>,
) -> ProjectsResult<Value> {
    let request = Request::parse(arguments)?;
    publish_inner(ctx, workspace_id, &Origin::agent(conversation_id, agent, run_id, call_id), &request, Source::File(run_root))
}

pub fn publish_checked(
    ctx: &ProjectsContext,
    workspace_id: &str,
    conversation_id: &str,
    agent: &str,
    run_id: &str,
    call_id: &str,
    run_root: &Path,
    arguments: &Map<String, Value>,
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let request = Request::parse(arguments)?;
    let identity = CallIdentity::from_request(&request, conversation_id, agent, run_id, call_id)?;
    {
        let Writer { root, .. } = &writer(ctx, workspace_id)?;
        let run = store::run(root, &identity.run_key)?;
        if let Some(receipt) = identity.replay(root, workspace_id, &run)? {
            return Ok(receipt);
        }
        if let Some(page_id) = request.page {
            let page = store::page(root, workspace_id, page_id)?;
            require_agent_base(root, &page, &request)?;
        }
    }
    let html = document(run_root, &request.path)?;
    let checks = check(&html)?;
    validate_page_check(&html, &checks)?;
    publish_inner(ctx, workspace_id, &Origin::agent(conversation_id, agent, run_id, call_id), &request, Source::Checked(html, checks))
}

/// Who a publication is from: an agent's tool call, or a person's click in
/// Studio (spec 5.1 `by: {kind: "person"}`). Both take the one publication
/// path; a click's request id is its call, so a repeated click replays.
struct Origin<'a> {
    conversation_id: &'a str,
    agent: &'a str,
    run_id: &'a str,
    call_id: &'a str,
    by: Value,
    author: Author,
    created_by_run: Option<&'a str>,
}
impl<'a> Origin<'a> {
    fn agent(conversation_id: &'a str, agent: &'a str, run_id: &'a str, call_id: &'a str) -> Self {
        Self {
            conversation_id,
            agent,
            run_id,
            call_id,
            by: json!({"kind":"agent","conversationId":conversation_id,"agent":agent}),
            author: Author { conversation_id: Some(conversation_id.into()), agent: agent.into() },
            created_by_run: Some(run_id),
        }
    }
    /// Each click is its own run, so no turn limit applies to a person.
    fn person(request_id: &'a str, by: Value) -> Self {
        Self {
            conversation_id: PERSON,
            agent: PERSON,
            run_id: request_id,
            call_id: request_id,
            by,
            author: Author { conversation_id: None, agent: PERSON.into() },
            created_by_run: None,
        }
    }
}
/// The author a person's own page or version shows (`by.kind`, `createdBy.agent`).
pub const PERSON: &str = "person";

enum Source<'a> {
    File(&'a Path),
    Checked(String, Value),
    Edit { base: u64, html: String, checks: Value },
}

fn publish_inner(
    ctx: &ProjectsContext,
    workspace_id: &str,
    origin: &Origin<'_>,
    request: &Request<'_>,
    source: Source<'_>,
) -> ProjectsResult<Value> {
    let identity = CallIdentity::from_request(request, origin.conversation_id, origin.agent, origin.run_id, origin.call_id)?;
    let Writer {
        _mutation,
        lease,
        root,
    } = writer(ctx, workspace_id)?;
    let mut run = store::run(&root, &identity.run_key)?;
    if let Some(receipt) = identity.replay(&root, workspace_id, &run)? {
        return Ok(receipt);
    }
    let CallIdentity {
        run_key,
        call_key,
        args_hash,
    } = identity;
    let now = ctx.timestamp()?;
    let mut page = if let Some(id) = request.page {
        let page = store::page(&root, workspace_id, id)?;
        // Validate after replay, inside the writer lease. An edit might have
        // landed while the browser checked the agent's candidate document.
        if origin.created_by_run.is_some() {
            require_agent_base(&root, &page, request)?;
        }
        page
    } else {
        if store::page_ids(&root)?.len() >= MAX_PAGES {
            return Err(invalid_issue("page_limit", "This project has reached its limit of 200 pages."));
        }
        Page {
            page_id: Uuid::new_v4(),
            kind: store::HTML_KIND.to_owned(),
            project_id: workspace_id.into(),
            title: request.title.into(),
            created_at: now.clone(),
            created_by: origin.author.clone(),
            created_by_run_id: origin.created_by_run.map(str::to_owned),
            source: json!({"kind":"published"}),
            latest_version: 0,
            versions: Vec::new(),
        }
    };
    let (html, checks, title) = match source {
        Source::File(root) => (document(root, &request.path)?, None, request.title.to_owned()),
        Source::Checked(html, checks) => (html, Some(checks), request.title.to_owned()),
        Source::Edit { base, html, checks } => {
            // A different writer can finish while Chromium is checking the draft.
            // Compare under the same lease as the append, after replaying successful retries.
            person::require_base(&page, base)?;
            (html, Some(checks), page.title.clone())
        }
    };
    if request.page.is_some() && origin.created_by_run.is_none() {
        person::guard_draft(&root, &page, &html)?;
    }
    let (changed, retired) = page.append_version(
        &title,
        now,
        request.summary,
        origin.by.clone(),
        &html,
        checks.clone(),
    )?;
    let fill_checks = !changed && checks.is_some() && page.latest()?.checks.is_none();
    if fill_checks {
        page.versions.last_mut().ok_or_else(store::corrupt)?.checks = checks;
    }
    let receipt = page.receipt();
    run.insert(
        call_key,
        Call {
            arguments_hash: args_hash,
            receipt: receipt.clone(),
        },
    );
    lease.check()?;
    if changed {
        store::commit(
            &root,
            workspace_id,
            &Pending {
                page,
                html,
                run_key,
                run,
                retired,
            },
        )?;
    } else {
        if fill_checks {
            store::save(&root, &format!("{}/pagina.json", page.page_id), &page)?;
        }
        store::save_run(&root, &run_key, &run)?;
    }
    lease.finish()?;
    Ok(receipt)
}

#[path = "pages_person.rs"]
mod person;
pub use person::{edit_version, keep_file_as_page, keep_file_as_page_from, read_draft, restore_version, restore_version_at, write_draft};

#[path = "pages_replies.rs"]
mod replies;

#[path = "pages_board_read.rs"]
mod board_read;
pub use board_read::{BoardFiles, BoardRead};

#[path = "pages_catalog.rs"]
mod catalog;
pub use catalog::{
    detach_deleted_conversation, detail, list, read, read_version, read_working_html,
};
#[path = "pages_deletion.rs"]
mod deletion;
pub use deletion::delete_page;
#[path = "pages_export.rs"]
mod export;
pub use export::browser_export;
#[path = "pages_threads.rs"]
mod threads;
pub use threads::{agent_reply as page_agent_reply, person_action as page_thread_action, threads as page_threads};
#[path = "pages_file_scopes.rs"]
mod file_scopes;
pub use file_scopes::{file_scope_revisions, file_scopes, files_left, is_result_file, record_file_scopes, ConversationFiles, FilePlace};

#[path = "pages_boards.rs"]
mod boards;
pub use boards::{board_detail, boards, publish_board, read_board, save_board};

#[cfg(test)]
#[path = "pages_tests.rs"]
mod tests;
