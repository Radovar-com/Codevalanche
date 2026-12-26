//! What a person does with a page from Studio, on the agents' own publication
//! path (spec 5.1, decision 3): "Restore this version" makes a new version
//! with the old content, and "Keep as page" copies a working-folder `.html`
//! (path B) into the store as version 1. Each is a click with its own request
//! id, so a second click of the same request returns the same receipt.
use super::{document, id, invalid, publish_inner, store, writer, CallIdentity, Origin, Request, Source, Writer};
use crate::{files::tree, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};

#[path = "pages_draft.rs"]
mod draft;
pub use draft::{read_draft, write_draft};
pub(crate) use draft::{guard_draft, has_draft};

const MAX_TITLE: usize = 60;

fn request_id(raw: &str) -> ProjectsResult<&str> {
    let ok = (8..=100).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if ok { Ok(raw) } else { Err(invalid("The request needs its own identifier.")) }
}

/// A new version whose content is version `version`'s; the latest version
/// restored again is no new version (the content is the same).
pub fn restore_version(ctx: &ProjectsContext, workspace_id: &str, page_id: &str, version: u64, request: &str) -> ProjectsResult<Value> {
    restore_version_at(ctx, workspace_id, page_id, version, request, None)
}

pub fn restore_version_at(ctx: &ProjectsContext, workspace_id: &str, page_id: &str, version: u64, request: &str, base: Option<u64>) -> ProjectsResult<Value> {
    let request = request_id(request)?;
    let page_id = id(page_id)?;
    let (title, html, checks) = {
        let Writer { root, .. } = &writer(ctx, workspace_id)?;
        let page = store::page(root, workspace_id, page_id)?;
        let kept = page.versions.iter().find(|v| v.version == version)
            .ok_or_else(|| super::invalid_issue("page_version_gone", "This version is no longer kept."))?;
        let html = document(root, &store::version_path(page_id, version))?;
        if html.len() != kept.bytes || tree::hash(html.as_bytes()) != kept.sha256 {
            return Err(store::corrupt());
        }
        (page.title.clone(), html, kept.checks.clone())
    };
    let publication = Request { base_version: base, title: &title, path: store::version_path(page_id, version), page: Some(page_id), summary: None };
    let origin = Origin::person(request, json!({"kind":super::PERSON,"restoredFrom":version}));
    // A version checked before checks existed has none; the restored one says so too.
    let checks = checks.unwrap_or(Value::Null);
    let source = match base {
        Some(base) => Source::Edit { base, html, checks },
        None => Source::Checked(html, checks),
    };
    publish_inner(ctx, workspace_id, &origin, &publication, source)
}

pub(super) fn require_base(page: &store::Page, base: u64) -> ProjectsResult<()> {
    if page.latest()?.version != base {
        return Err(ProjectsError::new(
            409,
            "page_version_conflict",
            "A newer version of this page is available. Review it before saving your changes.",
        ));
    }
    Ok(())
}

/// Save a person's edited document as a version of the very page they opened.
/// The request identity includes the original version and the edited bytes.
pub fn edit_version(
    ctx: &ProjectsContext,
    workspace_id: &str,
    page_id: &str,
    base: u64,
    request: &str,
    html: String,
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let request = request_id(request)?;
    let page_id = id(page_id)?;
    if base == 0 {
        return Err(super::invalid_issue("page_version_gone", "Choose an existing page version."));
    }
    if html.len() > super::MAX_BYTES {
        return Err(super::too_large());
    }
    if html.contains('\0') || html.trim().is_empty() {
        return Err(super::invalid_issue("page_html", "Choose a nonempty UTF-8 HTML document."));
    }
    // This key is for replay only. No path is opened and a rename by a later
    // publication must not make a retry of the original request ambiguous.
    let publication = Request { base_version: None,
        title: "",
        path: format!("edit/{base}/{}", tree::hash(html.as_bytes())),
        page: Some(page_id),
        summary: None,
    };
    let origin = Origin::person(request, json!({"kind":super::PERSON}));
    let identity = CallIdentity::from_request(
        &publication, origin.conversation_id, origin.agent, origin.run_id, origin.call_id,
    )?;
    {
        let Writer { root, .. } = &writer(ctx, workspace_id)?;
        let run = store::run(root, &identity.run_key)?;
        if let Some(receipt) = identity.replay(root, workspace_id, &run)? {
            return Ok(receipt);
        }
        require_base(&store::page(root, workspace_id, page_id)?, base)?;
    }
    // Headless rendering must never hold the workspace's mutation lock.
    let checks = check(&html)?;
    super::validate_page_check(&html, &checks)?;
    publish_inner(ctx, workspace_id, &origin, &publication, Source::Edit { base, html, checks })
}

/// Path B made a page: the working-folder file is copied into the store as
/// version 1, checked as an agent's page is. Its title is the document's own
/// `<title>`, else the file's name.
pub fn keep_file_as_page(
    ctx: &ProjectsContext,
    workspace_id: &str,
    relative: &str,
    request: &str,
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    keep_file_as_page_from(ctx, workspace_id, relative, request, None, check)
}

/// The file is read from the copy of `conversation`'s agent when it has one.
pub fn keep_file_as_page_from(
    ctx: &ProjectsContext,
    workspace_id: &str,
    relative: &str,
    request: &str,
    conversation: Option<&str>,
    check: impl FnOnce(&str) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let request = request_id(request)?;
    // An adopted project's working folder can differ from its page registry.
    let manifest = crate::registry::read_manifest_raw(ctx, workspace_id)?;
    ctx.authorize_workspace(&manifest, "workspace.edit")?;
    let path = super::request::require_html(tree::safe_artifact_path(relative))?;
    let path = tree::readable(&path)?;
    let html = document(&ctx.root(&crate::git::scope_to_agent_copy(ctx, manifest, conversation))?, &path)?;
    if html.trim().is_empty() {
        return Err(super::empty_page());
    }
    let checks = check(&html)?;
    if checks["emptyBody"] == true {
        return Err(super::empty_page());
    }
    let title = title_of(&html, &path);
    let publication = Request { base_version: None, title: &title, path, page: None, summary: None };
    let origin = Origin::person(request, json!({"kind":super::PERSON,"keptFrom":publication.path}));
    publish_inner(ctx, workspace_id, &origin, &publication, Source::Checked(html, checks))
}

/// The document's `<title>` text, else the file name without `.html`;
/// spaces folded, at most 60 characters, never empty.
pub(super) fn title_of(html: &str, path: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let from_tag = lower.find("<title").and_then(|start| {
        let open = start + lower[start..].find('>')? + 1;
        let close = open + lower[open..].find("</title")?;
        html.get(open..close)
    });
    let file = path.rsplit('/').next().unwrap_or(path);
    let stem = &file[..file.len().saturating_sub(5)];
    let pick = |text: &str| -> String {
        let folded: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
        folded.chars().filter(|c| !c.is_control()).take(MAX_TITLE).collect::<String>().trim().to_owned()
    };
    let from_tag = from_tag.map(pick).filter(|t| !t.is_empty());
    from_tag.unwrap_or_else(|| {
        let name = pick(&stem.replace(['-', '_'], " "));
        if name.is_empty() { pick(file) } else { name }
    })
}

#[cfg(test)]
#[path = "pages_person_tests.rs"]
mod tests;
