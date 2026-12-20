//! L4b parity: the Supabase tools in a run replay the incumbent's own
//! `runSupabaseTool` over `runServiceAction` and the service approvals
//! (scripts/fn3/supabase-tools-oracle.mts →
//! tests/fixtures/fn3-agent-runtime/supabase-tools-node.json). The leaves are
//! scripted exactly as the oracle scripts them; everything else is this
//! module's own code.
use super::*;
use std::sync::Mutex;

fn vectors() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/fn3-agent-runtime/supabase-tools-node.json");
    serde_json::from_slice(&std::fs::read(path).expect("supabase vectors")).unwrap()
}

#[derive(Default)]
struct Seen {
    records: Vec<Value>,
    cards: Vec<Value>,
    waits: Vec<Value>,
    executes: Vec<Value>,
    scopes: usize,
    reads: usize,
    ids: usize,
}

struct Leaves {
    case: Value,
    seen: Mutex<Seen>,
    document: Mutex<Value>,
}
impl Leaves {
    fn connector_at(&self, seen: &mut Seen) -> Option<Value> {
        let record = match self.case["connectionAt"].as_array() {
            Some(all) => {
                let at = seen.reads.min(all.len() - 1);
                seen.reads += 1;
                all[at].clone()
            }
            None => self.case["connection"].clone(),
        };
        (!record.is_null()).then_some(record)
    }
}
impl SupabasePort for Leaves {
    fn binding(&self, _: &Path) -> Result<Option<Value>, String> {
        if self.case["binding"] == "unreadable" {
            return Err("supabase_storage_unavailable".into());
        }
        let after = !self.case["bindingAfterConfirm"].is_null() && !self.seen.lock().unwrap().waits.is_empty();
        let binding = if after { &self.case["bindingAfterConfirm"] } else { &self.case["binding"] };
        Ok((!binding.is_null()).then(|| binding.clone()))
    }
    fn connector(&self) -> Option<Value> {
        let mut seen = self.seen.lock().unwrap();
        self.connector_at(&mut seen)
    }
    fn execute(&self, call: SupabaseExecute<'_>) -> Result<Value, String> {
        let mut entry = json!({"tool":call.tool,"arguments":call.arguments});
        let index = {
            let mut seen = self.seen.lock().unwrap();
            seen.executes.push(entry.clone());
            seen.executes.len() - 1
        };
        let plan = &self.case["execute"];
        if let Some(error) = plan["throwBeforeDispatch"].as_str() {
            return Err(error.into());
        }
        if call.tool == "supabase_change" {
            let mut change = json!({"project":self.case["binding"]["project"]});
            let query = if plan["confirmQuery"].is_string() { &plan["confirmQuery"] } else { &call.arguments["query"] };
            if !query.is_null() {
                change["query"] = query.clone();
            }
            if let Some(name) = call.arguments["migrationName"].as_str() {
                change["migrationName"] = json!(name);
            }
            let confirmed = (call.confirm)(&change)?;
            entry["confirm"] = json!(confirmed);
            self.seen.lock().unwrap().executes[index] = entry.clone();
            if !confirmed {
                return Err("supabase_change_denied".into());
            }
        }
        // `deps.authority.read()`: the connection's authority now.
        let record = {
            let mut seen = self.seen.lock().unwrap();
            self.connector_at(&mut seen)
        };
        entry["authority"] = json!(record.map(|r| operation_hash(&json!([r["clientId"], r["connectedAt"], r["issuer"], r["resourceUrl"]]))));
        entry["expected"] = json!(call.expected_connection);
        self.seen.lock().unwrap().executes[index] = entry;
        (call.on_dispatch)();
        if let Some(error) = plan["throwAfterDispatch"].as_str() {
            return Err(error.into());
        }
        Ok(json!({"content":[{"type":"text","text":plan["text"].as_str().unwrap_or("rows")}]}))
    }
    fn record(&self, _: &ServiceScope, action: &Value) -> Result<(), String> {
        self.seen.lock().unwrap().records.push(action.clone());
        if self.case["recordFails"] == action["outcome"] {
            return Err("service_history_encryption_unavailable".into());
        }
        Ok(())
    }
}
impl ApprovalDocuments for Leaves {
    fn mutate(&self, scope: &ServiceScope, mutation: &mut dyn FnMut(&mut Value, &str) -> Result<Value, String>) -> Result<Value, String> {
        assert_eq!(scope.conversation_id, "conversation:run-1:/work/shop");
        let mut document = self.document.lock().unwrap();
        mutation(&mut document, &iso(super::super::agents_owners_computer::now_ms()))
    }
}
impl ToolApprovals for Leaves {
    fn ask(&self, run_id: &str, approval_id: &str, scope: &str, native_request: Value, _: &dyn Fn() -> bool) -> Result<ToolDecision, String> {
        let mut seen = self.seen.lock().unwrap();
        seen.cards.push(json!({"approvalId":approval_id,"scope":scope,"nativeRequest":native_request}));
        seen.waits.push(json!({"approvalId":approval_id,"method":native_request["method"],"scope":scope,"harnessId":native_request["harnessId"],"runId":run_id}));
        match self.case["decision"].as_str().unwrap() {
            "cancel" => Err("native_approval_cancelled".into()),
            "allow_session" => Ok(ToolDecision::AllowSession),
            "deny" => Ok(ToolDecision::Deny),
            _ => Ok(ToolDecision::AllowOnce),
        }
    }
}

