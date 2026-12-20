//! L4b: the Supabase tools in a native run, as the incumbent's
//! `runSupabaseTool` (`lib/desktop/supabase/codevalancheSupabaseTools.ts`)
//! over `runServiceAction` (`lib/desktop/connected-services/serviceActionRunner.ts`),
//! `requestServiceApproval` / `consumeServiceApproval`
//! (`studioAgentLoopServiceApprovals.ts`) and the run scope
//! (`serviceConversationRuntime.ts`, `serviceRunScope.ts`).
//!
//! FN-2 owns the folder binding, the connector record, the official MCP
//! client and the encrypted action history (`Services::execute_supabase_tool`,
//! `record_action`); this module is the run side: who asks (the run's own
//! conversation, never the model), the change confirmation as an approval
//! card on the run (`supabase.change`, `remote.execute`), the conversation
//! consent in the Studio approval document, the action history records, and
//! the answer the model reads (`{code}: {explanation}`).
//!
//! Offered (`supabaseToolsAvailable`) while the profile has
//! `supabase-folders.json`: the secret protector always resolves with a
//! profile on the shipped platforms (DPAPI, Keychain, Secret Service).
use super::agents_tools_approvals::ToolApprovals;
use codevalanche_agent_runtime::runtime::tool_approvals::ToolDecision;
use codevalanche_projects::fs::json_stringify;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use codevalanche_agent_runtime::{runtime::RunScope, AgentContext};
use codevalanche_ai_connections::json_compat::{from_host, to_host};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

/// `CODEVALANCHE_STUDIO_APPROVAL_STORE_FORMAT`.
pub const APPROVAL_FORMAT: &str = "codevalanche.studio.approval-store.v1";
/// `PENDING_APPROVAL_TTL_MS`.
const PENDING_TTL_MS: i64 = 10 * 60 * 1_000;
/// `MAX_APPROVAL_REQUESTS`, `MAX_ISSUED_AUTHORIZATIONS`.
const MAX_REQUESTS: usize = 512;
const MAX_ISSUED: usize = 2_048;

/// The conversation an action belongs to (`ServiceConversationScope`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceScope {
    pub tenant_id: String,
    pub user_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
}

/// FN-2's Supabase owner, as the run side reaches it.
pub trait SupabasePort: Send + Sync {
    /// `readSupabaseBinding(folder)`.
    fn binding(&self, folder: &Path) -> Result<Option<Value>, String>;
    /// `readCodevalancheConnectorStore().records.supabase` (`None`: no store or record).
    fn connector(&self) -> Option<Value>;
    /// `executeSupabaseTool` with the run's confirmation, connection authority,
    /// cancellation and dispatch mark.
    fn execute(&self, call: SupabaseExecute<'_>) -> Result<Value, String>;
    /// `ServiceActionHistory.append`.
    fn record(&self, scope: &ServiceScope, action: &Value) -> Result<(), String>;
}
pub struct SupabaseExecute<'a> {
    pub folder: &'a Path,
    pub tool: &'a str,
    pub arguments: &'a Value,
    pub confirm: &'a dyn Fn(&Value) -> Result<bool, String>,
    pub expected_connection: &'a str,
    pub cancelled: &'a (dyn Fn() -> bool + Sync),
    pub on_dispatch: &'a mut dyn FnMut(),
}

/// The Studio approval document of the scope's workspace
/// (`mutateApprovalDocumentAsync`).
pub trait ApprovalDocuments: Send + Sync {
    fn mutate(&self, scope: &ServiceScope, mutation: &mut dyn FnMut(&mut Value, &str) -> Result<Value, String>) -> Result<Value, String>;
}

/// One Supabase call of one run.
pub struct SupabaseCall<'a> {
    pub run_id: &'a str,
    /// `"codex"` or `"claude-code"`.
    pub harness_id: &'a str,
    /// The run's workspace root (`input.workspaceRoot`).
    pub folder: &'a Path,
    pub tool: &'a str,
    pub arguments: &'a Map<String, Value>,
    pub cancelled: &'a (dyn Fn() -> bool + Sync),
    /// `resolveServiceRunScope(runId, folder)`.
    pub scope: &'a dyn Fn() -> Result<ServiceScope, String>,
}
pub struct SupabaseDeps<'a> {
    pub port: &'a dyn SupabasePort,
    pub documents: &'a dyn ApprovalDocuments,
    pub approvals: &'a dyn ToolApprovals,
    pub now: &'a dyn Fn() -> i64,
    pub new_id: &'a dyn Fn() -> String,
}

