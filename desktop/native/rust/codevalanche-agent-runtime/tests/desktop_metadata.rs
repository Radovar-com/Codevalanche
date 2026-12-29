#[path = "support/agent_message_wire.rs"]
pub mod agent_message_wire;
#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
use codevalanche_agent_runtime::http::metadata::{companion::bound_history, prompts::expand_body};
use serde_json::json;

#[test]
fn companion_budget_keeps_metadata_and_complete_newest_messages() {
    let catalog = json!({"ok":true,"workspaces":[{"id":"a"}],"conversations":[{"id":"c", "messages":[{"createdAt":"2026-01-01T00:00:00Z","body":"old"},{"createdAt":"2026-01-02T00:00:00Z","body":"new"}]}],"defaults":{"workspaceRoot":null,"modelId":null}});
    let protocol = json!({"version":1});
    let all = bound_history(catalog.clone(), &protocol, 4096, 16 * 1024 * 1024).unwrap();
    assert_eq!(
        all["conversations"][0]["messages"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(all["messageHistory"]["omittedMessageCount"], 0);
    assert_eq!(
        bound_history(catalog, &protocol, 10, 16 * 1024 * 1024).unwrap_err(),
        "companion_catalog_metadata_too_large"
    );
}

#[test]
fn companion_projection_excludes_attachment_paths() {
    use codevalanche_agent_runtime::http::metadata::companion::project_message;
    let message = json!({"id":"m","role":"assistant","body":"x","createdAt":"2026-01-01T00:00:00Z","modelId":"opaque","runStatus":"failed","attachments":[{"id":"a","fileName":"x.txt","mimeType":"text/plain","sizeBytes":1,"kind":"document","assetRelativePath":"secret"}]});
    let result = project_message(&message).unwrap();
    assert_eq!(result["outcome"], "failed");
    assert_eq!(result["attachments"][0]["origin"], "user");
    assert!(result.to_string().find("secret").is_none());
}

#[test]
fn pinned_commands_preserve_delivery_limits() {
    println!("CV_HARNESS_COMMANDS {}", codevalanche_agent_runtime::http::metadata::commands::command_reply_contracts());
    use codevalanche_agent_runtime::http::metadata::commands::codex_pinned_commands;
    let rows = codex_pinned_commands();
    let frozen: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/codex-pinned-commands.json"
    ))
    .unwrap();
    assert_eq!(serde_json::to_value(&rows).unwrap(), frozen);
    assert!(!rows.iter().any(|v| v["name"] == "goal"));
    assert_eq!(
        rows.iter().find(|v| v["name"] == "compact").unwrap()["delivery"],
        json!({"kind":"native"})
    );
    assert_eq!(
        rows.iter().find(|v| v["name"] == "mcp").unwrap()["delivery"],
        json!({"kind":"ui","target":"settings"})
    );
}

#[test]
fn native_attachment_reader_uses_canonical_root_and_refuses_escape() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        read_asset, NativeAttachmentIntegrity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("desktop-metadata-")
        .tempdir_in(root)
        .unwrap();
    let ctx = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().into(),
        profile_dir: temp.path().into(),
        home_dir: temp.path().into(),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let directory = temp.path().join(".creator/chat-attachments/batch");
    std::fs::create_dir_all(&directory).unwrap();
    let index = temp.path().join(".creator/chat-attachments/index.json");
    let row = json!({"id":"a","batchId":"batch","fileName":"x.txt","mimeType":"text/plain","sizeBytes":5,"kind":"document","assetRelativePath":".creator/chat-attachments/batch/a.b64","createdAt":"2026-01-01T00:00:00Z"});
    std::fs::write(directory.join("a.b64"), "aGVsbG8=\n").unwrap();
    std::fs::write(
        &index,
        serde_json::to_vec(&json!({"version":1,"workspaceId":"w","updatedAt":"2026-01-01T00:00:00Z","attachments":[row.clone()]}))
            .unwrap(),
    )
    .unwrap();
    let (_, bytes) = read_asset(&ctx, temp.path(), "w", "a", &NativeAttachmentIntegrity).unwrap();
    assert_eq!(bytes, b"hello");
    let mut tampered = row;
    tampered["assetRelativePath"] = json!("../../outside");
    std::fs::write(
        &index,
        serde_json::to_vec(&json!({"version":1,"workspaceId":"w","updatedAt":"2026-01-01T00:00:00Z","attachments":[tampered]}))
            .unwrap(),
    )
    .unwrap();
    assert!(read_asset(&ctx, temp.path(), "w", "a", &NativeAttachmentIntegrity).is_err());
}