/// The oracle's placeholders: each distinct UUID in order of appearance.
struct Placeholders(Vec<String>);
impl Placeholders {
    fn normalize(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) if is_iso(text) => json!("<at>"),
            Value::String(text) => json!(self.replace(text)),
            Value::Array(items) => Value::Array(items.iter().map(|v| self.normalize(v)).collect()),
            Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), self.normalize(v))).collect()),
            other => other.clone(),
        }
    }
    fn replace(&mut self, text: &str) -> String {
        let pattern = regex::Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
        pattern
            .replace_all(text, |found: &regex::Captures<'_>| {
                let id = found[0].to_owned();
                let index = self.0.iter().position(|seen| *seen == id).unwrap_or_else(|| {
                    self.0.push(id);
                    self.0.len() - 1
                });
                format!("<id{index}>")
            })
            .into_owned()
    }
}
fn is_iso(text: &str) -> bool {
    regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$").unwrap().is_match(text)
}

#[test]
fn service_codes_follow_the_incumbent_pattern() {
    for (message, code) in [
        ("supabase_project_changed", true),
        ("service_change_denied", true),
        ("supabase_", false),
        ("supabase_Bad", false),
        ("supabase_request failed", false),
        ("native_approval_cancelled", false),
        ("This operation was aborted", false),
    ] {
        assert_eq!(is_service_code(message), code, "{message}");
    }
    assert_eq!(js_string(Some(&json!(["a", null, 1]))), "a,,1");
    assert_eq!(js_string(Some(&json!({"a": 1}))), "[object Object]");
    assert_eq!(js_string(Some(&json!(1.5))), "1.5");
}