/// The names of the offered tools (`SUPABASE_TOOLS`).
pub fn is_tool(name: &str) -> bool {
    matches!(name, "supabase_list_tables" | "supabase_query" | "supabase_change")
}

/// `supabaseToolsAvailable(env)`.
pub fn offered(user_data: Option<&Path>) -> bool {
    user_data.is_some_and(|dir| dir.join("supabase-folders.json").exists())
}

/// `serviceOperationHash`: sha256 of `JSON.stringify(value)`.
pub fn operation_hash(value: &Value) -> String {
    hex(Sha256::digest(json_stringify(value, false).as_bytes()))
}
fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// `runSupabaseTool`: `{ content }`, or `{ isError: true, content }` with the
/// code and the incumbent's explanation.
pub fn run(call: &SupabaseCall<'_>, deps: &SupabaseDeps<'_>) -> Value {
    match run_inner(call, deps) {
        Ok(content) => json!({ "content": content }),
        Err(error) => {
            let code = if is_service_code(&error) { error } else { "supabase_request_failed".to_owned() };
            let explanation = match code.as_str() {
                "supabase_sign_in_again" => "Supabase sign-in has expired. Ask the user to reconnect in Connected services.",
                "service_change_denied" => "The user declined this change. Do not execute it.",
                _ => "Supabase did not confirm a successful result. Do not retry a change automatically.",
            };
            json!({ "isError": true, "content": [{ "type": "text", "text": format!("{code}: {explanation}") }] })
        }
    }
}

/// `/^(supabase_|service_)[a-z_]+$/`.
fn is_service_code(message: &str) -> bool {
    let rest = message.strip_prefix("supabase_").or_else(|| message.strip_prefix("service_"));
    rest.is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
}

/// The connection's state and authority (`connection()`).
fn connection(port: &dyn SupabasePort) -> Option<(String, String)> {
    let record = port.connector()?;
    Some((
        record["state"].as_str().unwrap_or("").to_owned(),
        operation_hash(&json!([record["clientId"], record["connectedAt"], record["issuer"], record["resourceUrl"]])),
    ))
}

fn iso(ms: i64) -> String {
    super::agents_owners_computer::iso(ms)
}

/// `String(args.query ?? "")`.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => json_stringify(other, false),
    }
}

/// `a === b` for JSON values: objects and arrays are never the same value.
fn js_strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Object(_) | Value::Array(_)), _) | (_, Some(Value::Object(_) | Value::Array(_))) => false,
        (a, b) => a == b,
    }
}