#[test]
fn phone_upload_reopens_and_refusal_leaves_index_unchanged() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        read_asset, upload, NativeAttachmentIntegrity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("phone-attachments-")
        .tempdir_in(root)
        .unwrap();
    let ctx = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().into(),
        profile_dir: temp.path().into(),
        home_dir: temp.path().into(),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let attachment = upload(
        &ctx,
        temp.path(),
        "w",
        "batch",
        "hello.txt",
        "text/plain",
        "aGVsbG8=",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let id = attachment["id"].as_str().unwrap();
    assert_eq!(
        read_asset(&ctx, temp.path(), "w", id, &NativeAttachmentIntegrity)
            .unwrap()
            .1,
        b"hello"
    );
    let index = temp.path().join(".creator/chat-attachments/index.json");
    let before = std::fs::read(&index).unwrap();
    assert!(upload(
        &ctx,
        temp.path(),
        "w",
        "batch",
        "bad.png",
        "image/png",
        "bm90IHBuZw==",
        &NativeAttachmentIntegrity
    )
    .is_err());
    assert_eq!(std::fs::read(index).unwrap(), before);
}

#[test]
fn native_integrity_uses_phone_mime_and_base64_rules() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        AttachmentIntegrity, NativeAttachmentIntegrity,
    };
    let validator = NativeAttachmentIntegrity;
    let item = validator
        .normalize(
            "folder\\hello.txt",
            "TEXT/PLAIN; charset=utf-8",
            "data:text/plain;base64,aGVs bG8=",
        )
        .unwrap();
    assert_eq!(item.file_name, "hello.txt");
    assert_eq!(item.mime_type, "text/plain");
    assert_eq!(item.bytes, b"hello");
    let bad = validator
        .normalize("bad.png", "image/png", "bm90IHBuZw==")
        .err()
        .unwrap();
    assert_eq!(bad.code, "invalid_attachment");
    let mismatch = validator
        .normalize("bad.txt", "image/png", "iVBORw0KGgo=")
        .err()
        .unwrap();
    assert_eq!(mismatch.code, "attachment_mime_extension_mismatch");
}

#[test]
fn upload_expiry_keeps_queued_files() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        read_asset, upload, NativeAttachmentIntegrity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("attachment-expiry-")
        .tempdir_in(root)
        .unwrap();
    let mut ctx = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().into(),
        profile_dir: temp.path().into(),
        home_dir: temp.path().into(),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let queued = upload(
        &ctx,
        temp.path(),
        "w",
        "batch",
        "q.txt",
        "text/plain",
        "cXVldWVk",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    // The file of a message that did not get through and waits for Send again.
    let unsent = upload(&ctx, temp.path(), "w", "batch", "u.txt", "text/plain", "dW5zZW50", &NativeAttachmentIntegrity).unwrap();
    // The file of a draft nobody sent yet: a restart puts it back in the composer.
    let drafted = upload(&ctx, temp.path(), "w", "batch", "d.txt", "text/plain", "ZHJhZnQ=", &NativeAttachmentIntegrity).unwrap();
    std::fs::write(
        temp.path().join(".creator/studio-ui-state.json"),
        json!({"composerDrafts":{"c":{"body":"draft","attachments":[{"id":drafted["id"]}]},"c#unsent:1":{"body":"a","unsentMessage":{"attachments":[{"id":unsent["id"]}]}}}}).to_string(),
    )
    .unwrap();
    let abandoned = upload(
        &ctx,
        temp.path(),
        "w",
        "batch",
        "a.txt",
        "text/plain",
        "YWJhbmRvbmVk",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let queue = temp.path().join(".creator/prompt-queues");
    std::fs::create_dir_all(&queue).unwrap();
    std::fs::write(
        queue.join("default.json"),
        serde_json::to_vec(&json!({"rows":[{"payload":{"attachments":[{"id":queued["id"]}]}}]}))
            .unwrap(),
    )
    .unwrap();
    ctx.now = "2026-01-03T00:00:00.000Z".into();
    upload(
        &ctx,
        temp.path(),
        "w",
        "new",
        "n.txt",
        "text/plain",
        "bmV3",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    assert!(read_asset(
        &ctx,
        temp.path(),
        "w",
        queued["id"].as_str().unwrap(),
        &NativeAttachmentIntegrity
    )
    .is_ok());
    assert!(read_asset(&ctx, temp.path(), "w", drafted["id"].as_str().unwrap(), &NativeAttachmentIntegrity).is_ok());
    assert!(read_asset(&ctx, temp.path(), "w", unsent["id"].as_str().unwrap(), &NativeAttachmentIntegrity).is_ok());
    assert!(read_asset(
        &ctx,
        temp.path(),
        "w",
        abandoned["id"].as_str().unwrap(),
        &NativeAttachmentIntegrity
    )
    .is_err());
}

#[test]
fn attachment_handler_rechecks_live_workspace_and_session_lease() {
    use codevalanche_agent_runtime::{
        http::{metadata::service::handle_attachment, AgentRequest, RequestLease},
        workspace::BodyState,
        AgentContext, AgentError, AgentResult,
    };
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    struct Lease(AtomicBool);
    struct Policy(AtomicBool);
    impl codevalanche_projects::WorkspaceAuthorization for Policy {
        fn authorize(
            &self,
            _: &codevalanche_projects::ProjectsContext,
            _: &serde_json::Value,
            _: &str,
        ) -> codevalanche_projects::ProjectsResult<()> {
            if self.0.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(codevalanche_projects::ProjectsError::new(
                    403,
                    "role_denied",
                    "role_denied",
                ))
            }
        }
    }
    impl RequestLease for Lease {
        fn assert_current(&self) -> AgentResult<()> {
            if self.0.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(AgentError::new(403, "revoked", "revoked"))
            }
        }
    }
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("attachment-handler-")
        .tempdir_in(base)
        .unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"fixture"}),
    )
    .unwrap();
    let workspace = &made["workspace"];
    let lease = Lease(AtomicBool::new(true));
    let mut ctx = AgentContext {
        projects,
        request_id: "fixture".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
    };
    let mut request = AgentRequest {
        method: "POST".into(),
        path: "/api/codevalanche-desktop/agent/chat-attachments".into(),
        query: Default::default(),
        query_pairs: Vec::new(),
        headers: Default::default(),
        body: BodyState::Json(
            json!({"workspaceRoot":workspace["rootDir"],"batchId":"batch","fileName":"x.txt","mimeType":"text/plain","contentBase64":"aGVsbG8="}),
        ),
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let accepted = handle_attachment(&ctx, &request, &lease);
    assert_eq!(
        accepted.status,
        201,
        "{}",
        String::from_utf8_lossy(&accepted.body)
    );
    let body: serde_json::Value = serde_json::from_slice(&accepted.body).unwrap();
    agent_route_shapes::check("POST", "chat-attachments", accepted.status, &body);
    request.method = "GET".into();
    request.query.insert(
        "workspaceId".into(),
        workspace["id"].as_str().unwrap().into(),
    );
    request.query.insert(
        "attachmentId".into(),
        body["attachment"]["id"].as_str().unwrap().into(),
    );
    let asset = handle_attachment(&ctx, &request, &lease);
    assert_eq!(asset.status, 200);
    assert_eq!(asset.body, b"hello");
    agent_message_wire::studio_peer("attachment", &json!({"input":{
        "workspaceId":workspace["id"], "path":request.path, "receipt":body, "uploadStatus":accepted.status,
        "headers":asset.headers, "bytes":asset.body, "status":asset.status
    }}));
    let policy = Arc::new(Policy(AtomicBool::new(false)));
    ctx.projects.authorization = Some(policy);
    let denied = handle_attachment(&ctx, &request, &lease);
    assert_ne!(denied.status, 200);
    assert_ne!(denied.body, b"hello");
    lease.0.store(false, Ordering::SeqCst);
    assert_eq!(handle_attachment(&ctx, &request, &lease).status, 403);
}