/// The Studio approval documents on disk, as
/// `studioAgentLoopApprovalStorePersistence.ts` keeps them: one file per
/// workspace named by the scope hash, written whole and pretty-printed under
/// the directory lock, read back with the same checks.
#[test]
fn approval_documents_persist_like_the_incumbent_store() {
    let temp = tempfile::tempdir().unwrap();
    let mut values = std::collections::BTreeMap::new();
    assert!(FileApprovalDocuments::from_values(&values).is_none(), "no profile, no store");
    values.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), temp.path().display().to_string());
    let store = FileApprovalDocuments::from_values(&values).unwrap();
    assert_eq!(store.root, temp.path().join("control-plane").join("studio-approvals"));
    values.insert("CODEVALANCHE_STUDIO_APPROVAL_STORE_ROOT".to_owned(), "relative".to_owned());
    assert!(FileApprovalDocuments::from_values(&values).is_none(), "a relative root is refused");
    let scope = ServiceScope {
        tenant_id: "tenant".into(),
        user_id: "user".into(),
        workspace_id: "workspace".into(),
        conversation_id: "conversation".into(),
    };
    let file = store.path(&scope).unwrap();
    assert_eq!(
        file.file_name().unwrap().to_str().unwrap(),
        format!("{}.json", hex(Sha256::digest(b"tenant\0user\0workspace")))
    );
    assert_eq!(
        store.path(&ServiceScope { workspace_id: " ".into(), ..scope.clone() }).unwrap_err(),
        "studio_approval_store_scope_required"
    );
    let binding = json!({"conversationId":"conversation","service":"supabase","authority":"a","operationHash":"o"});
    // First ask: a pending request, consumed for the conversation.
    let asked = store.mutate(&scope, &mut |doc, now| request_service_approval(doc, &binding, now, "native_service_supabase_1")).unwrap();
    assert_eq!(asked, json!(false));
    let consumed = store
        .mutate(&scope, &mut |doc, now| consume_service_approval(doc, &binding, "native_service_supabase_1", ToolDecision::AllowSession, now))
        .unwrap();
    assert_eq!(consumed, json!(true));
    // S30-01: the next change in the same conversation asks its own card;
    // "for this conversation" leaves no consent behind.
    let again = store.mutate(&scope, &mut |doc, now| request_service_approval(doc, &binding, now, "native_service_supabase_2")).unwrap();
    assert_eq!(again, json!(false));
    let bytes = std::fs::read(&file).unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(text.starts_with("{\n  \"format\": \"codevalanche.studio.approval-store.v1\""), "{text}");
    assert!(text.ends_with("}\n"));
    let document: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(document["revision"], 3);
    let ids: Vec<&str> = document["approvalRequests"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["native_service_supabase_1", "native_service_supabase_2"]);
    assert_eq!(document["approvalRequests"][1]["state"], "pending");
    assert!(!PathBuf::from(format!("{}.lock", file.display())).exists(), "the lock is released");
    // A held lock is waited for, not broken while fresh.
    let lock = PathBuf::from(format!("{}.lock", file.display()));
    // A bare directory is recoverable after a crash on Windows. Hold the
    // real journal guard so the competing writer sees a live peer.
    let peer = codevalanche_fs_journal::lock::try_acquire_directory(
        &lock, crate::native_composition::agents_owners_computer::now_ms(), 30_000,
    ).unwrap().expect("the peer owns the approval document");
    let started = std::time::Instant::now();
    let releaser = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        peer.release().unwrap();
    });
    store.mutate(&scope, &mut |_, _| Ok(json!(null))).unwrap();
    assert!(started.elapsed() >= std::time::Duration::from_millis(100));
    releaser.join().unwrap();
    // Another workspace's document under this name is refused.
    let other = ServiceScope { tenant_id: "elsewhere".into(), ..scope.clone() };
    std::fs::write(store.path(&other).unwrap(), &text).unwrap();
    assert_eq!(store.mutate(&other, &mut |_, _| Ok(json!(null))).unwrap_err(), "approval_store_scope_mismatch");
    std::fs::write(&file, "{").unwrap();
    assert_eq!(store.mutate(&scope, &mut |_, _| Ok(json!(null))).unwrap_err(), "approval_store_corrupt:invalid_json");
}

/// `trimApprovalDocument`: pending and referenced requests survive; the
/// oldest settled ones go first.
#[test]
fn approval_requests_are_trimmed_oldest_settled_first() {
    let row = |id: usize, state: &str| json!({"id":format!("r{id}"),"state":state});
    let mut requests: Vec<Value> = (0..MAX_REQUESTS + 2).map(|i| row(i, if i == 0 { "pending" } else { "consumed" })).collect();
    requests.push(row(9_999, "pending"));
    let mut document = json!({"approvalRequests":requests,"issuedAuthorizations":[{"approvalRequestId":"r1","pausedRunId":null,"activeResumeAttemptId":null}]});
    trim(&mut document);
    let ids: Vec<&str> = document["approvalRequests"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids.len(), MAX_REQUESTS);
    assert_eq!(&ids[..4], ["r0", "r1", "r5", "r6"]);
    assert_eq!(*ids.last().unwrap(), "r9999");
}