fn run_inner(call: &SupabaseCall<'_>, deps: &SupabaseDeps<'_>) -> Result<Value, String> {
    let scope = (call.scope)()?;
    let binding = deps.port.binding(call.folder)?.ok_or("supabase_choose_project")?;
    let change = call.tool == "supabase_change";
    let operation = if change { "change" } else { "read" };
    let project_name = binding["project"]["name"].as_str().unwrap_or("").to_owned();
    let project_id = binding["project"]["id"].as_str().unwrap_or("").to_owned();
    if change && binding["allowChanges"] != true {
        return Err("supabase_changes_disabled".into());
    }
    let connected = connection(deps.port);
    let Some((_, authority)) = connected.clone().filter(|(state, _)| state == "connected") else {
        deps.port.record(
            &scope,
            &json!({"id":(deps.new_id)(),"service":"supabase","operation":operation,"outcome":"reconnect","target":project_name,"at":iso((deps.now)())}),
        )?;
        return Err("supabase_sign_in_again".into());
    };
    let action_authority = operation_hash(&json!([binding["revision"], binding["project"]["id"], authority]));
    let arguments = Value::Object(call.arguments.clone());
    let input = ServiceAction {
        scope: &scope,
        service: "supabase",
        operation,
        target: &project_name,
        authority: &action_authority,
        operation_hash: &operation_hash(&json!([call.tool, arguments])),
        link: Some(format!("https://supabase.com/dashboard/project/{project_id}/editor")),
    };
    // K7.9 (RV1 M5): the card the owner answered, so the result settles its journal row.
    let asked: std::cell::RefCell<Option<String>> = std::cell::RefCell::new(None);
    let dispatched = std::cell::Cell::new(false);
    let confirm = |approval_id: &str| -> Result<ToolDecision, String> {
        *asked.borrow_mut() = Some(approval_id.to_owned());
        let mut change = json!({"project":binding["project"],"query":js_string(call.arguments.get("query"))});
        if let Some(name) = call.arguments.get("migrationName").and_then(Value::as_str) {
            change["migrationName"] = json!(name);
        }
        request_confirmation(call, deps, &change, approval_id)
    };
    let result = run_service_action(&input, deps, &confirm, &mut |mark: &mut dyn FnMut()| {
        let mut mark = || {
            dispatched.set(true);
            mark()
        };
        let mark: &mut dyn FnMut() = &mut mark;
        (call.scope)()?;
        if (call.cancelled)() {
            return Err("This operation was aborted".into());
        }
        let fresh = deps.port.binding(call.folder)?;
        let current = connection(deps.port);
        if fresh.is_none_or(|fresh| fresh["revision"] != binding["revision"])
            || current.is_none_or(|(state, now)| state != "connected" || now != authority)
        {
            return Err("supabase_project_changed".into());
        }
        let inner = |change: &Value| -> Result<bool, String> {
            Ok(change["project"]["id"] == binding["project"]["id"]
                && js_strict_eq(change.get("query"), call.arguments.get("query"))
                && deps.port.binding(call.folder)?.is_some_and(|fresh| fresh["revision"] == binding["revision"]))
        };
        deps.port.execute(SupabaseExecute {
            folder: call.folder,
            tool: call.tool,
            arguments: &arguments,
            confirm: &inner,
            expected_connection: &authority,
            cancelled: call.cancelled,
            on_dispatch: mark,
        })
    });
    // Sent and answered: done. Never sent: not done. Sent with no answer:
    // nobody knows: `unknown` at once.
    if let Some(card) = asked.borrow().as_deref() {
        match &result {
            Ok(_) => _ = codevalanche_agent_runtime::runtime::tool_approvals::report_tool_outcome(call.run_id, card, true, json!({"tool": call.tool})),
            Err(code) if !dispatched.get() => _ = codevalanche_agent_runtime::runtime::tool_approvals::report_tool_outcome(call.run_id, card, false, json!({"tool": call.tool, "error": code})),
            // Sent, then an error: it may have taken effect. Unknown now,
            // until the owner says (K7.10's card), never repeated on its own.
            Err(code) => _ = codevalanche_agent_runtime::runtime::tool_approvals::report_tool_unknown(call.run_id, card, json!({"tool": call.tool, "error": code})),
        }
    }
    Ok(result?["content"].clone())
}

/// `requestSupabaseConfirmation`: never a card that would show a secret.
/// n10-NATIV final audit: a secret-looking change is not refused by the app;
/// its card shows it masked and the owner's answer (or full access) decides.
fn request_confirmation(call: &SupabaseCall<'_>, deps: &SupabaseDeps<'_>, change: &Value, approval_id: &str) -> Result<ToolDecision, String> {
    let mask = codevalanche_agent_runtime::http::runs::redaction::projection_text;
    let (raw_query, raw_name) = (change["query"].as_str().unwrap_or(""), change["project"]["name"].as_str().unwrap_or(""));
    let (query, name) = (mask(raw_query), mask(raw_name));
    let mut request = json!({"harnessId":call.harness_id,"method":"supabase.change","title":"Supabase","commandPreview":query,"cwd":name});
    // RV1 N3: the card says that part of the text is hidden.
    if query != raw_query || name != raw_name {
        request["masked"] = json!(true);
    }
    deps.approvals.ask(call.run_id, approval_id, "remote.execute", request, call.cancelled)
}