#[test]
fn companion_reads_versioned_facts_and_never_turns_failure_into_empty_history() {
    use codevalanche_agent_runtime::{
        http::{
            metadata::companion::{CompanionFacts, CompanionService},
            RequestLease,
        },
        AgentContext, AgentError, AgentResult,
    };
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    struct Lease;
    impl RequestLease for Lease {
        fn assert_current(&self) -> AgentResult<()> {
            Ok(())
        }
    }
    struct Facts {
        reads: AtomicUsize,
        broken: AtomicBool,
        browser: AtomicBool,
        allow_folder: AtomicBool,
    }
    impl CompanionFacts for Facts {
        fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
            Ok(true)
        }
        fn browser_enabled(&self, _: &AgentContext) -> bool {
            self.browser.load(Ordering::SeqCst)
        }
        fn browser_root(&self, _: &AgentContext, _: &str) -> bool {
            self.allow_folder.load(Ordering::SeqCst)
        }
        fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<serde_json::Value>> {
            Ok(vec![
                json!({"id":"c","title":"fixture","updatedAt":"2026-01-01T00:00:00Z"}),
            ])
        }
        fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
            if self.broken.load(Ordering::SeqCst) {
                Err(AgentError::new(500, "unavailable", "unavailable"))
            } else {
                Ok("v1".into())
            }
        }
        fn messages_versioned(
            &self,
            _: &AgentContext,
            _: &str,
        ) -> AgentResult<(String, Vec<serde_json::Value>)> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok((
                "v1".into(),
                vec![
                    json!({"id":"m","conversationId":"c","role":"user","body":"hello","createdAt":"2026-01-01T00:00:00Z","modelId":null}),
                ],
            ))
        }
    }
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("companion-")
        .tempdir_in(root)
        .unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"fixture"}),
    )
    .unwrap();
    let ctx = AgentContext {
        projects,
        request_id: "fixture".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
    };
    let facts = Arc::new(Facts {
        reads: AtomicUsize::new(0),
        broken: AtomicBool::new(false),
        browser: AtomicBool::new(false),
        allow_folder: AtomicBool::new(true),
    });
    let service = CompanionService::new(facts.clone());
    let first = service.handle(&ctx, &Lease);
    assert_eq!(first.status, 200);
    let body: serde_json::Value = serde_json::from_slice(&first.body).unwrap();
    assert_eq!(body["conversations"][0]["messages"][0]["body"], "hello");
    assert_eq!(service.handle(&ctx, &Lease).status, 200);
    assert_eq!(facts.reads.load(Ordering::SeqCst), 1);
    // The phone's populated cache is never a grant to a browser.
    assert_eq!(service.handle_browser(&ctx, &Lease).status, 403);
    facts.browser.store(true, Ordering::SeqCst);
    assert_eq!(service.handle_browser(&ctx, &Lease).status, 200);
    facts.allow_folder.store(false, Ordering::SeqCst);
    facts.broken.store(true, Ordering::SeqCst);
    // A blocked root must be excluded before even reading its version.
    let answer = service.handle_browser(&ctx, &Lease);
    assert_eq!(answer.status, 200);
    let hidden: serde_json::Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(hidden["workspaces"], json!([]));
    assert_eq!(hidden["conversations"], json!([]));
    assert_eq!(facts.reads.load(Ordering::SeqCst), 1);
    assert_eq!(service.handle(&ctx, &Lease).status, 500);
}

