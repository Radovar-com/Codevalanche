//! Route-level parity of the unmounted desktop metadata service against the
//! incumbent Node routes (`app/api/codevalanche-desktop/**`).
use codevalanche_agent_runtime::{
    http::{
        metadata::companion::{bound_history, CatalogView, CompanionFacts, CompanionService},
        RequestLease,
    },
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

struct Lease(AtomicBool);
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        if self.0.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(AgentError::new(403, "stale", "stale"))
        }
    }
}
fn live() -> Lease {
    Lease(AtomicBool::new(true))
}
fn body(response: &codevalanche_agent_runtime::http::metadata::service::MetadataResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}
struct Fixture {
    _temp: tempfile::TempDir,
    ctx: AgentContext,
}
fn fixture() -> Fixture {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    std::fs::create_dir_all(&root).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("metadata-parity-")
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
    Fixture {
        _temp: temp,
        ctx: AgentContext {
            projects,
            request_id: "fixture".into(),
            now: "2026-01-01T00:00:00.000Z".into(),
        },
    }
}

/// `enabled` answers the flag; `None` models a flag store that throws.
struct Companion {
    enabled: Mutex<Option<bool>>,
    messages: Vec<Value>,
}
impl CompanionFacts for Companion {
    fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
        self.enabled
            .lock()
            .unwrap()
            .ok_or_else(|| AgentError::new(500, "feature_flags_unavailable", "unreadable"))
    }
    fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
        Ok(vec![json!({"id":"c","title":"fixture"})])
    }
    fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
        Ok("v1".into())
    }
    fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
        Ok(("v1".into(), self.messages.clone()))
    }
}

#[test]
fn companion_feature_gate_answers_before_the_caller_check_and_a_broken_flag_is_off() {
    let fx = fixture();
    let facts = Arc::new(Companion {
        enabled: Mutex::new(Some(false)),
        messages: vec![],
    });
    let service = CompanionService::new(facts.clone());
    let disabled = json!({"ok":false,"error":"feature_disabled","feature":"phoneCompanion"});
    // The route reads the flag before the session wrapper runs.
    let stale = Lease(AtomicBool::new(false));
    let response = service.handle(&fx.ctx, &stale);
    assert_eq!((response.status, body(&response)), (403, disabled.clone()));
    assert_eq!(response.headers["cache-control"], "no-store, max-age=0");
    // `isCodevalanchePhoneCompanionEnabled` turns an unreadable flag into off.
    *facts.enabled.lock().unwrap() = None;
    let response = service.handle(&fx.ctx, &live());
    assert_eq!((response.status, body(&response)), (403, disabled));
    // Enabled with a stale caller is the caller refusal.
    *facts.enabled.lock().unwrap() = Some(true);
    assert_eq!(service.handle(&fx.ctx, &stale).status, 403);
    assert_eq!(
        body(&service.handle(&fx.ctx, &stale))["error"],
        "codevalanche_agent_run_caller_required"
    );
}

fn header<'a>(
    response: &'a codevalanche_agent_runtime::http::metadata::service::MetadataResponse,
    name: &str,
) -> Option<&'a str> {
    response
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

mod unreachable_facts {
    use codevalanche_agent_runtime::{
        http::metadata::{
            commands::{CommandAdapter, CommandFacts, CommandLease, CommandRequest},
            companion::CompanionFacts,
            permissions::{PermissionFacts, PermissionLease, PermissionSelection},
        },
        AgentContext, AgentResult,
    };
    use serde_json::Value;
    use std::{
        sync::{atomic::AtomicBool, Arc},
        time::Instant,
    };
    /// Input refusals and root authorization never reach a fact.
    pub struct Facts;
    impl PermissionFacts for Facts {
        /// No qualified native selection (`resolveCodevalancheNativePermissionCatalogHarness` null).
        fn catalog_harness(&self, _: &AgentContext, _: &str, _: &str) -> AgentResult<Option<PermissionSelection>> {
            Ok(None)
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
        fn harness_mode(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Option<Value>> {
            unreachable!()
        }
    }
    impl CommandFacts for Facts {
        fn bind(&self, _: &AgentContext, _: &CommandRequest, _: &AtomicBool, _: Instant) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
            unreachable!()
        }
    }
    impl CompanionFacts for Facts {
        fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
            unreachable!()
        }
        fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
            unreachable!()
        }
        fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
            unreachable!()
        }
        fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
            unreachable!()
        }
    }
}
fn metadata_service() -> codevalanche_agent_runtime::http::metadata::dispatcher::MetadataService {
    use codevalanche_agent_runtime::http::metadata::{
        commands::CommandService, dispatcher::MetadataService, permissions::PermissionService,
    };
    MetadataService {
        permissions: Arc::new(PermissionService::new(Arc::new(unreachable_facts::Facts))),
        commands: CommandService::new(Arc::new(unreachable_facts::Facts)),
        companion: CompanionService::new(Arc::new(unreachable_facts::Facts)),
    }
}