/// `ServiceActionInput`.
pub struct ServiceAction<'a> {
    pub scope: &'a ServiceScope,
    pub service: &'a str,
    pub operation: &'a str,
    pub target: &'a str,
    pub authority: &'a str,
    pub operation_hash: &'a str,
    pub link: Option<String>,
}

/// `runServiceAction`: the owner's card for anything but a read (S30-01:
/// every time, never an older conversation consent), a durable `running`
/// record before the call, then its outcome.
pub fn run_service_action(
    input: &ServiceAction<'_>,
    deps: &SupabaseDeps<'_>,
    confirm: &dyn Fn(&str) -> Result<ToolDecision, String>,
    execute: &mut dyn FnMut(&mut dyn FnMut()) -> Result<Value, String>,
) -> Result<Value, String> {
    let id = (deps.new_id)();
    let binding = json!({"conversationId":input.scope.conversation_id,"service":input.service,"authority":input.authority,"operationHash":input.operation_hash});
    let mut action = json!({"id":id,"service":input.service,"operation":input.operation,"target":input.target,"at":iso((deps.now)())});
    if let Some(link) = &input.link {
        action["link"] = json!(link);
    }
    let with = |outcome: &str, fresh: bool| {
        let mut record = action.clone();
        if fresh {
            record["at"] = json!(iso((deps.now)()));
        }
        record["outcome"] = json!(outcome);
        record
    };
    let mut dispatching = false;
    let outcome = (|| -> Result<Value, String> {
        if input.operation != "read" {
            let approval_id = format!("native_service_{}_{}", input.service, (deps.new_id)());
            // S30-01: the card is asked every time; nothing in the document
            // stands in for it.
            deps.documents.mutate(input.scope, &mut |document, now| {
                request_service_approval(document, &binding, now, &approval_id)
            })?;
            let choice = confirm(&approval_id)?;
            let consumed = deps.documents.mutate(input.scope, &mut |document, now| {
                consume_service_approval(document, &binding, &approval_id, choice, now)
            })?;
            if consumed != true {
                return Err(if choice == ToolDecision::Deny { "service_change_denied" } else { "service_approval_expired" }.into());
            }
        }
        deps.port.record(input.scope, &with("running", false))?;
        let result = execute(&mut || dispatching = true)?;
        let _ = deps.port.record(input.scope, &with("success", true));
        Ok(result)
    })();
    if let Err(code) = &outcome {
        let outcome = match code.as_str() {
            "service_change_denied" => "denied",
            "supabase_sign_in_again" => "reconnect",
            _ if dispatching && input.operation != "read" => "running",
            _ => "failed",
        };
        let _ = deps.port.record(input.scope, &with(outcome, true));
    }
    outcome
}

/// `identity(binding)` of `studioAgentLoopServiceApprovals.ts`.
fn identity(binding: &Value) -> Result<(String, String), String> {
    let field = |key: &str| binding[key].as_str().filter(|v| !v.is_empty() && v.encode_utf16().count() <= 512);
    if ["conversationId", "service", "authority", "operationHash"].iter().any(|key| field(key).is_none()) {
        return Err("service_approval_binding_invalid".into());
    }
    let key = operation_hash(&json!([binding["conversationId"], binding["service"], binding["authority"]]));
    let request = operation_hash(&json!([key, binding["operationHash"]]));
    Ok((format!("service:{key}"), request))
}
fn plus_ms(iso_text: &str, ms: i64) -> String {
    iso(parse_ms(iso_text).unwrap_or(0) + ms)
}
fn parse_ms(text: &str) -> Option<i64> {
    time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
}
fn touch(document: &mut Value, now: &str) {
    let revision = document["revision"].as_u64().unwrap_or(0);
    document["revision"] = json!(revision + 1);
    document["updatedAt"] = json!(now);
}