/// `resolveServiceRunScope`: the run's own principal, workspace and
/// conversation, only while that conversation exists and the folder is the
/// run's workspace root.
#[test]
fn the_run_scope_is_the_runs_own_live_conversation() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let (storage, profile, home) = (base.join("workspaces"), base.join("profile"), base.join("home"));
    for dir in [&storage, &profile, &home] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: storage,
        profile_dir: profile,
        home_dir: home,
        tenant_id: "tenant".into(),
        owner_id: "user".into(),
        now: "2026-11-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"L4b scope"})).unwrap();
    let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let conversation = codevalanche_conversations::conversations::create(&codevalanche_conversations::Context::new(projects.clone()), &workspace, &json!({})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let ctx = AgentContext { projects: projects.clone(), request_id: "r".into(), now: projects.now.clone() };
    let scope = RunScope {
        tenant_id: "tenant".into(),
        actor_id: "user".into(),
        workspace_id: workspace.clone(),
        workspace_root: root.clone(),
        conversation_id: conversation.clone(),
    };
    assert_eq!(
        run_scope(&ctx, &scope, &root).unwrap(),
        ServiceScope { tenant_id: "tenant".into(), user_id: "user".into(), workspace_id: workspace.clone(), conversation_id: conversation.clone() }
    );
    let unavailable = Err("supabase_conversation_unavailable".to_owned());
    assert_eq!(run_scope(&ctx, &scope, &root.join("elsewhere")), unavailable, "another folder");
    let gone = RunScope { conversation_id: "conversation_gone".into(), ..scope.clone() };
    assert_eq!(run_scope(&ctx, &gone, &root), unavailable, "a conversation that does not exist");
    let anonymous = AgentContext {
        projects: codevalanche_projects::ProjectsContext { owner_id: String::new(), ..projects.clone() },
        ..ctx.clone()
    };
    assert_eq!(run_scope(&anonymous, &scope, &root), unavailable, "no principal");
}