#[test]
fn permission_catalog_revalidates_native_binding_and_preserves_opaque_ids() {
    use codevalanche_agent_runtime::{
        http::metadata::permissions::{
            PermissionBinding, PermissionFacts, PermissionLease, PermissionProfile,
            PermissionService,
        },
        AgentContext, AgentError, AgentResult,
    };
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    struct RequestGuard;
    impl codevalanche_agent_runtime::http::RequestLease for RequestGuard {
        fn assert_current(&self) -> AgentResult<()> {
            Ok(())
        }
    }
    struct Lease {
        key: PermissionBinding,
        stale: Arc<AtomicBool>,
        calls: Arc<AtomicUsize>,
        expire_during_probe: bool,
    }
    impl PermissionLease for Lease {
        fn binding(&self) -> &PermissionBinding {
            &self.key
        }
        fn assert_current(&self) -> AgentResult<()> {
            if self.stale.load(Ordering::SeqCst) {
                Err(AgentError::new(503, "stale", "stale"))
            } else {
                Ok(())
            }
        }
        fn codex_profiles(
            &self,
            _: &AtomicBool,
            _: std::time::Instant,
        ) -> AgentResult<(Vec<PermissionProfile>, usize)> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.expire_during_probe {
                self.stale.store(true, Ordering::SeqCst);
            }
            Ok((
                vec![PermissionProfile {
                    id: ":opaque-custom".into(),
                    description: None,
                    allowed: false,
                }],
                0,
            ))
        }
        fn codex_start_mode(
            &self,
            _: &AtomicBool,
            _: std::time::Instant,
        ) -> AgentResult<Option<serde_json::Value>> {
            Ok(None)
        }
        fn claude_modes(&self, _: &AtomicBool, _: std::time::Instant) -> AgentResult<Vec<String>> {
            unreachable!()
        }
        fn gemini_modes(&self, _: &AtomicBool, _: std::time::Instant) -> AgentResult<Vec<String>> {
            unreachable!()
        }
    }
    struct Facts {
        stale: Arc<AtomicBool>,
        calls: Arc<AtomicUsize>,
        expire_during_probe: bool,
    }
    impl PermissionFacts for Facts {
        fn catalog_harness(
            &self,
            _: &AgentContext,
            _: &str,
            h: &str,
        ) -> AgentResult<
            Option<codevalanche_agent_runtime::http::metadata::permissions::PermissionSelection>,
        > {
            Ok(Some(
                codevalanche_agent_runtime::http::metadata::permissions::PermissionSelection {
                    harness_id: h.into(),
                    driver_id: "codex".into(),
                },
            ))
        }
        fn lease(
            &self,
            _: &AgentContext,
            h: &str,
            _: &str,
            _: &str,
            w: &str,
            _: &AtomicBool,
            _: std::time::Instant,
        ) -> AgentResult<Arc<dyn PermissionLease>> {
            Ok(Arc::new(Lease {
                key: PermissionBinding {
                    harness: h.into(),
                    binary_identity: "binary".into(),
                    credential_generation: "home".into(),
                    workspace_scope: Some(w.into()),
                    policy_revision: Some("revision".into()),
                },
                stale: self.stale.clone(),
                calls: self.calls.clone(),
                expire_during_probe: self.expire_during_probe,
            }))
        }
        fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
            unreachable!()
        }
        fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
            unreachable!()
        }
        fn harness_mode(
            &self,
            _: &AgentContext,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &AtomicBool,
            _: std::time::Instant,
        ) -> AgentResult<Option<serde_json::Value>> {
            Ok(None)
        }
    }
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let p = std::path::PathBuf::from(root);
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: p.clone(),
            profile_dir: p.clone(),
            home_dir: p,
            tenant_id: "t".into(),
            owner_id: "u".into(),
            now: "2026-01-01T00:00:00Z".into(),
            authorization: None,
        },
        request_id: "r".into(),
        now: "2026-01-01T00:00:00Z".into(),
    };
    let stale = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(AtomicUsize::new(0));
    let service = PermissionService::new(Arc::new(Facts {
        stale: stale.clone(),
        calls: calls.clone(),
        expire_during_probe: false,
    }));
    let value = service
        .catalog(
            &ctx,
            &RequestGuard,
            "codex:model",
            "codex",
            "connection",
            "workspace",
            &AtomicBool::new(false),
            std::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .unwrap();
    assert_eq!(value["profiles"][0]["id"], ":opaque-custom");
    assert_eq!(value["profiles"][0]["allowed"], false);
    service
        .catalog(
            &ctx,
            &RequestGuard,
            "codex:model",
            "codex",
            "connection",
            "workspace",
            &AtomicBool::new(false),
            std::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    stale.store(true, Ordering::SeqCst);
    assert!(service
        .catalog(
            &ctx,
            &RequestGuard,
            "codex:model",
            "codex",
            "connection",
            "workspace",
            &AtomicBool::new(false),
            std::time::Instant::now() + std::time::Duration::from_secs(1)
        )
        .is_err());
    let changed = Arc::new(AtomicBool::new(false));
    let during = PermissionService::new(Arc::new(Facts {
        stale: changed,
        calls: Arc::new(AtomicUsize::new(0)),
        expire_during_probe: true,
    }));
    assert!(during
        .catalog(
            &ctx,
            &RequestGuard,
            "codex:model",
            "codex",
            "connection",
            "workspace",
            &AtomicBool::new(false),
            std::time::Instant::now() + std::time::Duration::from_secs(1)
        )
        .is_err());
}

#[test]
fn accepted_material_hold_binds_exact_bytes_and_survives_expiry() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        capture_snapshot, resolve_material, upload, NativeAttachmentIntegrity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("attachment-hold-")
        .tempdir_in(root)
        .unwrap();
    let mut ctx = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().into(),
        profile_dir: temp.path().into(),
        home_dir: temp.path().into(),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00.000Z".into(),
        authorization: None,
    };
    let row = upload(
        &ctx,
        temp.path(),
        "w",
        "b",
        "x.txt",
        "text/plain",
        "aGVsbG8=",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let ids = vec![row["id"].as_str().unwrap().to_string()];
    let files = resolve_material(
        &ctx,
        temp.path(),
        "w",
        "b",
        "r",
        &ids,
        None,
        None,
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let scope = json!({"tenantId":"t","userId":"u","workspaceId":"w","conversationId":"c","runId":"r","messageId":"m","batchId":"b","driverId":"d","modelId":"opaque","connectionId":"k","harnessId":"codex","harnessConnectionId":null});
    let snapshot = capture_snapshot(&scope, &files, &NativeAttachmentIntegrity).unwrap();
    let refs = snapshot["attachments"].as_array().unwrap();
    resolve_material(
        &ctx,
        temp.path(),
        "w",
        "b",
        "r",
        &ids,
        Some(refs),
        snapshot["digest"].as_str(),
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let index = temp.path().join(".creator/chat-attachments/index.json");
    let before = std::fs::read(&index).unwrap();
    let mut forged = refs.clone();
    forged[0]["sha256"] = json!("0".repeat(64));
    assert!(resolve_material(
        &ctx,
        temp.path(),
        "w",
        "b",
        "r",
        &ids,
        Some(&forged),
        snapshot["digest"].as_str(),
        &NativeAttachmentIntegrity
    )
    .is_err());
    assert_eq!(std::fs::read(&index).unwrap(), before);
    ctx.now = "2026-01-03T00:00:00.000Z".into();
    upload(
        &ctx,
        temp.path(),
        "w",
        "n",
        "n.txt",
        "text/plain",
        "bmV3",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    assert!(resolve_material(
        &ctx,
        temp.path(),
        "w",
        "b",
        "r",
        &ids,
        Some(refs),
        None,
        &NativeAttachmentIntegrity
    )
    .is_ok());
}

#[test]
fn custom_prompt_listing_and_expansion_bind_the_source() {
    use codevalanche_agent_runtime::http::metadata::prompts::{
        expand_custom_prompt, list_custom_prompts, PromptIdentity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("prompt-source-")
        .tempdir_in(root)
        .unwrap();
    let directory = temp.path().join("prompts");
    std::fs::create_dir(&directory).unwrap();
    let file = directory.join("triage.md");
    std::fs::write(&file,"---\ndescription: Controlled template\n---\n$1 / $TOPIC / $$ / $ARGUMENTS / $(never-run)\n").unwrap();
    let identity = PromptIdentity {
        workspace_root: "workspace",
        driver_id: "codex",
        harness_id: "codex",
        connection_id: "account",
        model_connection_id: None,
        native_account_ref: None,
        harness_version: None,
    };
    let (rows, limits) = list_custom_prompts(&identity, temp.path(), "scope").unwrap();
    assert!(limits.is_empty());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["description"], "Controlled template");
    let id = rows[0]["delivery"]["sourceId"].as_str().unwrap();
    assert_eq!(
        expand_custom_prompt(
            &identity,
            temp.path(),
            "scope",
            "prompts:triage",
            id,
            "one TOPIC=\"two words\""
        )
        .unwrap(),
        "one / two words / $ / one TOPIC=\"two words\" / $(never-run)\n"
    );
    std::fs::write(&file, "changed source").unwrap();
    assert_eq!(
        expand_custom_prompt(&identity, temp.path(), "scope", "prompts:triage", id, "one")
            .unwrap_err(),
        "prompt-source-changed"
    );
}

#[test]
fn material_summary_does_not_read_asset_bytes() {
    use codevalanche_agent_runtime::http::metadata::attachments::{
        read_material_summaries, resolve_material, upload, NativeAttachmentIntegrity,
    };
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("material-summary-")
        .tempdir_in(root)
        .unwrap();
    let ctx = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().into(),
        profile_dir: temp.path().into(),
        home_dir: temp.path().into(),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00Z".into(),
        authorization: None,
    };
    let row = upload(
        &ctx,
        temp.path(),
        "w",
        "b",
        "x.png",
        "image/png",
        "iVBORw0KGgo=",
        &NativeAttachmentIntegrity,
    )
    .unwrap();
    let ids = vec![row["id"].as_str().unwrap().to_owned()];
    let index: serde_json::Value = serde_json::from_slice(
        &std::fs::read(temp.path().join(".creator/chat-attachments/index.json")).unwrap(),
    )
    .unwrap();
    std::fs::remove_file(
        temp.path().join(
            index["attachments"][0]["assetRelativePath"]
                .as_str()
                .unwrap(),
        ),
    )
    .unwrap();
    let summary = read_material_summaries(&ctx, temp.path(), "w", "b", "r", &ids).unwrap();
    assert_eq!(summary[0]["kind"], "image");
    assert!(resolve_material(
        &ctx,
        temp.path(),
        "w",
        "b",
        "r",
        &ids,
        None,
        None,
        &NativeAttachmentIntegrity
    )
    .is_err());
}

#[test]
fn command_post_parser_is_strict_and_bounded() {
    use codevalanche_agent_runtime::http::metadata::commands::parse_expansion_body;
    let valid=br#"{"workspaceRoot":"w","driverId":"d","harnessId":"h","connectionId":"c","command":"prompts:x","sourceId":"s","arguments":""}"#;
    assert!(parse_expansion_body(valid, None).is_ok());
    assert_eq!(
        parse_expansion_body(valid, Some(65_537)).unwrap_err(),
        "prompt-input-too-large"
    );
    let unknown=br#"{"workspaceRoot":"w","driverId":"d","harnessId":"h","connectionId":"c","command":"x","sourceId":"s","arguments":"","extra":true}"#;
    assert_eq!(
        parse_expansion_body(unknown, None).unwrap_err(),
        "prompt-input-invalid"
    );
    assert_eq!(
        parse_expansion_body(&vec![b' '; 65_537], None).unwrap_err(),
        "prompt-input-invalid"
    );
}

#[test]
fn metadata_dispatch_checks_session_before_conditional_and_limits() {
    use codevalanche_agent_runtime::{
        http::{
            metadata::{
                commands::{
                    CommandAdapter, CommandFacts, CommandLease, CommandRequest, CommandService,
                },
                companion::{CompanionFacts, CompanionService},
                dispatcher::MetadataService,
                permissions::{PermissionFacts, PermissionLease, PermissionService},
            },
            AgentRequest, RequestLease,
        },
        workspace::BodyState,
        AgentContext, AgentError, AgentResult,
    };
    use std::sync::{atomic::AtomicBool, Arc};
    use std::time::Instant;
    struct Lease(bool);
    impl RequestLease for Lease {
        fn assert_current(&self) -> AgentResult<()> {
            if self.0 {
                Ok(())
            } else {
                Err(AgentError::new(403, "revoked", "revoked"))
            }
        }
    }
    struct Facts;
    impl PermissionFacts for Facts {
        fn catalog_harness(
            &self,
            _: &AgentContext,
            _: &str,
            _: &str,
        ) -> AgentResult<
            Option<codevalanche_agent_runtime::http::metadata::permissions::PermissionSelection>,
        > {
            Ok(None)
        }
        fn lease(
            &self,
            _: &AgentContext,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &AtomicBool,
            _: Instant,
        ) -> AgentResult<Arc<dyn PermissionLease>> {
            unreachable!()
        }
        fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
            unreachable!()
        }
        fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
            unreachable!()
        }
        fn harness_mode(
            &self,
            _: &AgentContext,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &AtomicBool,
            _: Instant,
        ) -> AgentResult<Option<serde_json::Value>> {
            unreachable!()
        }
    }
    impl CommandFacts for Facts {
        fn bind(
            &self,
            _: &AgentContext,
            _: &CommandRequest,
            _: &AtomicBool,
            _: Instant,
        ) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
            unreachable!()
        }
    }
    impl CompanionFacts for Facts {
        fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
            Ok(false)
        }
        fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<serde_json::Value>> {
            unreachable!()
        }
        fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
            unreachable!()
        }
        fn messages_versioned(
            &self,
            _: &AgentContext,
            _: &str,
        ) -> AgentResult<(String, Vec<serde_json::Value>)> {
            unreachable!()
        }
    }
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("metadata-dispatch-")
        .tempdir_in(root)
        .unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-01-01T00:00:00Z".into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"fixture"}),
    )
    .unwrap();
    let workspace = &made["workspace"];
    let ctx = AgentContext {
        projects,
        request_id: "r".into(),
        now: "2026-01-01T00:00:00Z".into(),
    };
    let service = MetadataService {
        permissions: Arc::new(PermissionService::new(Arc::new(Facts))),
        commands: CommandService::new(Arc::new(Facts)),
        companion: CompanionService::new(Arc::new(Facts)),
    };
    let mut request = AgentRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/permissions".into(),
        query: std::collections::BTreeMap::from([
            (
                "workspaceRoot".into(),
                workspace["rootDir"].as_str().unwrap().into(),
            ),
            ("modelId".into(), "unknown".into()),
            ("harnessId".into(), "unknown".into()),
        ]),
        query_pairs: Vec::new(),
        headers: std::collections::BTreeMap::from([(
            "if-none-match".into(),
            "\"arbitrary\"".into(),
        )]),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let denied = service
        .dispatch(&ctx, &request, Arc::new(Lease(false)), None)
        .unwrap();
    assert_eq!(denied.status, 403);
    assert!(!denied.headers.contains_key("etag"));
    let allowed = service
        .dispatch(&ctx, &request, Arc::new(Lease(true)), None)
        .unwrap();
    assert_eq!(allowed.status, 200);
    assert!(!allowed.headers.contains_key("etag"));
    assert!(!allowed.headers.contains_key("cache-control"));
    request.path = "/api/codevalanche-desktop/harness-commands".into();
    request.method = "POST".into();
    request
        .headers
        .insert("content-length".into(), "65537".into());
    let oversized = service
        .dispatch(&ctx, &request, Arc::new(Lease(true)), Some(b"{}"))
        .unwrap();
    assert_eq!(oversized.status, 400);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&oversized.body).unwrap()["error"],
        "prompt-input-too-large"
    );
}