/// `requestServiceApproval`: a pending request for this one change. Always
/// `false` (S30-01): a conversation consent kept from before S3
/// (`service-conversation:*`, consumed) is left in the file, readable, but is
/// never an approval: every change asks its own card, which goes through the
/// S3 grant, journal and `unknown` check.
pub fn request_service_approval(document: &mut Value, binding: &Value, now: &str, id: &str) -> Result<Value, String> {
    let (intent, request) = identity(binding)?;
    let rows = document["approvalRequests"].as_array_mut().ok_or("approval_store_corrupt:invalid_collections")?;
    rows.push(json!({"id":id,"category":"network_access","intentId":intent,"requestHash":request,"state":"pending","createdAt":now,"expiresAt":plus_ms(now, PENDING_TTL_MS),"decidedAt":null,"consumedAt":null,"pausedRunId":null}));
    trim(document);
    touch(document, now);
    Ok(json!(false))
}

/// `consumeServiceApproval`.
pub fn consume_service_approval(document: &mut Value, binding: &Value, id: &str, choice: ToolDecision, now: &str) -> Result<Value, String> {
    let (intent, request) = identity(binding)?;
    let rows = document["approvalRequests"].as_array_mut().ok_or("approval_store_corrupt:invalid_collections")?;
    let Some(row) = rows.iter_mut().find(|r| {
        r["id"] == id && r["intentId"] == intent.as_str() && r["requestHash"] == request.as_str() && r["category"] == "network_access"
    }) else {
        return Ok(json!(false));
    };
    let expired = parse_ms(row["expiresAt"].as_str().unwrap_or("")).is_none_or(|at| Some(at) <= parse_ms(now));
    if row["state"] != "pending" || expired {
        return Ok(json!(false));
    }
    let deny = choice == ToolDecision::Deny;
    row["state"] = json!(if deny { "denied" } else { "consumed" });
    row["decidedAt"] = json!(now);
    row["consumedAt"] = if deny { Value::Null } else { json!(now) };
    // S30-01: "for this conversation" no longer leaves a consent behind; the
    // answer approves this one change only.
    touch(document, now);
    Ok(json!(!deny))
}

/// `trimApprovalDocument`.
fn trim(document: &mut Value) {
    let protected_issued: Vec<bool> = document["issuedAuthorizations"]
        .as_array()
        .map(|all| all.iter().map(|i| !i["pausedRunId"].is_null() || !i["activeResumeAttemptId"].is_null()).collect())
        .unwrap_or_default();
    if let Some(issued) = document["issuedAuthorizations"].as_array_mut() {
        trim_with(issued, MAX_ISSUED, &protected_issued);
    }
    let referenced: Vec<Value> = document["issuedAuthorizations"]
        .as_array()
        .map(|all| all.iter().map(|i| i["approvalRequestId"].clone()).collect())
        .unwrap_or_default();
    if let Some(requests) = document["approvalRequests"].as_array_mut() {
        let protected: Vec<bool> = requests.iter().map(|r| r["state"] == "pending" || referenced.contains(&r["id"])).collect();
        trim_with(requests, MAX_REQUESTS, &protected);
    }
}
/// `trimWithProtected`: the oldest unprotected entries go first.
fn trim_with(values: &mut Vec<Value>, limit: usize, protected: &[bool]) {
    if values.len() <= limit {
        return;
    }
    let mut remove = values.len() - limit;
    let mut index = 0;
    values.retain(|_| {
        let keep = protected.get(index).copied().unwrap_or(false) || remove == 0;
        if !keep {
            remove -= 1;
        }
        index += 1;
        keep
    });
}

