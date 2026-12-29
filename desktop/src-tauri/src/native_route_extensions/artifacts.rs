//! `/api/codevalanche/workspaces/[workspaceId]/artifacts` (L9): the Studio's
//! artifacts panel, answered in the shell. It is the port of Node's route
//! and of `workspaceArtifacts.ts`, `workspaceArtifactsModel.ts` and
//! `workspaceArtifactHtml.ts`.
//!
//! GET with no `path` lists the documents agents already recorded in this
//! workspace. The project is never scanned for files. The sources are:
//! the files each finished agent turn left (`pages::files_left`),
//! assistant turns' file changes, assistant activity entries' file changes,
//! agent-loop runs' changed paths, and agent attachments on assistant
//! messages. A record whose path is refused (credential or internal file,
//! outside the root, a link, not a regular file) is never advertised.
//! GET with `path` reads one document (text for Markdown, HTML, tables and
//! text). `view=html` serves the sandboxed HTML under its CSP. POST `open`
//! hands the file to the system's file opener (Explorer, `open` on macOS)
//! after the same path checks.
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use crate::proxy::http_ingress::session::AdmittedSession;
use ::http::Method;
use codevalanche_projects::{files::tree, fs as pfs, pages::BoardFiles, ProjectsContext, ProjectsError};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};

#[path="artifacts_scope.rs"]
mod file_scope;
#[path="artifacts_media.rs"]
mod media;
#[path="artifacts_page_export.rs"]
mod page_export;
#[path = "artifact_replies.rs"]
pub(crate) mod replies;
use replies::{Echo, Flag, Omit};

pub const FLAG: &str = super::agents::FLAG;
pub const ARTIFACT_HTML_CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox";
const PREFIX: &str = "/api/codevalanche/workspaces/";
const SUFFIX: &str = "/artifacts";
const BODY_LIMIT: usize = 64 * 1024;
// A UTF-8 byte in a JSON string can occupy up to six wire bytes (\u00xx).
// The decoded source is still limited to 2 MiB. Other actions stay at 64 KiB.
const EDIT_BODY_LIMIT: usize = 6 * codevalanche_projects::pages::MAX_BYTES + BODY_LIMIT;
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageEdit {
    action: String,
    expected_workspace_id: String,
    page_id: String,
    version: u64,
    request_id: String,
    source: String,
}

fn check_person_page(workspace: &str, source: &str) -> Result<Value, ProjectsError> {
    crate::native_composition::page_checker::check_in_project(workspace, source, false)
        .map(|mut checked| checked["checks"].take())
        .map_err(|reason| ProjectsError::new(503, "page_check_unavailable", reason))
}

/// The decoded workspace id of an artifacts path.
pub fn workspace_of(path: &str) -> Option<String> {
    let segment = path.split(['?', '#']).next()?.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    if segment.is_empty() || segment.contains('/') {
        return None;
    }
    let id = percent_encoding::percent_decode_str(segment).decode_utf8().ok()?.into_owned();
    (!id.is_empty() && !id.contains(['/', '\\'])).then_some(id)
}

// ------------------------------------------------------------------ model

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Markdown,
    Html,
    Image,
    Table,
    Text,
    External,
}
impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Markdown => "markdown",
            Kind::Html => "html",
            Kind::Image => "image",
            Kind::Table => "table",
            Kind::Text => "text",
            Kind::External => "external",
        }
    }
}

/// `safeArtifactPath`.
pub fn safe_artifact_path(path: &str) -> Option<String> {
    tree::safe_artifact_path(path)
}