/// S30-01: a conversation consent kept from before S3 (the row the old
/// "allow for this conversation" wrote, as it wrote it) is never an
/// approval. Each change on the product path asks its own card, and nothing
/// is sent before the answer or after a no.
#[test]
fn n10_s30_01_an_old_conversation_consent_never_skips_the_card() {
    let vectors = vectors();
    let mut case = vectors["cases"].as_array().unwrap().iter().find(|c| c["name"] == "change_allow_session_then_again").unwrap().clone();
    let connection = case["connection"].clone();
    let authority = operation_hash(&json!([connection["clientId"], connection["connectedAt"], connection["issuer"], connection["resourceUrl"]]));
    let conversation = "conversation:run-1:/work/shop";
    let action_authority = operation_hash(&json!([case["binding"]["revision"], case["binding"]["project"]["id"], authority]));
    // The old producer's row, byte for byte: `service-conversation:<key>`,
    // its own hash, consumed, with no deadline.
    let key = operation_hash(&json!([conversation, "supabase", action_authority]));
    let grant = format!("service-conversation:{key}");
    let old = json!({"id":"native_service_supabase_old:conversation","category":"network_access","intentId":grant,"requestHash":operation_hash(&json!(grant)),"state":"consumed","createdAt":"2026-11-01T00:00:00.000Z","expiresAt":"2026-11-01T00:10:00.000Z","decidedAt":"2026-11-01T00:00:01.000Z","consumedAt":"2026-11-01T00:00:01.000Z","pausedRunId":null});
    let ids = std::sync::atomic::AtomicUsize::new(0);
    let new_id = || format!("00000000-0000-4000-8000-{:012}", ids.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    let scope = || Ok(ServiceScope { tenant_id: "t".into(), user_id: "u".into(), workspace_id: "w".into(), conversation_id: conversation.into() });
    let run_change = |leaves: &Leaves, query: &str| {
        let arguments = json!({"query": query}).as_object().unwrap().clone();
        let call = SupabaseCall { run_id: "run-1", harness_id: "codex", folder: Path::new("/work/shop"), tool: "supabase_change", arguments: &arguments, cancelled: &|| false, scope: &scope };
        let deps = SupabaseDeps { port: leaves, documents: leaves, approvals: leaves, now: &|| 1_794_700_000_000, new_id: &new_id };
        run(&call, &deps)
    };
    for (decision, sent) in [("allow_once", true), ("allow_session", true), ("deny", false)] {
        case["decision"] = json!(decision);
        let leaves = Leaves { case: case.clone(), seen: Mutex::default(), document: Mutex::new(json!({"revision":0,"approvalRequests":[old.clone()],"issuedAuthorizations":[]})) };
        for (n, query) in ["update t set a=2", "delete from t"].into_iter().enumerate() {
            let answer = run_change(&leaves, query);
            let seen = leaves.seen.lock().unwrap();
            assert_eq!(seen.cards.len(), n + 1, "{decision}: change {n} asks its own card despite the old consent");
            assert_eq!(seen.cards[n]["nativeRequest"]["commandPreview"], query, "{decision}: the card shows this change");
            assert!(seen.cards[n]["nativeRequest"].get("masked").is_none(), "{decision}: nothing hidden, no note");
            assert_eq!(seen.executes.len(), if sent { n + 1 } else { 0 }, "{decision}: sent only after a yes: {answer}");
            assert_eq!(answer["isError"].as_bool().unwrap_or(false), !sent, "{decision}: {answer}");
        }
        let document = leaves.document.lock().unwrap();
        let rows = document["approvalRequests"].as_array().unwrap();
        assert_eq!(rows[0], old, "{decision}: the old row stays readable, untouched");
        assert!(rows[1..].iter().all(|r| !r["intentId"].as_str().unwrap().starts_with("service-conversation:")), "{decision}: no new conversation consent");
    }
}

/// n10-NATIV final audit: a change whose text holds something secret-looking
/// is not refused by the app. On "ask" the card shows it masked (the card
/// never shows a secret) and the owner's answer decides; on full there is no
/// card and it runs, as the agent's CLI would run it.
#[test]
fn n10_nativ_a_secret_looking_change_is_asked_masked_not_refused() {
    let vectors = vectors();
    let mut case = vectors["cases"].as_array().unwrap().iter().find(|c| c["name"] == "change_allow_session_then_again").unwrap().clone();
    case["decision"] = json!("allow_once");
    let query = "update t set k='AIzaSyA1234567890abcdefghijklmnopqrstuv'";
    let masked = codevalanche_agent_runtime::http::runs::redaction::projection_text(query);
    assert_ne!(masked, query, "precondition: the redactor masks this query");
    let ids = std::sync::atomic::AtomicUsize::new(0);
    let new_id = || format!("00000000-0000-4000-8000-{:012}", ids.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    let scope = || Ok(ServiceScope { tenant_id: "t".into(), user_id: "u".into(), workspace_id: "w".into(), conversation_id: "conversation:run-1:/work/shop".into() });
    let leaves = Leaves { case, seen: Mutex::default(), document: Mutex::new(json!({"revision":0,"approvalRequests":[],"issuedAuthorizations":[]})) };
    let arguments = json!({"query": query}).as_object().unwrap().clone();
    let call = SupabaseCall { run_id: "run-1", harness_id: "claude", folder: Path::new("/work/shop"), tool: "supabase_change", arguments: &arguments, cancelled: &|| false, scope: &scope };
    let deps = SupabaseDeps { port: &leaves, documents: &leaves, approvals: &leaves, now: &|| 1_794_700_000_000, new_id: &new_id };
    let answer = run(&call, &deps);
    let seen = leaves.seen.lock().unwrap();
    assert_eq!(seen.cards.len(), 1, "the owner is asked: {answer}");
    assert_eq!(seen.cards[0]["nativeRequest"]["commandPreview"], json!(masked), "the card shows the change masked");
    assert!(!seen.cards[0].to_string().contains("AIzaSyA1234567890"), "never the secret on the card");
    assert_eq!(seen.cards[0]["nativeRequest"]["masked"], json!(true), "RV1 N3: the card says part of the text is hidden");
    assert_eq!(seen.executes.len(), 1, "after the yes the change is sent: {answer}");
    assert!(!answer["isError"].as_bool().unwrap_or(false), "{answer}");
}
