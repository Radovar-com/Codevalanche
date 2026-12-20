//! The native permission facts (`NativeOtherPermissionFacts`) against Node's
//! real code:
//! - `gemini-approval-settings-node.json` (scripts/fn3/gemini-approval-settings-oracle.mts):
//!   `readCodevalancheDesktopGeminiCliApprovalSettings` over 49 synthetic
//!   homes/workspaces, rebuilt here and replayed through `gemini_settings::read`;
//! - `permissions-facts-route-node.json` (scripts/fn3/permissions-facts-route-oracle.mts):
//!   the incumbent `GET permissions` route answering from its facts (ZCode
//!   readiness, the catalogue harness door, Gemini with no CLI and with a
//!   synthetic CLI, `part=harness-mode`), replayed through the native
//!   dispatcher, `PermissionService` and the facts over a real FN-2 context
//!   (FN-2's qualification runs the same synthetic CLI).
use codevalanche_agent_runtime::{
    http::{
        metadata::{
            commands::{CommandAdapter, CommandFacts, CommandLease, CommandRequest, CommandService},
            companion::{CompanionFacts, CompanionService},
            dispatcher::MetadataService,
            gemini_settings,
            permission_facts::{self, Fn2PermissionFacts, NativeOtherPermissionFacts},
            permissions::{OtherPermissionFacts, PermissionFacts, PermissionLease, PermissionSelection, PermissionService},
        },
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    AgentContext, AgentError, AgentResult,
};
use codevalanche_ai_connections as fn2;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc, Mutex},
    time::Instant,
};

fn oracle(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime").join(name);
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}
fn test_root(prefix: &str) -> tempfile::TempDir {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    std::fs::create_dir_all(&root).unwrap();
    tempfile::Builder::new().prefix(prefix).tempdir_in(root).unwrap()
}
fn write(path: &Path, content: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
}

#[test]
fn json_comments_are_stripped_like_the_cli() {
    assert_eq!(gemini_settings::strip_json_comments("{\"a\":\"//x\"}// c\n"), "{\"a\":\"//x\"}\n");
    assert_eq!(gemini_settings::strip_json_comments("1/* x */2/* open"), "1 2 ");
    assert_eq!(gemini_settings::strip_json_comments("\"\\\"/*\" /**/"), "\"\\\"/*\"  ");
}

#[test]
fn claude_initialize_mode_reads_only_a_reported_mode_id() {
    assert_eq!(permission_facts::claude_initialize_mode(&json!({"current_permission_mode":"acceptEdits"})), Some(json!({"harnessId":"claude-code","modeId":"acceptEdits"})));
    assert_eq!(permission_facts::claude_initialize_mode(&json!({"current_permission_mode":":workspace"})), Some(json!({"harnessId":"claude-code","modeId":":workspace"})));
    for bad in [json!({"current_permission_mode":"-x"}), json!({"current_permission_mode":"a b"}), json!({"current_permission_mode":"x".repeat(65)}), json!({}), json!([1]), json!("default")] {
        assert_eq!(permission_facts::claude_initialize_mode(&bad), None, "{bad}");
    }
}

/// `NativePermissionFacts` delegates every non-Codex/Claude fact to the
/// other facts unchanged; this replay composes the same delegation.
struct Facts(NativeOtherPermissionFacts);
impl PermissionFacts for Facts {
    fn catalog_harness(&self, ctx: &AgentContext, model: &str, harness: &str) -> AgentResult<Option<PermissionSelection>> {
        self.0.select(ctx, model, harness)
    }
    fn lease(&self, ctx: &AgentContext, harness: &str, driver: &str, connection: &str, workspace: &str, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Arc<dyn PermissionLease>> {
        assert!(!matches!(harness, "codex" | "claude-code"), "a Codex/Claude lease is NativePermissionFacts' own");
        self.0.lease(ctx, harness, driver, connection, workspace, cancelled, deadline)
    }
    fn gemini_plan_enabled(&self, ctx: &AgentContext, workspace: &str) -> AgentResult<bool> {
        self.0.gemini_plan_enabled(ctx, workspace)
    }
    fn zcode_installation(&self, ctx: &AgentContext) -> AgentResult<Option<String>> {
        self.0.zcode_installation(ctx)
    }
    fn harness_mode(&self, ctx: &AgentContext, model: &str, harness: &str, connection: &str, workspace: &str, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Option<Value>> {
        self.0.mode(ctx, model, harness, connection, workspace, cancelled, deadline)
    }
}
struct Unreachable;
impl CommandFacts for Unreachable {
    fn bind(&self, _: &AgentContext, _: &CommandRequest, _: &AtomicBool, _: Instant) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
        unreachable!()
    }
}
impl CompanionFacts for Unreachable {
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
struct Live;
impl RequestLease for Live {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct NoTransport;
impl fn2::HttpTransport for NoTransport {
    fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        Err(fn2::TransportError::Upstream)
    }
}
struct NoCustody;
impl fn2::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}