#[test]
fn codex_mode_projection_matches_native_config_semantics() {
    use codevalanche_agent_runtime::http::metadata::permissions::{
        mode_profile_id, read_codex_configured_mode,
    };
    let report=read_codex_configured_mode(&json!({"default_permissions":":workspace","approval_policy":"on-request","approvals_reviewer":"auto_review"})).unwrap();
    assert_eq!(
        mode_profile_id("codex", &report, &[":workspace".into()]),
        Some(":workspace".into())
    );
    let wrong = read_codex_configured_mode(&json!({"default_permissions":":workspace"})).unwrap();
    assert_eq!(
        mode_profile_id("codex", &wrong, &[":workspace".into()]),
        None
    );
    let legacy = read_codex_configured_mode(
        &json!({"sandbox_mode":"workspace-write","approval_policy":{"granular":{}}}),
    )
    .unwrap();
    assert_eq!(legacy["legacySandbox"], true);
    assert_eq!(legacy["approvalPolicy"], "granular");
}

#[test]
fn synthetic_codex_metadata_session_refuses_productive_methods() {
    use codevalanche_agent_process::Launch;
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new()
        .prefix("codex-meta-probe-")
        .tempdir_in(root)
        .unwrap();
    let helper = std::path::PathBuf::from(
        std::env::var_os("FN3_AGENT_HELPER").expect("FN3_AGENT_HELPER is required"),
    );
    let executable = std::path::PathBuf::from(
        std::env::var_os("FN3_METADATA_FAKE_CLI").expect("FN3_METADATA_FAKE_CLI is required"),
    );
    let mut env = std::collections::BTreeMap::new();
    #[cfg(windows)]
    env.insert(
        "SystemRoot".into(),
        std::env::var("FN3_SYSTEM_ROOT").expect("FN3_SYSTEM_ROOT is required"),
    );
    let mut session = codevalanche_codex_adapter::Session::spawn_metadata(Launch {
        helper,
        executable,
        args: vec!["app-server".into(), "--stdio".into()],
        cwd: temp.path().into(),
        env,
    })
    .unwrap();
    let timeout = Some(std::time::Duration::from_secs(5));
    session.request("initialize",json!({"clientInfo":{"name":"fixture","version":"1"},"capabilities":{"experimentalApi":true}}),timeout).unwrap();
    session.notify("initialized").unwrap();
    let result = session
        .request(
            "permissionProfile/list",
            json!({"cwd":temp.path().to_string_lossy(),"limit":100}),
            timeout,
        )
        .unwrap();
    assert_eq!(result["data"][0]["id"], ":opaque");
    assert_eq!(result["data"][0]["allowed"], false);
    assert!(session.request("turn/start", json!({}), timeout).is_err());
    session.dispose().unwrap();
}