/// `artifactKind`.
pub fn artifact_kind(path: &str) -> Option<Kind> {
    let lower = path.to_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    Some(match ext {
        "md" | "markdown" => Kind::Markdown,
        "html" | "htm" => Kind::Html,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" => Kind::Image,
        "csv" | "tsv" => Kind::Table,
        "txt" => Kind::Text,
        "pdf" | "docx" | "xlsx" | "pptx" => Kind::External,
        _ => return None,
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub path: String,
    pub conversation_id: String,
    pub agent: String,
    pub created_at: String,
}

/// `projectWorkspaceArtifacts`: one record per path (the newest, keeping an
/// agent name an older one had), this conversation's first, then newest.
pub fn project(records: &[Record], conversation: &str) -> Vec<Record> {
    let mut order: Vec<String> = Vec::new();
    let mut documents: HashMap<String, Record> = HashMap::new();
    for record in records {
        let Some(path) = safe_artifact_path(&record.path) else { continue };
        if artifact_kind(&path).is_none() {
            continue;
        }
        let previous = documents.get(&path);
        if previous.is_none_or(|p| p.created_at <= record.created_at) {
            let agent = if record.agent.is_empty() { previous.map(|p| p.agent.clone()).unwrap_or_default() } else { record.agent.clone() };
            if previous.is_none() {
                order.push(path.clone());
            }
            documents.insert(path.clone(), Record { path, agent, ..record.clone() });
        }
    }
    let mut out: Vec<Record> = order.into_iter().filter_map(|path| documents.remove(&path)).collect();
    out.sort_by(|a, b| {
        (b.conversation_id == conversation)
            .cmp(&(a.conversation_id == conversation))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.path.cmp(&b.path))
    });
    out
}

// --------------------------------------------------------------- sandbox

const REMOVED: &[&str] = &[
    "script", "noscript", "template", "animate", "animatemotion", "animatetransform", "set", "discard", "iframe", "frame", "frameset",
    "object", "embed", "applet", "base", "meta", "link", "form", "portal", "fencedframe",
];
const URL_ATTRIBUTES: &[&str] = &[
    "href", "src", "srcset", "action", "formaction", "poster", "data", "background", "ping", "target", "manifest", "profile", "codebase", "archive",
];

/// `^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$` (case-insensitive).
fn inline_image(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let Some(rest) = ["png", "jpeg", "gif", "webp"].iter().find_map(|kind| lower.strip_prefix(&format!("data:image/{kind};base64,"))) else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=') || c.is_whitespace())
}

/// `sandboxArtifactHtml`: static HTML only. Active and embedding elements,
/// event handlers and every URL attribute go (an inline raster image's `src`
/// stays), and the head carries the CSP, since a CSP alone does not stop a
/// frame navigating itself through a link.
pub fn sandbox_html(source: &str) -> String {
    let document = dom_query::Document::from(source);
    let root = document.root();
    for node in root.descendants() {
        if !node.is_element() {
            continue;
        }
        let name = node.node_name().map(|n| n.to_string()).unwrap_or_default();
        if REMOVED.contains(&name.to_ascii_lowercase().as_str()) {
            node.remove_from_parent();
            continue;
        }
        let refused: Vec<String> = node
            .attrs()
            .iter()
            .filter(|attr| {
                let local: &str = &attr.name.local;
                if local.starts_with("on") {
                    return true;
                }
                if name == "img" && local == "src" && inline_image(&attr.value) {
                    return false;
                }
                URL_ATTRIBUTES.contains(&local)
            })
            .map(|attr| attr.name.local.to_string())
            .collect();
        for local in refused {
            node.remove_attr(&local);
        }
    }
    let policy = ARTIFACT_HTML_CSP.strip_suffix("; sandbox").unwrap_or(ARTIFACT_HTML_CSP);
    if let Some(head) = document.select("html > head").nodes().first() {
        head.prepend_html(format!(r#"<meta http-equiv="Content-Security-Policy" content="{policy}">"#));
    }
    document.html().to_string()
}

// ---------------------------------------------------------------- sources

fn text(value: &Value) -> Option<&str> {
    value.as_str()
}
fn or_default(value: &Value) -> String {
    text(value).unwrap_or("").to_owned()
}
fn rows<'a>(document: &'a Value, key: &str) -> &'a [Value] {
    document[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

/// One `.creator/` history document, normalized by its captured reader
/// schema; absent or empty is the empty document.
fn history(metadata: &Path, kind: &str, file: &str) -> Result<Value, ProjectsError> {
    let path = metadata.join(".creator").join(file);
    if !path.exists() || std::fs::read_to_string(&path).map(|s| s.trim().is_empty()).unwrap_or(false) {
        return Ok(Value::Null);
    }
    codevalanche_projects::studio::history::normalize(kind, &pfs::read_json(&path)?)
}

/// `readCodevalancheProjectsActionActivity`: the Projects action an
/// assistant coordination entry carries, when it is well formed.
fn projects_action(entry: &Value) -> Option<&Value> {
    if entry["source"] != "agent_coordination" || entry["actor"] != "assistant" {
        return None;
    }
    let action = &entry["metadata"]["projectsAction"];
    let id = |key: &str| action[key].as_str().is_some_and(|s| !s.is_empty() && s.chars().count() <= 2048);
    let shaped = action["v"] == 1
        && matches!(action["action"].as_str(), Some("start" | "delegate" | "handoff" | "stop" | "publish"))
        && id("coordinatorConversationId")
        && id("threadId")
        && id("conversationId")
        && action["title"].as_str().is_some_and(|s| !s.is_empty() && s.chars().count() <= 2000);
    shaped.then_some(action)
}

/// Every record agents left of the files they wrote (`listWorkspaceArtifacts`).
pub fn records(ctx: &ProjectsContext, manifest: &Value, workspace_id: &str) -> Result<Vec<Record>, ProjectsError> {
    recorded(ctx, manifest, workspace_id, None, |chats, _| {
        codevalanche_projects::pages::files_left(ctx, workspace_id, chats)
    })
}

fn recorded(
    ctx: &ProjectsContext, manifest: &Value, workspace_id: &str,
    board_metadata: Option<&Path>,
    files_left: impl FnOnce(&[String], &[Record]) -> Result<Vec<(String, String, Value)>, ProjectsError>,
) -> Result<Vec<Record>, ProjectsError> {
    #[cfg(test)]
    media::observe_read();
    let read = |kind: &str, file: &str| match board_metadata {
        Some(metadata) => history(metadata, kind, file),
        None => history(&ctx.metadata_root(manifest)?, kind, file),
    };
    let activity = read("activity", "activity.json")?;
    let assistant = read("assistant", "assistant-history.json")?;
    let loops = read("loops", "agent-loops.json")?;
    let conversations = codevalanche_conversations::Context::new(ctx.clone());
    let messages: Vec<Value> = codevalanche_conversations::messages::list_all(&conversations, workspace_id)
        .map_err(|error| ProjectsError::new(error.status, "", error.message))?
        .into_iter()
        .filter_map(|message| match board_metadata {
            Some(_) => media::message_fields(message),
            None => serde_json::to_value(message).ok(),
        })
        .collect();
    #[cfg(test)]
    media::observe_messages(messages.len());
    let mut owners: HashMap<String, (String, String)> = HashMap::new();
    for run in rows(&loops, "runs") {
        if let Some(id) = text(&run["id"]) {
            owners.insert(id.to_owned(), (or_default(&run["conversationId"]), text(&run["modelId"]).unwrap_or("").to_owned()));
        }
    }
    for message in &messages {
        if message["role"] != "assistant" {
            continue;
        }
        if let Some(run) = text(&message["runId"]).filter(|s| !s.is_empty()) {
            let agent = text(&message["title"]).filter(|s| !s.is_empty()).or_else(|| text(&message["modelId"])).unwrap_or("");
            owners.insert(run.to_owned(), (text(&message["conversationId"]).unwrap_or("").to_owned(), agent.to_owned()));
        }
    }
    let mut out = Vec::new();
    let mut push = |path: &Value, conversation_id: String, agent: String, created_at: &Value| {
        if let Some(path) = text(path) {
            out.push(Record { path: path.to_owned(), conversation_id, agent, created_at: text(created_at).unwrap_or("").to_owned() });
        }
    };
    for turn in rows(&assistant, "turns") {
        for file in rows(turn, "fileChanges") {
            push(&file["path"], or_default(&turn["conversationId"]), text(&turn["modelId"]).unwrap_or("").to_owned(), &turn["createdAt"]);
        }
    }
    for entry in rows(&activity, "entries") {
        if entry["actor"] != "assistant" {
            continue;
        }
        let action = projects_action(entry);
        let owner = owners.get(text(&entry["turnId"]).unwrap_or(""));
        let conversation = action
            .and_then(|a| text(&a["conversationId"]))
            .map(str::to_owned)
            .or_else(|| owner.map(|(c, _)| c.clone()))
            .unwrap_or_else(|| "default".into());
        let agent = owner.map(|(_, a)| a.clone()).or_else(|| action.and_then(|a| text(&a["title"])).map(str::to_owned)).unwrap_or_default();
        for file in rows(entry, "fileChanges") {
            push(&file["path"], conversation.clone(), agent.clone(), &entry["createdAt"]);
        }
    }
    for run in rows(&loops, "runs") {
        for path in rows(run, "changedPaths") {
            push(path, or_default(&run["conversationId"]), text(&run["modelId"]).unwrap_or("").to_owned(), &run["completedAt"]);
        }
    }
    for message in &messages {
        if message["role"] != "assistant" {
            continue;
        }
        let agent = text(&message["title"]).filter(|s| !s.is_empty()).or_else(|| text(&message["modelId"])).unwrap_or("").to_owned();
        for attachment in rows(message, "attachments") {
            if attachment["origin"] == "agent" && text(&attachment["sourcePath"]).is_some_and(|s| !s.is_empty()) {
                push(&attachment["sourcePath"], text(&message["conversationId"]).unwrap_or("").to_owned(), agent.clone(), &message["createdAt"]);
            }
        }
    }
    // What each finished turn left on disk: agent runs write none of the records above.
    let chats: Vec<_> = messages.iter().filter_map(|m| text(&m["conversationId"])).map(str::to_owned)
        .collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    for (chat, path, left) in files_left(&chats, &out)? {
        let agent = owners.get(text(&left["runId"]).unwrap_or("")).map(|(_, a)| a.clone()).unwrap_or_default();
        let at = left["observedAtMs"].as_i64().map(codevalanche_missions::views::iso).unwrap_or_default();
        out.push(Record { path, conversation_id: chat, agent, created_at: at });
    }
    Ok(out)
}

// ---------------------------------------------------------------- reading

struct Target {
    path: String,
    absolute: PathBuf,
}

/// `resolveWorkspaceArtifact`: a safe path of an artifact kind, inside the
/// workspace's current root.
fn resolve(ctx: &ProjectsContext, manifest: &Value, path: &str) -> Option<Target> {
    let readable = safe_artifact_path(path)?;
    artifact_kind(&readable)?;
    let root = ctx.root(manifest).ok()?;
    let absolute = pfs::checked_path(&root, &readable, false).ok()?;
    Some(Target { path: readable, absolute })
}

struct Status {
    missing: bool,
    modified_at: Option<String>,
    size: u64,
}

/// `artifactStatus`: a link or a non-file is refused, absence is reported.
fn status(target: &Target) -> Option<Status> {
    match std::fs::symlink_metadata(&target.absolute) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Status { missing: true, modified_at: None, size: 0 }),
        Err(_) => None,
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => None,
        Ok(meta) => {
            let ms = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
            Some(Status { missing: false, modified_at: Some(codevalanche_missions::views::iso(ms)), size: meta.len() })
        }
    }
}

pub fn list(ctx: &ProjectsContext, manifest: &Value, workspace_id: &str, conversation: &str) -> Result<Vec<Value>, ProjectsError> {
    Ok(list_rows(ctx, manifest, workspace_id, conversation)?.into_iter().map(|row| json!(row)).collect())
}

fn list_rows(ctx: &ProjectsContext, manifest: &Value, workspace_id: &str, conversation: &str) -> Result<Vec<replies::ArtifactRow>, ProjectsError> {
    documents(ctx, manifest, workspace_id, records(ctx,manifest,workspace_id)?, conversation, None)
}

fn documents(
    ctx: &ProjectsContext, manifest: &Value, workspace_id: &str, records: Vec<Record>,
    conversation: &str, board: Option<&BoardFiles<'_>>,
) -> Result<Vec<replies::ArtifactRow>, ProjectsError> {
    let projected = file_scope::group(manifest, records, conversation, |chat| match board {
        Some(view) => view.conversation(chat),
        None => codevalanche_projects::pages::ConversationFiles::load(ctx, manifest, workspace_id, chat),
    })?;
    Ok(projected
        .into_iter()
        .filter_map(|(record, scoped)| {
            let status=match &scoped.manifest {
                Some(manifest)=>status(&resolve(ctx,manifest,&record.path)?)?,
                None=>Status {missing:true,modified_at:None,size:0},
            };
            Some(replies::ArtifactRow {
                path: record.path, conversation_id: record.conversation_id, agent: record.agent,
                created_at: record.created_at, from_agent_copy: Omit(scoped.copy.then_some(true)),
                missing: status.missing, modified_at: status.modified_at, size: status.size,
            })
        })
        .collect())
}

/// `readWorkspaceArtifact`.
pub fn read(ctx: &ProjectsContext, manifest: &Value, path: &str) -> Option<Value> {
    read_document(ctx, manifest, path).map(|file| json!(file))
}

fn read_document(ctx: &ProjectsContext, manifest: &Value, path: &str) -> Option<replies::ArtifactFile> {
    let target = resolve(ctx, manifest, path)?;
    let status = status(&target)?;
    let kind = artifact_kind(&target.path)?;
    let title = target.path.rsplit('/').next().unwrap_or("").to_owned();
    let mut result = replies::ArtifactFile {
        path: target.path, kind: kind.name().to_owned(), title,
        missing: status.missing, modified_at: status.modified_at, size: status.size,
        content: None, html: Omit(None),
    };
    if status.missing || matches!(kind, Kind::Image | Kind::External) {
        return Some(result);
    }
    let read = tree::read_at(&target.absolute, false).ok()?;
    if read["state"] == "absent" {
        result.missing = true;
        return Some(result);
    }
    let Some(content) = read["kind"].as_str().filter(|k| *k == "text").and_then(|_| read["content"].as_str()) else {
        return Some(result);
    };
    result.content = Some(content.to_owned());
    if kind == Kind::Markdown {
        // `/^#\s+(.+)$/mu`: the first heading line's text.
        let heading = content.lines().find_map(|line| {
            line.strip_prefix('#').filter(|rest| rest.starts_with(char::is_whitespace)).map(str::trim_start).filter(|t| !t.is_empty())
        });
        if let Some(heading) = heading {
            result.title = heading.to_owned();
        }
    }
    if kind == Kind::Html {
        result.html = Omit(Some(sandbox_html(content)));
    }
    Some(result)
}

// ------------------------------------------------------------------ route

fn can_open() -> bool {
    codevalanche_platform::external::can_open_files(codevalanche_platform::CURRENT)
}

fn answer(status: u16, body: Value, no_store: bool) -> ExtensionResponse {
    #[cfg(test)]
    let status = replies::tests::status(status);
    let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    if no_store {
        headers.push(("cache-control".into(), "no-store".into()));
        headers.push(("x-content-type-options".into(), "nosniff".into()));
    }
    ExtensionResponse { status, headers, body: serde_json::to_vec(&body).unwrap_or_default() }
}

fn read_reply(body: impl replies::Read) -> ExtensionResponse {
    answer(200, json!(body), true)
}

fn write_reply(body: impl replies::Write) -> ExtensionResponse {
    answer(200, json!(body), false)
}

fn page_saved(workspace: &str, page_id: Echo<String>, receipt: &Value) -> ExtensionResponse {
    write_reply(replies::PageSaved {
        ok: Flag, workspace_id: workspace.into(), page_id,
        version: Echo::from_owner(&receipt["version"]),
    })
}

fn failure(status: u16, code: &str, no_store: bool) -> ExtensionResponse {
    answer(status, json!(replies::ArtifactFailure { ok: Flag, code: code.into() }), no_store)
}

fn refused(no_store: bool) -> ExtensionResponse {
    failure(400, "artifact_path_refused", no_store)
}

fn open_externally(path: &Path) -> bool {
    codevalanche_platform::external::open_externally(path, OPEN_TIMEOUT)
}

pub struct Artifacts {
    base: ProjectsContext,
    media: media::Cache,
}

impl Artifacts {
    pub fn new(base: ProjectsContext) -> Self {
        Self { base, media: media::Cache::default() }
    }

    fn context(&self, session: &AdmittedSession) -> Result<ProjectsContext, ExtensionResponse> {
        let mut ctx = self.base.clone();
        ctx.tenant_id = session.tenant_id.clone();
        ctx.owner_id = session.user_id.clone();
        let refused = |error| super::projects::response(codevalanche_projects::http::error_response(error));
        ctx.now = super::fn4::canonical_now().map_err(|_| {
            refused(ProjectsError::new(500, "projects_clock", "projects_clock"))
        })?;
        ctx.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
        Ok(ctx)
    }

    /// `withSession`'s workspace door, refused as FN-1's workspace rows refuse.
    fn admit(&self, session: &AdmittedSession, workspace: &str, action: &str) -> Result<(ProjectsContext, Value), ExtensionResponse> {
        let ctx = self.context(session)?;
        let refused = |error| super::projects::response(codevalanche_projects::http::error_response(error));
        let manifest = codevalanche_projects::registry::read_manifest(&ctx, workspace).map_err(refused)?;
        ctx.authorize_workspace(&manifest, action).map_err(refused)?;
        Ok((ctx, manifest))
    }

    /// The session door first, then the query, as `withSession` wraps Node's handler.
    fn get(&self, session: &AdmittedSession, workspace: &str, query: &BTreeMap<String, String>) -> ExtensionResponse {
        let bounded = |key: &str, max: usize| query.get(key).is_none_or(|v| v.chars().count() <= max);
        let shaped = query.get("expectedWorkspaceId").is_some_and(|v| v.chars().count() <= 160)
            && bounded("conversationId", 160)
            && query.get("path").is_none_or(|p| !p.is_empty() && p.chars().count() <= 4096)
            && query.get("view").is_none_or(|v| v == "html");
        let valid = shaped && query.get("expectedWorkspaceId").map(String::as_str) == Some(workspace);
        if valid {
            if let Some(result) = self.board_request(session, workspace, query) {
                return result;
            }
        }
        let (ctx, manifest) = match self.admit(session, workspace, "workspace.read") {
            Ok(admitted) => admitted,
            Err(refusal) => return refusal,
        };
        if !valid || query.contains_key("recordedMedia") {
            return refused(true);
        }
        if let Some(board_id) = query.get("boardId") {
            if query.keys().any(|key| !matches!(key.as_str(),"expectedWorkspaceId"|"boardId"|"conversationId")) || board_id.len()>100 {
                return refused(true);
            }
            return match codevalanche_projects::pages::board_detail(&ctx,workspace,board_id) {
                Ok(detail)=>answer(200,detail,true),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        if query.contains_key("version") && !query.contains_key("pageId") { return refused(true); }
        let manifest=match file_scope::select(&ctx,&manifest,workspace,query.get("path").map(String::as_str),
            query.get("artifactConversationId").map(String::as_str),query.get("artifactFromCopy").map(String::as_str),query.get("agentConversationId").map(String::as_str)) {
            Ok(m)=>m,Err(e)=>return super::projects::response(codevalanche_projects::http::error_response(e)),
        };
        if query.contains_key("pageSource") {
            let Some(path)=query.get("path") else {return refused(true)};
            if query.get("pageSource").map(String::as_str)!=Some("1") || query.contains_key("view") || query.contains_key("pageId"){return refused(true);}
            let source=ctx.root(&manifest).and_then(|root|
                codevalanche_projects::pages::read_working_html(&ctx,workspace,&root,path));
            return match source {
                Ok(source)=>read_reply(replies::PageSource { ok: Flag, workspace_id: workspace.into(), path: path.clone(), source }),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        if let Some(page_id) = query.get("pageId") {
            if query.contains_key("path") || query.contains_key("view") || page_id.len() > 100 {
                return refused(true);
            }
            if query.contains_key("threads") {
                if query.get("threads").map(String::as_str)!=Some("1") || query.contains_key("version") {return refused(true);}
                return match codevalanche_projects::pages::page_threads(&ctx, workspace, page_id) {
                    Ok(threads) => answer(200, threads, true),
                    Err(error) => super::projects::response(codevalanche_projects::http::error_response(error)),
                };
            }
            let version=match query.get("version") {
                None=>None,Some(value)=>match value.parse::<u32>() {Ok(n) if n>0 && n.to_string()==*value=>Some(n),_=>return refused(true)}
            };
            return match codevalanche_projects::pages::detail(&ctx, workspace, page_id,version) {
                Ok(mut detail) => {
                    if version.is_none() && query.get("withDraft").is_some_and(|s| s == "1") {
                        match codevalanche_projects::pages::read_draft(&ctx,workspace,page_id) {
                            Ok(Some(draft)) if draft["version"] == detail["version"] => detail["draft"] = draft,
                            Ok(_) => (),
                            Err(e) => return super::projects::response(codevalanche_projects::http::error_response(e)),
                        }
                    }
                    answer(200,detail,true)
                },
                Err(error) => super::projects::response(codevalanche_projects::http::error_response(error)),
            };
        }
        let Some(path) = query.get("path") else {
            let conversation = query.get("conversationId").map(String::as_str).unwrap_or("");
            // Pages and boards are independent of the later recordedMedia read.
            let pages_only = query.get("includePages").is_some_and(|value| value == "only");
            let pages = if pages_only || query.get("includePages").is_some_and(|value| value == "1") {
                match codevalanche_projects::pages::list(&ctx, workspace) {
                    Ok(rows) => Some(rows),
                    Err(error) => return super::projects::response(codevalanche_projects::http::error_response(error)),
                }
            } else { None };
            return match if pages_only { Ok(Vec::new()) } else { list_rows(&ctx, &manifest, workspace, conversation) } {
                Ok(documents) => {
                    let boards = if pages.is_some() {
                        match codevalanche_projects::pages::boards(&ctx,workspace) {
                            Ok(rows) => Some(rows),
                            Err(e) => return super::projects::response(codevalanche_projects::http::error_response(e)),
                        }
                    } else { None };
                    read_reply(replies::ArtifactList {
                        ok: Flag, workspace_id: workspace.into(), documents, can_open_externally: can_open(),
                        pages_at_limit: Omit(pages.as_ref().map(|rows| rows.len() >= codevalanche_projects::pages::MAX_PAGES)),
                        pages: Omit(pages), boards: Omit(boards),
                    })
                }
                Err(_) => refused(true),
            };
        };
        let Some(document) = read_document(&ctx, &manifest, path) else { return refused(true) };
        if query.get("view").is_some() {
            let Some(html) = document.html.0.as_deref().filter(|_| !document.missing) else {
                return ExtensionResponse { status: 404, headers: vec![("cache-control".into(), "no-store".into()), ("x-content-type-options".into(), "nosniff".into())], body: Vec::new() };
            };
            return ExtensionResponse {
                status: 200,
                headers: vec![
                    ("cache-control".into(), "no-store".into()),
                    ("x-content-type-options".into(), "nosniff".into()),
                    ("content-type".into(), "text/html; charset=utf-8".into()),
                    ("content-security-policy".into(), ARTIFACT_HTML_CSP.into()),
                    ("referrer-policy".into(), "no-referrer".into()),
                ],
                body: html.as_bytes().to_vec(),
            };
        }
        read_reply(replies::ArtifactDocument { ok: Flag, workspace_id: workspace.into(), document, can_open_externally: can_open() })
    }

    fn page_action(&self,ctx:&ProjectsContext,workspace:&str,body:&serde_json::Map<String,Value>)->ExtensionResponse {
        let Some(page_id)=body.get("pageId").and_then(Value::as_str).filter(|s|s.len()<=100) else {return refused(false)};
        if body.get("expectedWorkspaceId").and_then(Value::as_str)!=Some(workspace) {return refused(false);}
        if body.get("action").and_then(Value::as_str)==Some("restorePageVersion") {
            // "Restore this version", a click in Studio: a new version by the person.
            let version=body.get("version").and_then(Value::as_u64).filter(|n|*n>0);
            let (Some(version),Some(request))=(version,body.get("requestId").and_then(Value::as_str)) else {return refused(false)};
            let base = body.get("baseVersion").and_then(Value::as_u64).filter(|n|*n>0);
            if body.len()!=5 + usize::from(base.is_some()) {return refused(false);}
            return match codevalanche_projects::pages::restore_version_at(ctx,workspace,page_id,version,request,base) {
                Ok(receipt)=>page_saved(workspace, Echo::Current(page_id.into()), &receipt),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        if body.get("action").and_then(Value::as_str)==Some("pageThread") {
            // A comment action the person took with a click in Studio; the page frame cannot reach this route.
            let Some(request)=body.get("request").and_then(Value::as_object).filter(|_|body.len()==4) else {return refused(false)};
            return match codevalanche_projects::pages::page_thread_action(ctx,workspace,page_id,request) {
                Ok(threads)=>answer(200,threads,false),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        let result=if body.get("action").and_then(Value::as_str)==Some("deletePage") {
            if body.len()!=3 {return refused(false);}
            codevalanche_projects::pages::delete_page(ctx,workspace,page_id)
        } else {
            if body.keys().any(|k|!matches!(k.as_str(),"action"|"expectedWorkspaceId"|"pageId"|"version"|"themes")) || !can_open(){return refused(false);}
            let version=match body.get("version") {
                None=>None,Some(v)=>match v.as_u64().and_then(|n|u32::try_from(n).ok()).filter(|n|*n>0) {Some(n)=>Some(n),None=>return refused(false)}
            };
            let Some(themes)=body.get("themes") else {return refused(false)};
            codevalanche_projects::pages::browser_export(ctx,workspace,page_id,version,|source|page_export::standalone(source,themes))
                .and_then(|file| if open_externally(&file){Ok(())} else {Err(ProjectsError::new(400,"artifact_open_failed","artifact_open_failed"))})
        };
        match result {Ok(())=>write_reply(replies::PageAction {ok: Flag, workspace_id: workspace.into(), page_id: page_id.into()}),
            Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e))}
    }

    /// An explicit menu action only: the same path door again, then the opener.
    fn post(&self, session: &AdmittedSession, workspace: &str, body: &[u8]) -> ExtensionResponse {
        let (ctx, manifest) = match self.admit(session, workspace, "workspace.edit") {
            Ok(admitted) => admitted,
            Err(refusal) => return refusal,
        };
        // Large sources are accepted only in the typed edit and new-frame envelopes.
        if body.len() > EDIT_BODY_LIMIT {
            return refused(false);
        }
        let parsed: Option<Value> = if body.len() <= BODY_LIMIT {
            serde_json::from_slice(body).ok()
        } else {
            None
        };
        if parsed.as_ref().is_some_and(|obj|obj["action"]=="capturePage") {
            return match crate::native_composition::page_checker::capture_page(&ctx,workspace,body) {
                Ok(result)=>answer(200,result,false),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        #[derive(serde::Deserialize)]
        struct Action { action:String }
        if parsed.as_ref().is_some_and(|obj|obj["action"]=="saveBoard") ||
            (body.len()>BODY_LIMIT && serde_json::from_slice::<Action>(body).is_ok_and(|v|v.action=="saveBoard")) {
            return match codevalanche_projects::pages::save_board(&ctx,workspace,body,|source|check_person_page(workspace,source)){
                Ok(result)=>answer(200,result,false),
                Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        if body.len() > BODY_LIMIT || parsed.as_ref().is_some_and(|obj| matches!(obj["action"].as_str(),Some("editPageVersion"|"savePageDraft"))) {
            let Ok(edit) = serde_json::from_slice::<PageEdit>(body) else { return refused(false) };
            if !matches!(edit.action.as_str(),"editPageVersion"|"savePageDraft") || edit.expected_workspace_id != workspace {
                return refused(false);
            }
            let result = if edit.action == "savePageDraft" {
                codevalanche_projects::pages::write_draft(&ctx,workspace,&edit.page_id,edit.version,&edit.request_id,edit.source)
            } else {codevalanche_projects::pages::edit_version(
                &ctx, workspace, &edit.page_id, edit.version, &edit.request_id, edit.source,
                |source| check_person_page(workspace, source),
            )};
            return match result {
                Ok(receipt) => page_saved(workspace, Echo::Current(edit.page_id), &receipt),
                Err(e) => super::projects::response(codevalanche_projects::http::error_response(e)),
            };
        }
        if let Some(object)=parsed.as_ref().and_then(Value::as_object) {
            if object.get("action").and_then(Value::as_str)==Some("setPageCheckThemes") {
                let Some(themes)=object.get("themes") else {return refused(false)};
                if object.len()!=3 || object.get("expectedWorkspaceId").and_then(Value::as_str)!=Some(workspace)
                    || page_export::theme_style(themes).is_err() || !crate::native_composition::page_checker::set_themes(workspace,themes) {
                    return refused(false);
                }
                return write_reply(replies::ArtifactOpened { ok: Flag });
            }
            if matches!(object.get("action").and_then(Value::as_str),Some("deletePage"|"openPage"|"pageThread"|"restorePageVersion")) {
                return self.page_action(&ctx,workspace,object);
            }
            if object.get("action").and_then(Value::as_str)==Some("keepAsPage") {
                // "Keep as page" for a working-folder .html (path B), a click in Studio.
                let (Some(path),Some(request))=(object.get("path").and_then(Value::as_str),object.get("requestId").and_then(Value::as_str)) else {return refused(false)};
                let copy=object.get("agentConversationId");
                if copy.is_some_and(|v|!v.is_string()) || object.len()!=4+usize::from(copy.is_some()) || object.get("expectedWorkspaceId").and_then(Value::as_str)!=Some(workspace) {return refused(false);}
                return match codevalanche_projects::pages::keep_file_as_page_from(&ctx,workspace,path,request,copy.and_then(Value::as_str),
                    |source| check_person_page(workspace, source)) {
                    Ok(receipt)=>page_saved(workspace, Echo::from_owner(&receipt["page_id"]), &receipt),
                    Err(e)=>super::projects::response(codevalanche_projects::http::error_response(e)),
                };
            }
        }
        let shaped = parsed.as_ref().and_then(Value::as_object).is_some_and(|object| {
            ["artifactConversationId","artifactFromCopy","agentConversationId"].into_iter().all(|k|object.get(k).is_none_or(Value::is_string))
                && object.keys().all(|k|matches!(k.as_str(),"action"|"path"|"expectedWorkspaceId"|"artifactConversationId"|"artifactFromCopy"|"agentConversationId"))
                && object.get("action").and_then(Value::as_str) == Some("open")
                && object.get("path").and_then(Value::as_str).is_some_and(|p| !p.is_empty() && p.chars().count() <= 4096)
                && object.get("expectedWorkspaceId").and_then(Value::as_str) == Some(workspace)
        });
        if !shaped || !can_open() {
            return refused(false);
        }
        let path = parsed.as_ref().and_then(|v| v["path"].as_str()).unwrap_or("");
        let field=|k:&str|parsed.as_ref().and_then(|v|v[k].as_str());
        let manifest=match file_scope::select(&ctx,&manifest,workspace,Some(path),field("artifactConversationId"),field("artifactFromCopy"),field("agentConversationId")) {
            Ok(m)=>m,Err(e)=>return super::projects::response(codevalanche_projects::http::error_response(e)),
        };
        let failed = || failure(400, "artifact_open_failed", false);
        let Some(document) = read_document(&ctx, &manifest, path) else { return failed() };
        if document.missing {
            return failure(404, "artifact_missing", false);
        }
        match resolve(&ctx, &manifest, path) {
            Some(target) if open_externally(&target.absolute) => write_reply(replies::ArtifactOpened { ok: Flag }),
            _ => failed(),
        }
    }
}

impl ExtensionHandler for Artifacts {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("POST", "workspace.edit")]
    }
    fn matches(&self, path: &str) -> bool {
        workspace_of(path).is_some()
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { EDIT_BODY_LIMIT } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let workspace = workspace_of(request.uri.path()).ok_or("artifacts_path")?;
        Ok(match request.method.as_str() {
            "GET" => {
                let mut query = BTreeMap::new();
                for (k, v) in url::form_urlencoded::parse(request.uri.query().unwrap_or("").as_bytes()) {
                    query.insert(k.into_owned(), v.into_owned());
                }
                self.get(request.session, &workspace, &query)
            }
            "POST" => self.post(request.session, &workspace, request.body),
            _ => ExtensionResponse { status: 405, headers: Vec::new(), body: Vec::new() },
        })
    }
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Some(Arc::new(Artifacts::new(super::agents::base_context(environment)?)))
}

#[cfg(test)]
#[path = "artifacts_tests.rs"]
mod tests;
