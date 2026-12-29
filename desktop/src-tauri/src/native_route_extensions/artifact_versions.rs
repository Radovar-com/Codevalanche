//! `/api/codevalanche/workspaces/[workspaceId]/artifact-versions` (F07): one
//! result by itself, from the place its agent wrote it (the project, or that
//! agent's copy): its bytes, the versions the agents' turns already keep, what
//! was asked for it, and putting one version back.
//!
//! Only files agents recorded in this project are answered, through the same
//! door as the results panel; nothing is scanned and nothing is copied. A
//! document's bytes are served inert: no script, no network, no app rights.
use super::artifacts::{artifact_kind, records, safe_artifact_path, replies::{self, Echo, Flag}};
use crate::proxy::http_ingress::extensions::{ExtensionRequest, ExtensionResponse};
use crate::proxy::http_ingress::session::AdmittedSession;
use codevalanche_fs_journal::{turn::{FileVersion, PathRestore, TurnStore}, FsErrorCode};
use codevalanche_projects::{fs as pfs, pages, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

const PATH: &str = "/api/codevalanche/workspaces/[workspaceId]/artifact-versions";
pub(super) const BODY_LIMIT: usize = 16 * 1024;
/// As a produced attachment (`produced.rs`).
const MAX_FILE: u64 = 16 * 1024 * 1024;
const MAX_VERSIONS: usize = 50;
const VERSION_HEX_DIGITS: usize = 64;
const ASKED_MAX: usize = 4_000;
/// A restore is a kept turn of its own, with this name before its request.
const RESTORE_TURN: &str = "restore-";
const FILE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

fn workspace_of(path: &str) -> Option<String> {
    let (prefix, suffix) = PATH.split_once("[workspaceId]")?;
    let segment = path.split(['?', '#']).next()?.strip_prefix(prefix)?.strip_suffix(suffix)?;
    if segment.is_empty() || segment.contains('/') {
        return None;
    }
    let id = percent_encoding::percent_decode_str(segment).decode_utf8().ok()?.into_owned();
    (!id.is_empty() && !id.contains(['/', '\\'])).then_some(id)
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        // Read as text by the screens: never rendered from this address.
        "html" | "htm" | "md" | "markdown" | "txt" | "csv" | "tsv" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// The screens say a refusal in the app's language from its code
/// (`codevalancheStudioResultVersions.ts`), so it carries no sentence.
fn refusal(status: u16, code: &str) -> ProjectsError {
    ProjectsError::new(status, code, code)
}
fn invalid() -> ProjectsError {
    refusal(400, "artifact_scope_invalid")
}
fn missing() -> ProjectsError {
    refusal(404, "artifact_missing")
}
fn is_digest(value: &str) -> bool {
    value.len() == VERSION_HEX_DIGITS && value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// The file asked for, exactly: which place, and where its turns kept it.
struct Wanted {
    path: String,
    chat: Option<String>,
    copy: bool,
    root: PathBuf,
    turn_folder: String,
}

fn wanted(ctx: &ProjectsContext, manifest: &Value, workspace: &str, field: impl Fn(&str) -> Option<String>) -> ProjectsResult<Wanted> {
    if field("expectedWorkspaceId").as_deref() != Some(workspace) {
        return Err(invalid());
    }
    let path = field("path").and_then(|p| safe_artifact_path(&p)).filter(|p| artifact_kind(p).is_some()).ok_or_else(invalid)?;
    let chat = field("artifactConversationId");
    let from_copy = field("artifactFromCopy");
    if chat.as_ref().is_some_and(|c| c.is_empty() || c.len() > 200 || c.chars().any(char::is_control))
        || from_copy.as_ref().is_some_and(|v| v != "1" || chat.is_none())
    {
        return Err(invalid());
    }
    let recorded = records(ctx, manifest, workspace)?.into_iter().filter(|r| safe_artifact_path(&r.path).as_deref() == Some(path.as_str()))
        .find(|r| chat.as_ref().is_none_or(|c| &r.conversation_id == c)).ok_or_else(missing)?;
    // Without a named author the project's own file is meant.
    let Some(chat) = chat else {
        return Ok(Wanted { path, root: ctx.root(manifest)?, copy: false, chat: Some(recorded.conversation_id), turn_folder: String::new() });
    };
    let files = pages::ConversationFiles::load(ctx, manifest, workspace, &chat)?;
    let place = files.place(&path);
    if from_copy.is_some() && !place.copy {
        return Err(missing());
    }
    let scoped = place.manifest.ok_or_else(missing)?;
    Ok(Wanted { turn_folder: files.turn_folder(&path).to_owned(), root: ctx.root(&scoped)?, copy: place.copy, chat: Some(chat), path })
}

impl Wanted {
    fn absolute(&self) -> ProjectsResult<PathBuf> {
        let file = pfs::checked_path(&self.root, &self.path, false)?;
        match std::fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() => Ok(file),
            _ => Err(missing()),
        }
    }
    /// The turns that kept this file, and its name inside their folder.
    fn turns(&self, profile: &Path) -> Option<(TurnStore, PathBuf)> {
        let folder = if self.turn_folder.is_empty() { self.root.clone() } else { pfs::checked_path(&self.root, &self.turn_folder, false).ok()? };
        let inside = if self.turn_folder.is_empty() { Some(self.path.as_str()) } else { self.path.strip_prefix(&self.turn_folder).and_then(|p| p.strip_prefix('/')) }?;
        Some((TurnStore::open(&folder, profile).ok()?, PathBuf::from(inside)))
    }
    fn bytes(&self, profile: &Path, version: Option<&str>) -> ProjectsResult<Vec<u8>> {
        let too_large = || refusal(413, "artifact_too_large");
        if let Some(version) = version {
            let gone = || refusal(404, "artifact_version_gone");
            let (turns, inside) = self.turns(profile).ok_or_else(gone)?;
            return turns.file_version(&inside, version, MAX_FILE).ok().flatten().ok_or_else(gone);
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        std::fs::File::open(self.absolute()?)?.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_FILE { Err(too_large()) } else { Ok(bytes) }
    }
}

/// The turn's answer, and the last message to that agent before it.
fn asked(ctx: &ProjectsContext, workspace: &str, chat: &str, run: Option<&str>) -> ProjectsResult<replies::FileQuestion> {
    let conversations = codevalanche_conversations::Context::new(ctx.clone());
    let messages: Vec<Value> = codevalanche_conversations::messages::list_all(&conversations, workspace)
        .map_err(|error| ProjectsError::new(error.status, "", error.message))?
        .iter().filter(|m| m.conversation_id == chat).filter_map(|m| serde_json::to_value(m).ok()).collect();
    Ok(asked_in(&messages, run))
}
fn asked_in(messages: &[Value], run: Option<&str>) -> replies::FileQuestion {
    let answer = messages.iter().rposition(|m| m["role"] == "assistant" && run.is_none_or(|run| m["runId"] == run));
    let request = messages[..answer.unwrap_or(0)].iter().rev().find(|m| m["role"] == "user");
    let words = request.and_then(|m| m["body"].as_str()).map(|text| text.chars().take(ASKED_MAX).collect::<String>());
    replies::FileQuestion {
        text: words,
        message_id: answer.map_or(Echo::Current(None), |i| Echo::from_owner(&messages[i]["id"])),
    }
}

/// The turn that wrote the content `current`. A version put back is still the work of the turn that wrote it.
fn written_by(versions: &[FileVersion], current: Option<&str>) -> Option<String> {
    versions.iter().filter(|v| Some(v.digest.as_str()) == current).filter_map(|v| v.turn.as_ref()).find(|turn| !turn.starts_with(RESTORE_TURN)).cloned()
}

/// The turn behind the content asked about, and whether that is an older version no agent wrote: it answers no request.
fn author_of(versions: &[FileVersion], current: Option<&str>, version: Option<&str>) -> (Option<String>, bool) {
    let run = written_by(versions, version.or(current));
    let nobodys = version.is_some() && version != current && run.is_none();
    (run, nobodys)
}

/// The file as it is now and its versions; `asked` is about `version` when one is named.
fn describe(ctx: &ProjectsContext, workspace: &str, file: &Wanted, version: Option<&str>) -> ProjectsResult<replies::FileHistory> {
    // A history that could not be read is said so: an empty list means that nothing was kept.
    let kept = file.turns(&ctx.profile_dir).and_then(|(turns, inside)| {
        turns.file_versions(&inside).inspect_err(|error| eprintln!("[codevalanche] a file's history could not be read: {error}")).ok()
    });
    let unread = kept.is_none();
    let (mut versions, current) = kept.unwrap_or_default();
    versions.truncate(MAX_VERSIONS);
    let meta = file.absolute().ok().and_then(|p| std::fs::metadata(p).ok());
    let modified = meta.as_ref().and_then(|m| m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    let (run, nobodys) = author_of(&versions, current.as_deref(), version);
    let about = file.chat.as_deref().filter(|_| !nobodys).map(|chat| asked(ctx, workspace, chat, run.as_deref())).transpose()?;
    Ok(replies::FileHistory {
        ok: Flag, workspace_id: workspace.into(), path: file.path.clone(),
        conversation_id: file.chat.clone(), from_agent_copy: file.copy,
        missing: meta.is_none(), size: meta.map(|m| m.len()), modified_at_ms: modified, current,
        versions: versions.into_iter().map(|row| replies::FileRevision {
            digest: row.digest, at_ms: row.at_ms, turn: row.turn,
        }).collect(),
        history_unread: unread, asked: about,
    })
}

fn restore(ctx: &ProjectsContext, file: &Wanted, version: &str, seen: Option<&str>, request: &str) -> ProjectsResult<replies::FileRestored> {
    let gone = || refusal(404, "artifact_version_gone");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    let (turns, inside) = file.turns(&ctx.profile_dir).ok_or_else(gone)?;
    match turns.restore_version(&inside, version, seen, &format!("{RESTORE_TURN}{request}"), now) {
        Ok(PathRestore::Restored(_)) => Ok(replies::FileRestored { ok: Flag, current: version.into() }),
        Ok(PathRestore::ChangedSince) => Err(refusal(409, "artifact_changed")),
        Ok(PathRestore::NoSnapshot) => Err(gone()),
        Err(error) if error.code == FsErrorCode::LockBusy => Err(refusal(409, "artifact_in_use")),
        Err(error) => {
            eprintln!("[codevalanche] a version could not be put back: {error}");
            Err(refusal(500, "artifact_restore_failed"))
        }
    }
}

pub(super) fn answer(body: impl replies::VersionReply) -> ExtensionResponse {
    let status = 200;
    #[cfg(test)]
    let status = replies::tests::status(status);
    let body = json!(body);
    let headers = [("content-type", "application/json"), ("cache-control", "no-store"), ("x-content-type-options", "nosniff")];
    ExtensionResponse { status, headers: headers.map(|(k, v)| (k.to_owned(), v.to_owned())).to_vec(), body: serde_json::to_vec(&body).unwrap_or_default() }
}
fn failed(error: ProjectsError) -> ExtensionResponse {
    super::projects::response(codevalanche_projects::http::error_response(error))
}

struct ArtifactVersions {
    base: ProjectsContext,
}
impl ArtifactVersions {
    fn admit(&self, session: &AdmittedSession, workspace: &str, action: &str) -> ProjectsResult<(ProjectsContext, Value)> {
        let mut ctx = self.base.clone();
        ctx.tenant_id = session.tenant_id.clone();
        ctx.owner_id = session.user_id.clone();
        ctx.now = super::fn4::canonical_now().map_err(|_| refusal(500, "projects_clock"))?;
        ctx.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
        let manifest = codevalanche_projects::registry::read_manifest(&ctx, workspace)?;
        ctx.authorize_workspace(&manifest, action)?;
        Ok((ctx, manifest))
    }

    fn get(&self, session: &AdmittedSession, workspace: &str, query: &BTreeMap<String, String>) -> ProjectsResult<ExtensionResponse> {
        let (ctx, manifest) = self.admit(session, workspace, "workspace.read")?;
        let file = wanted(&ctx, &manifest, workspace, |key| query.get(key).cloned())?;
        let version = query.get("version").map(String::as_str);
        if version.is_some_and(|v| !is_digest(v)) {
            return Err(invalid());
        }
        match query.get("view").map(String::as_str) {
            None => describe(&ctx, workspace, &file, version).map(answer),
            Some("file") => {
                let body = file.bytes(&ctx.profile_dir, version)?;
                let headers = [("content-type", mime(&file.path)), ("cache-control", "no-store"), ("x-content-type-options", "nosniff"),
                    ("content-security-policy", FILE_CSP), ("referrer-policy", "no-referrer")];
                Ok(ExtensionResponse { status: 200, headers: headers.map(|(k, v)| (k.to_owned(), v.to_owned())).to_vec(), body })
            }
            _ => Err(invalid()),
        }
    }

    fn post(&self, session: &AdmittedSession, workspace: &str, body: &[u8]) -> ProjectsResult<ExtensionResponse> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Restore {
            action: String,
            expected_workspace_id: String,
            path: String,
            artifact_conversation_id: Option<String>,
            artifact_from_copy: Option<String>,
            version: String,
            /// The content the person saw; null when the file was gone.
            seen: Option<String>,
            request_id: String,
        }
        let (ctx, manifest) = self.admit(session, workspace, "workspace.edit")?;
        let request: Restore = serde_json::from_slice(body).map_err(|_| invalid())?;
        if request.action != "restore" || !is_digest(&request.version) || request.seen.as_deref().is_some_and(|s| !is_digest(s))
            || uuid::Uuid::parse_str(&request.request_id).is_err()
        {
            return Err(invalid());
        }
        let file = wanted(&ctx, &manifest, workspace, |key| match key {
            "expectedWorkspaceId" => Some(request.expected_workspace_id.clone()),
            "path" => Some(request.path.clone()),
            "artifactConversationId" => request.artifact_conversation_id.clone(),
            "artifactFromCopy" => request.artifact_from_copy.clone(),
            _ => None,
        })?;
        restore(&ctx, &file, &request.version, request.seen.as_deref(), &request.request_id).map(answer)
    }
}

impl ArtifactVersions {
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let workspace = workspace_of(request.uri.path()).ok_or("artifact_versions_path")?;
        let answered = match request.method.as_str() {
            "GET" => {
                let query = url::form_urlencoded::parse(request.uri.query().unwrap_or("").as_bytes()).into_owned().collect();
                self.get(request.session, &workspace, &query)
            }
            "POST" => self.post(request.session, &workspace, request.body),
            _ => return Ok(ExtensionResponse { status: 405, headers: Vec::new(), body: Vec::new() }),
        };
        Ok(answered.unwrap_or_else(failed))
    }
}

/// Answered at the projects' own door (`projects.rs`), with the same session and workspace checks.
pub(super) fn owns(path: &str) -> bool {
    workspace_of(path).is_some()
}
pub(super) fn serve(base: &ProjectsContext, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
    ArtifactVersions { base: base.clone() }.serve(request)
}

#[cfg(test)]
#[path = "artifact_versions_tests.rs"]
mod tests;