/// Owner, 9 Nov 2026 (1.1.41 boot: a permissions read took 14.8 s): Claude's
/// start mode is read by starting the Claude CLI. Callers asking together
/// share one read, a fresh answer is reused, the next app run answers at once
/// from the kept answer and asks again behind it, and a failed read keeps
/// nothing.
#[test]
fn claude_start_mode_is_read_once_kept_across_runs_and_refreshed_behind_the_answer() {
    use codevalanche_agent_runtime::{
        http::metadata::permissions::{
            PermissionFacts, PermissionLease, PermissionSelection, PermissionService,
        },
        AgentContext, AgentError, AgentResult,
    };
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    use std::time::{Duration, Instant};
    struct RequestGuard;
    impl codevalanche_agent_runtime::http::RequestLease for RequestGuard {
        fn assert_current(&self) -> AgentResult<()> {
            Ok(())
        }
    }
    struct Facts {
        reads: Arc<AtomicUsize>,
    }
    impl PermissionFacts for Facts {
        fn catalog_harness(&self, _: &AgentContext, _: &str, h: &str) -> AgentResult<Option<PermissionSelection>> {
            Ok(Some(PermissionSelection { harness_id: h.into(), driver_id: "anthropic-cli".into() }))
        }
        fn lease(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Arc<dyn PermissionLease>> {
            unreachable!()
        }
        fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
            unreachable!()
        }
        fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
            unreachable!()
        }
        fn harness_mode(&self, _: &AgentContext, _: &str, _: &str, connection: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Option<serde_json::Value>> {
            let read = self.reads.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(300));
            if connection == "broken" {
                return Err(AgentError::new(503, "claude_unavailable", "claude_unavailable"));
            }
            let mode = if read == 0 { "default" } else { "plan" };
            Ok(Some(json!({"harnessId":"claude-code","modeId":mode})))
        }
    }
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let p = temp.path().to_path_buf();
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: p.clone(),
            profile_dir: p.clone(),
            home_dir: p,
            tenant_id: "t".into(),
            owner_id: "u".into(),
            now: "2026-01-01T00:00:00Z".into(),
            authorization: None,
        },
        request_id: "r".into(),
        now: "2026-01-01T00:00:00Z".into(),
    };
    let reads = Arc::new(AtomicUsize::new(0));
    let ask = |service: &Arc<PermissionService>, connection: &str| {
        let lease: Arc<dyn codevalanche_agent_runtime::http::RequestLease> = Arc::new(RequestGuard);
        let begun = Instant::now();
        let value = service
            .mode(&ctx, lease, "claude:sonnet", "claude-code", connection, "workspace", &AtomicBool::new(false), Instant::now() + Duration::from_secs(5))
            .unwrap();
        (value["mode"]["modeId"].clone(), begun.elapsed())
    };
    let service = Arc::new(PermissionService::new(Arc::new(Facts { reads: reads.clone() })));
    std::thread::scope(|scope| {
        let first = scope.spawn(|| ask(&service, "connection"));
        let second = scope.spawn(|| ask(&service, "connection"));
        assert_eq!(first.join().unwrap().0, "default");
        assert_eq!(second.join().unwrap().0, "default");
    });
    assert_eq!(reads.load(Ordering::SeqCst), 1, "callers asking together share one read");
    assert_eq!(ask(&service, "connection").0, "default");
    assert_eq!(reads.load(Ordering::SeqCst), 1, "a fresh answer is reused");

    // The next app run.
    let service = Arc::new(PermissionService::new(Arc::new(Facts { reads: reads.clone() })));
    let (mode, took) = ask(&service, "connection");
    assert_eq!(mode, "default");
    assert!(took < Duration::from_millis(250), "the kept answer is given at once, took {took:?}");
    let until = Instant::now() + Duration::from_secs(5);
    while reads.load(Ordering::SeqCst) < 2 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(10));
    }
    let until = Instant::now() + Duration::from_secs(5);
    let mut mode = ask(&service, "connection").0;
    while mode != "plan" && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
        mode = ask(&service, "connection").0;
    }
    assert_eq!(mode, "plan", "the read behind the answer replaces it");
    assert_eq!(reads.load(Ordering::SeqCst), 2);

    // A failed read keeps nothing: the next ask reads again.
    assert_eq!(ask(&service, "broken").0, serde_json::Value::Null);
    assert_eq!(ask(&service, "broken").0, serde_json::Value::Null);
    assert_eq!(reads.load(Ordering::SeqCst), 4);
}