#[test]
fn a_workspace_with_a_git_origin_carries_its_private_repo_key_and_one_without_has_none() {
    let fx = fixture();
    let facts = Arc::new(Companion {
        enabled: Mutex::new(Some(true)),
        messages: vec![],
    });
    let service = CompanionService::new(facts);
    let workspaces = codevalanche_projects::registry::list(&fx.ctx.projects).unwrap();
    let root = std::path::PathBuf::from(workspaces[0]["rootDir"].as_str().unwrap());
    let catalog = body(&service.handle(&fx.ctx, &live()));
    assert!(catalog["workspaces"][0].get("repoKey").is_none(), "{catalog}");

    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(
        root.join(".git").join("config"),
        "[remote \"origin\"]\n\turl = https://user:secret@example.com/team/project.git\n",
    )
    .unwrap();
    let catalog = body(&service.handle(&fx.ctx, &live()));
    let key = catalog["workspaces"][0]["repoKey"].as_str().unwrap().to_owned();
    assert_eq!(Some(key.clone()), codevalanche_repo_key::repo_key_for_remote("git@example.com:team/project"));
    let text = catalog.to_string();
    assert!(!text.contains("secret") && !text.contains("example.com"), "{text}");
}

/// The newest 1000 messages of a project travel; the rest are counted, so the
/// phone never takes a cut history for the whole one.
#[test]
fn messages_past_the_project_cap_are_told_as_omitted() {
    let fx = fixture();
    let message = |i: usize, conversation: &str| {
        json!({"id":format!("m{i}"),"conversationId":conversation,"role":"user","body":"x","modelId":"m",
            "createdAt":format!("2026-01-01T{:02}:{:02}:{:02}.000Z", i / 3600, i / 60 % 60, i % 60)})
    };
    // The oldest belong to an archived conversation the catalog does not list.
    let messages: Vec<Value> = (0..1205).map(|i| message(i, if i < 5 { "archived" } else { "c" })).collect();
    let facts = Arc::new(Companion { enabled: Mutex::new(Some(true)), messages });
    let service = CompanionService::new(facts);
    for read in ["fresh", "cached"] {
        let catalog = body(&service.handle(&fx.ctx, &live()));
        assert_eq!(catalog["conversations"][0]["messages"].as_array().unwrap().len(), 1000);
        assert_eq!(catalog["messageHistory"]["truncated"], true, "{read}: {}", catalog["messageHistory"]);
        assert_eq!(catalog["messageHistory"]["omittedMessageCount"], 200, "{read}");
    }
}

/// Counts message reads; a placement read must make none.
struct CountingFacts {
    reads: std::sync::atomic::AtomicUsize,
}
impl CompanionFacts for CountingFacts {
    fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
        Ok(true)
    }
    fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Ok(vec![json!({"id":"c","title":"fixture"})])
    }
    fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Ok("v1".into())
    }
    fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Ok(("v1".into(), vec![]))
    }
}

#[test]
fn the_placement_view_lists_workspaces_with_their_repo_key_and_reads_no_conversation() {
    let fx = fixture();
    let facts = Arc::new(CountingFacts { reads: Default::default() });
    let service = CompanionService::new(facts.clone());
    let workspaces = codevalanche_projects::registry::list(&fx.ctx.projects).unwrap();
    let root = std::path::PathBuf::from(workspaces[0]["rootDir"].as_str().unwrap());
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git").join("config"), "[remote \"origin\"]\n\turl = git@example.com:team/project\n").unwrap();

    let response = service.handle_view(&fx.ctx, &live(), CatalogView::Placement);
    let catalog = body(&response);
    assert_eq!(response.status, 200, "{catalog}");
    assert_eq!(facts.reads.load(Ordering::SeqCst), 0, "no conversation or message was read");
    let keys: Vec<&String> = catalog.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["ok", "view", "workspaces"]);
    assert_eq!(catalog["workspaces"][0]["repoKey"].as_str(), codevalanche_repo_key::repo_key_for_remote("https://example.com/team/project").as_deref());

    let full = body(&service.handle(&fx.ctx, &live()));
    assert!(full["conversations"].is_array() && facts.reads.load(Ordering::SeqCst) > 0, "{full}");
}

#[path = "desktop_metadata_parity/frozen.rs"]
mod frozen_answers;