/// The Studio approval documents on disk
/// (`studioAgentLoopApprovalStorePersistence.ts`): one file per workspace
/// under the root, the directory lock `proper-lockfile` and the kernel host
/// share, and the atomic pretty-printed write.
pub struct FileApprovalDocuments {
    pub root: PathBuf,
}
impl FileApprovalDocuments {
    /// `resolveCodevalancheStudioApprovalStoreRoot` for a desktop profile.
    pub fn from_values(values: &std::collections::BTreeMap<String, String>) -> Option<Self> {
        let absolute = |key: &str| values.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()).map(PathBuf::from);
        if let Some(explicit) = absolute("CODEVALANCHE_STUDIO_APPROVAL_STORE_ROOT") {
            return explicit.is_absolute().then_some(Self { root: explicit });
        }
        let profile = absolute("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|p| p.is_absolute())?;
        Some(Self { root: profile.join("control-plane").join("studio-approvals") })
    }
    /// `resolveApprovalStoreFilePath`.
    pub fn path(&self, scope: &ServiceScope) -> Result<PathBuf, String> {
        if [&scope.tenant_id, &scope.user_id, &scope.workspace_id].iter().any(|v| v.trim().is_empty()) {
            return Err("studio_approval_store_scope_required".into());
        }
        let key = hex(Sha256::digest(format!("{}\0{}\0{}", scope.tenant_id, scope.user_id, scope.workspace_id).as_bytes()));
        Ok(self.root.join(format!("{key}.json")))
    }
}
impl ApprovalDocuments for FileApprovalDocuments {
    fn mutate(&self, scope: &ServiceScope, mutation: &mut dyn FnMut(&mut Value, &str) -> Result<Value, String>) -> Result<Value, String> {
        let file = self.path(scope)?;
        std::fs::create_dir_all(&self.root).map_err(|_| "approval_store_unavailable")?;
        let lock = PathBuf::from(format!("{}.lock", file.display()));
        let started = std::time::Instant::now();
        let guard = loop {
            let now = super::agents_owners_computer::now_ms();
            match codevalanche_fs_journal::lock::try_acquire_directory(&lock, now, 30_000) {
                Ok(Some(guard)) => break guard,
                Ok(None) if started.elapsed() < std::time::Duration::from_secs(300) => {
                    std::thread::sleep(std::time::Duration::from_millis(20))
                }
                Ok(None) => return Err("approval_store_lock_timeout".into()),
                Err(_) => return Err("approval_store_lock_failed".into()),
            }
        };
        let now = iso(super::agents_owners_computer::now_ms());
        let outcome = (|| {
            let mut document = read_document(&file, scope, &now)?;
            let value = mutation(&mut document, &now)?;
            codevalanche_projects::fs::write_json(&file, &document).map_err(|_| "approval_store_write_failed".to_owned())?;
            Ok(value)
        })();
        let released = guard.release();
        match (outcome, released) {
            (Ok(_), Err(_)) => Err("approval_store_release_failed".into()),
            (outcome, _) => outcome,
        }
    }
}

/// `readApprovalDocument` + `parseApprovalDocument`.
pub fn read_document(file: &Path, scope: &ServiceScope, now: &str) -> Result<Value, String> {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"format":APPROVAL_FORMAT,"revision":0,"tenantId":scope.tenant_id,"userId":scope.user_id,"workspaceId":scope.workspace_id,"approvalRequests":[],"issuedAuthorizations":[],"createdAt":now,"updatedAt":now}));
        }
        Err(_) => return Err("approval_store_corrupt:unreadable".into()),
    };
    let mut value: Value = serde_json::from_slice(&bytes).map_err(|_| "approval_store_corrupt:invalid_json".to_owned())?;
    parse_document(&mut value, scope)?;
    Ok(value)
}
fn parse_document(value: &mut Value, scope: &ServiceScope) -> Result<(), String> {
    let corrupt = |why: &str| format!("approval_store_corrupt:{why}");
    if !value.is_object() || !matches!(value["format"].as_str(), Some(APPROVAL_FORMAT | "creator.studio.approval-store.v1")) {
        return Err(corrupt("invalid_format"));
    }
    if value["tenantId"] != scope.tenant_id.as_str() || value["userId"] != scope.user_id.as_str() || value["workspaceId"] != scope.workspace_id.as_str() {
        return Err("approval_store_scope_mismatch".into());
    }
    if value["revision"].as_u64().is_none() {
        return Err(corrupt("invalid_revision"));
    }
    let iso_ok = |v: &Value| v.as_str().and_then(parse_js_date).is_some();
    let nullable = |v: &Value| v.is_null() || iso_ok(v);
    let hash = |v: &Value| v.as_str().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    if !iso_ok(&value["createdAt"]) || !iso_ok(&value["updatedAt"]) {
        return Err(corrupt("invalid_timestamps"));
    }
    let (Some(requests), Some(issued)) = (value["approvalRequests"].as_array(), value["issuedAuthorizations"].as_array()) else {
        return Err(corrupt("invalid_collections"));
    };
    let request_ok = |r: &Value| {
        r.is_object()
            && r["id"].is_string()
            && matches!(r["category"].as_str(), Some("workspace_file_edits" | "terminal_exec" | "browser_preview" | "network_access"))
            && r["intentId"].is_string()
            && hash(&r["requestHash"])
            && matches!(r["state"].as_str(), Some("pending" | "approved_once" | "consumed" | "denied" | "expired" | "revoked"))
            && iso_ok(&r["createdAt"])
            && iso_ok(&r["expiresAt"])
            && nullable(&r["decidedAt"])
            && nullable(&r["consumedAt"])
            && (r["pausedRunId"].is_null() || r["pausedRunId"].is_string())
    };
    let issued_ok = |i: &Value| {
        i.is_object()
            && i["permissionRef"].is_string()
            && i["category"] == "workspace_file_edits"
            && i["source"] == "user_approved_once"
            && hash(&i["requestHash"])
            && i["approvalRequestId"].is_string()
            && i["fingerprints"].as_array().is_some_and(|f| f.iter().all(hash))
            && iso_ok(&i["createdAt"])
            && iso_ok(&i["expiresAt"])
            && (i["pausedRunId"].is_null() || i["pausedRunId"].is_string())
            && i.get("revokedAt").is_some_and(nullable)
    };
    if !requests.iter().all(request_ok) || !issued.iter().all(issued_ok) {
        return Err(corrupt("invalid_record"));
    }
    value["format"] = json!(APPROVAL_FORMAT);
    Ok(())
}
/// `Number.isFinite(Date.parse(value))` for the ISO strings the store writes.
fn parse_js_date(text: &str) -> Option<i64> {
    parse_ms(text)
}

/// FN-2's Supabase owner as this process composed it (`Services`), each call
/// with the credential snapshot current now.
pub struct Fn2Supabase {
    pub native: Arc<crate::native_route_extensions::ai_connections::NativeAiConnections>,
}
impl Fn2Supabase {
    fn parts(&self) -> (Arc<codevalanche_ai_connections::domain::AiConnections>, codevalanche_ai_connections::Context) {
        (self.native.agent_parts().0, self.native.snapshot().context)
    }
    /// `supabaseEncryptionAvailable`: the profile's secret protector.
    pub fn encryption_available(&self) -> bool {
        self.native.snapshot().context.custody.available()
    }
}
impl SupabasePort for Fn2Supabase {
    fn binding(&self, folder: &Path) -> Result<Option<Value>, String> {
        let (owner, context) = self.parts();
        Ok(owner.services().read_supabase_binding(&context, folder)?.as_ref().map(to_host))
    }
    fn connector(&self) -> Option<Value> {
        let (owner, context) = self.parts();
        owner.services().supabase_connector_record(&context).as_ref().map(to_host)
    }
    /// The run's stop interrupts the official client's I/O
    /// (`deps.signal`): a watcher turns it into FN-2's cancellation.
    fn execute(&self, call: SupabaseExecute<'_>) -> Result<Value, String> {
        let (owner, context) = self.parts();
        let token = codevalanche_ai_connections::Cancellation::new();
        let done = std::sync::atomic::AtomicBool::new(false);
        let cancelled = call.cancelled;
        let host_confirm = call.confirm;
        let confirm = move |change: &codevalanche_ai_connections::json::Value| host_confirm(&to_host(change));
        std::thread::scope(|threads| {
            threads.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Acquire) {
                    if cancelled() {
                        token.cancel();
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            });
            let outcome = owner.services().execute_supabase_tool(
                &context,
                call.folder,
                call.tool,
                from_host(call.arguments),
                codevalanche_ai_connections::services::SupabaseToolOptions {
                    confirm: Some(&confirm),
                    cancelled: Some(&token),
                    expected_connection: Some(call.expected_connection),
                    on_dispatch: Some(call.on_dispatch),
                },
            );
            done.store(true, std::sync::atomic::Ordering::Release);
            outcome.map(|value| to_host(&value))
        })
    }
    fn record(&self, scope: &ServiceScope, action: &Value) -> Result<(), String> {
        let (owner, context) = self.parts();
        let scope = codevalanche_ai_connections::services::ServiceScope {
            tenant_id: scope.tenant_id.clone(),
            user_id: scope.user_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
        };
        owner.services().record_action(&context, &scope, from_host(action))
    }
}

/// `resolveServiceRunScope(runId, folder)`: the run's own principal,
/// workspace and conversation, while that conversation still exists
/// (`getExactWorkspaceConversation`); anything else is
/// `supabase_conversation_unavailable`.
pub fn run_scope(ctx: &AgentContext, scope: &RunScope, folder: &Path) -> Result<ServiceScope, String> {
    let unavailable = || "supabase_conversation_unavailable".to_owned();
    let principal = &ctx.projects;
    // `path.resolve` on both sides, case-folded on Windows.
    let normalize = |path: &Path| {
        let text = path.to_string_lossy().into_owned();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let same_root = !scope.workspace_root.as_os_str().is_empty() && normalize(&scope.workspace_root) == normalize(folder);
    if principal.tenant_id.is_empty()
        || principal.owner_id.is_empty()
        || scope.workspace_id.is_empty()
        || scope.conversation_id.is_empty()
        || !same_root
    {
        return Err(unavailable());
    }
    let mut projects = principal.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    let store = codevalanche_conversations::Context::new(projects);
    match codevalanche_conversations::conversations::get(&store, &scope.workspace_id, &scope.conversation_id) {
        Ok(Some(_)) => Ok(ServiceScope {
            tenant_id: principal.tenant_id.clone(),
            user_id: principal.owner_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
        }),
        _ => Err(unavailable()),
    }
}

/// Whether this process can offer the Supabase tools to a run
/// (`supabaseToolsAvailable(env) && readCodevalancheSupabaseToolRunner()`):
/// the profile's folder bindings exist, its secret protector resolves, and
/// FN-2's owner is composed to run them.
pub fn available(user_data: Option<&Path>) -> bool {
    offered(user_data)
        && super::agents_owners_ai::composed_connections()
            .is_some_and(|native| Fn2Supabase { native }.encryption_available())
}

/// One Supabase call of a native run, from the Codex router or the Claude
/// bridge. `None` when this process composed no FN-2 owner (the incumbent's
/// unregistered runner).
pub fn call_in_run(
    ctx: &AgentContext,
    approval_root: Option<&Path>,
    scope: &RunScope,
    run_id: &str,
    harness_id: &str,
    tool: &str,
    arguments: &Map<String, Value>,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> Option<Value> {
    let native = super::agents_owners_ai::composed_connections()?;
    let port = Fn2Supabase { native };
    let documents = FileApprovalDocuments {
        root: approval_root.map(Path::to_path_buf).unwrap_or_default(),
    };
    let unrooted = approval_root.is_none();
    let refusing = RefusingDocuments;
    let approvals = super::agents_tools_approvals::RuntimeApprovals { ctx: ctx.clone() };
    let folder = scope.workspace_root.clone();
    let resolve = || run_scope(ctx, scope, &folder);
    let call = SupabaseCall { run_id, harness_id, folder: &folder, tool, arguments, cancelled, scope: &resolve };
    let new_id = || uuid::Uuid::new_v4().to_string();
    let deps = SupabaseDeps {
        port: &port,
        documents: if unrooted { &refusing } else { &documents },
        approvals: &approvals,
        now: &super::agents_owners_computer::now_ms,
        new_id: &new_id,
    };
    Some(run(&call, &deps))
}

/// No profile, no approval store: a change can never be consented.
struct RefusingDocuments;
impl ApprovalDocuments for RefusingDocuments {
    fn mutate(&self, _: &ServiceScope, _: &mut dyn FnMut(&mut Value, &str) -> Result<Value, String>) -> Result<Value, String> {
        Err("studio_approval_store_root_required".into())
    }
}

/// The Codex projection (`codexCliServerRequestRouter.ts`).
pub fn codex(result: &Value) -> Value {
    let items: Vec<Value> = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|part| json!({"type":"inputText","text":part["text"]}))
        .collect();
    json!({"success": result["isError"] != true, "contentItems": items})
}

#[cfg(test)]
#[path = "agents_tools_supabase_tests.rs"]
mod tests;
