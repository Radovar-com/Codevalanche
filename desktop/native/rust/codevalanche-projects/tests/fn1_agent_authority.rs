use codevalanche_projects::{files::*, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, MutexGuard,
    },
};
fn setup() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent =
        PathBuf::from(std::env::var_os("FN1_TEST_ROOT").expect("worktree-local FN1_TEST_ROOT"));
    std::fs::create_dir_all(&parent).unwrap();
    let tmp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: tmp.path().join("Projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:02.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("cws_agent_fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let m = json!({"id":"cws_agent_fixture","tenantId":ctx.tenant_id,"ownerId":ctx.owner_id,"name":"Agent fixture","slug":"agent-fixture","templateId":"general_code_project","fidelityMode":"exact","rootDir":root,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &m).unwrap();
    (tmp, ctx, m)
}
fn request() -> AgentMutation {
    AgentMutation {
        files: vec![AgentMutationEdit {
            relative_path: "src/agent.txt".into(),
            content: Some("approved bytes\n".into()),
            expected_previous_content_sha256: Some("absent".into()),
        }],
        source: "agent_tool".into(),
        actor: "assistant".into(),
        summary: "Native Agent wrote src/agent.txt.".into(),
        turn_id: Some("run_native_fixture".into()),
        source_label: "native agent fixture".into(),
    }
}
struct Authority {
    active: AtomicBool,
    revoke_after_prepare: bool,
    mismatch: bool,
    fail_transition: bool,
    events: Mutex<Vec<&'static str>>,
    reservation: Mutex<()>,
}
impl Authority {
    fn valid() -> Self {
        Self {
            active: AtomicBool::new(true),
            revoke_after_prepare: false,
            mismatch: false,
            fail_transition: false,
            events: Mutex::new(vec![]),
            reservation: Mutex::new(()),
        }
    }
    fn event(&self, v: &'static str) {
        self.events.lock().unwrap().push(v);
    }
}
struct Guard<'a> {
    owner: &'a Authority,
    scope: AgentMutationScope,
    held: Option<MutexGuard<'a, ()>>,
}
impl NativeAgentMutationAuthority for Authority {
    fn admit<'a>(
        &'a self,
        _: &ProjectsContext,
        scope: &AgentMutationScope,
    ) -> ProjectsResult<Box<dyn NativeAgentMutationReservation + 'a>> {
        self.event("admit");
        if !self.active.load(Ordering::SeqCst) {
            return Err(ProjectsError::new(
                403,
                "native_authority_revoked",
                "Native authority was revoked.",
            ));
        }
        let mut scope = scope.clone();
        if self.mismatch {
            scope.mutation.turn_id = Some("a-different-run".into());
        }
        Ok(Box::new(Guard {
            owner: self,
            scope,
            held: None,
        }))
    }
}
impl NativeAgentMutationReservation for Guard<'_> {
    fn scope(&self) -> &AgentMutationScope {
        &self.scope
    }
    fn prepare(
        &mut self,
        _: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.owner.event("prepare");
        assert_eq!(mutation.scope, &self.scope);
        assert_eq!(mutation.files.len(), 1);
        assert_eq!(
            mutation.files[0].previous_content_sha256,
            mutation.files[0]
                .previous_bytes
                .as_ref()
                .map(|b| codevalanche_projects::files::tree::hash(b))
        );
        if self.owner.revoke_after_prepare {
            self.owner.active.store(false, Ordering::SeqCst);
        }
        Ok(())
    }
    fn assert_current(
        &mut self,
        _: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.owner.event("current");
        assert_eq!(mutation.scope, &self.scope);
        if !self.owner.active.load(Ordering::SeqCst) {
            return Err(ProjectsError::new(
                403,
                "native_authority_revoked",
                "Native authority was revoked.",
            ));
        }
        assert!(mutation.files[0].written_content_sha256.is_some());
        self.held = Some(self.owner.reservation.lock().unwrap());
        Ok(())
    }
    fn commit_transition(
        &mut self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        result: &Value,
    ) -> ProjectsResult<()> {
        self.owner.event("transition");
        assert!(
            self.owner.reservation.try_lock().is_err(),
            "commit reservation must remain held"
        );
        let root = ctx.root(&scope.manifest)?;
        assert_eq!(
            std::fs::read_to_string(root.join(&scope.mutation.files[0].relative_path))?,
            "approved bytes\n"
        );
        if result["fileChanges"]
            .as_array()
            .is_some_and(|a| a.is_empty())
        {
            assert!(result["mutationReceipt"].is_null());
            return Ok(());
        }
        assert_eq!(result["mutationReceipt"]["verified"], true);
        let activity = codevalanche_projects::fs::read_json(
            &ctx.metadata_root(&scope.manifest)?
                .join(".creator/activity.json"),
        )?;
        let entry = activity["entries"].as_array().unwrap().last().unwrap();
        assert_eq!(entry["source"], "agent_tool");
        assert_eq!(entry["actor"], "assistant");
        assert_eq!(entry["turnId"], scope.mutation.turn_id.as_deref().unwrap());
        let snapshots = codevalanche_projects::snapshots::read_index(ctx, &scope.manifest)?;
        assert_eq!(
            snapshots["snapshots"].as_array().unwrap().last().unwrap()["actor"],
            "assistant"
        );
        if self.owner.fail_transition {
            return Err(ProjectsError::new(
                409,
                "transition_refused",
                "Serialized transition was refused.",
            ));
        }
        Ok(())
    }
}
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.owner.event("release");
    }
}
#[test]
fn valid_native_authority_writes_through_the_single_durable_owner() {
    let (_t, ctx, m) = setup();
    let authority = Authority::valid();
    let result = mutate_with_authority(&ctx, &m, &request(), &authority).unwrap();
    assert_eq!(result["mutationReceipt"]["verified"], true);
    assert_eq!(
        *authority.events.lock().unwrap(),
        vec!["admit", "prepare", "current", "transition", "release"]
    );
    assert!(authority.reservation.try_lock().is_ok());
}
#[test]
fn missing_authority_still_refuses_without_writing() {
    let (_t, ctx, m) = setup();
    let r = request();
    let result = mutate(
        &ctx,
        &m,
        &[
            json!({"relativePath":r.files[0].relative_path,"content":r.files[0].content,"expectedPreviousContentSha256":"absent","authorityGrant":{"allowed":true},"permissionMode":"full"}),
        ],
        &r.source,
        &r.actor,
        &r.summary,
        r.turn_id.as_deref(),
    );
    assert!(result
        .unwrap_err()
        .message
        .contains("requires a replayable AuthorityGrant"));
    assert!(!ctx.root(&m).unwrap().join("src/agent.txt").exists());
}
fn assert_no_agent_write(ctx: &ProjectsContext, m: &Value) {
    let root = ctx.root(m).unwrap();
    assert!(!root.join("src").exists());
    assert!(!root.join(".creator/activity.json").exists());
    assert!(!root.join(".creator/snapshots/index.json").exists());
    assert!(!root.join(".creator/workspace.lease.json").exists());
}
#[test]
fn revoked_and_mismatched_native_authority_never_reaches_write_boundary() {
    for failure in ["admit", "prepare", "scope"] {
        let (_t, ctx, m) = setup();
        let mut authority = Authority::valid();
        match failure {
            "admit" => authority.active.store(false, Ordering::SeqCst),
            "prepare" => authority.revoke_after_prepare = true,
            _ => authority.mismatch = true,
        }
        let error = mutate_with_authority(&ctx, &m, &request(), &authority).unwrap_err();
        assert_eq!(error.status, 403);
        assert_no_agent_write(&ctx, &m);
        assert!(authority.reservation.try_lock().is_ok());
        assert!(!authority.events.lock().unwrap().contains(&"transition"));
    }
}
#[test]
fn agent_tool_actor_rule_is_checked_before_native_provider() {
    let (_t, ctx, m) = setup();
    let authority = Authority::valid();
    let mut mutation = request();
    mutation.actor = "user".into();
    let error = mutate_with_authority(&ctx, &m, &mutation, &authority).unwrap_err();
    assert_eq!(
        error.message,
        "authority.denied: agent_tool workspace mutations must use the assistant actor."
    );
    assert!(authority.events.lock().unwrap().is_empty());
    assert_no_agent_write(&ctx, &m);
}
#[test]
fn transition_failure_retains_the_real_durable_receipt_and_releases_reservation() {
    let (_t, ctx, m) = setup();
    let mut authority = Authority::valid();
    authority.fail_transition = true;
    let error = mutate_with_authority(&ctx, &m, &request(), &authority).unwrap_err();
    assert_eq!(error.code, "transition_refused");
    let proof = &error.details.as_ref().unwrap()["durableMutation"];
    assert_eq!(proof["workspaceId"], m["id"]);
    assert_eq!(proof["mutationReceipt"]["verified"], true);
    assert_eq!(proof["fileChanges"][0]["path"], "src/agent.txt");
    assert_eq!(
        std::fs::read_to_string(ctx.root(&m).unwrap().join("src/agent.txt")).unwrap(),
        "approved bytes\n"
    );
    assert!(authority.reservation.try_lock().is_ok());
    assert_eq!(
        *authority.events.lock().unwrap(),
        vec!["admit", "prepare", "current", "transition", "release"]
    );
}
#[test]
fn full_run_path_policy_is_owned_by_native_authority_without_opening_internal_state() {
    let (_t, ctx, m) = setup();
    let authority = Authority::valid();
    let mut mutation = request();
    mutation.files[0].relative_path = ".env".into();
    let result = mutate_with_authority(&ctx, &m, &mutation, &authority).unwrap();
    assert_eq!(result["mutationReceipt"]["verified"], true);
    assert_eq!(
        std::fs::read_to_string(ctx.root(&m).unwrap().join(".env")).unwrap(),
        "approved bytes\n"
    );
    let (_t, ctx, m) = setup();
    let authority = Authority::valid();
    mutation.files[0].relative_path = ".creator/forged-state.json".into();
    assert!(mutate_with_authority(&ctx, &m, &mutation, &authority).is_err());
    assert!(authority.events.lock().unwrap().is_empty());
    assert!(!ctx
        .root(&m)
        .unwrap()
        .join(".creator/forged-state.json")
        .exists());
}
#[test]
fn native_authority_still_passes_through_original_conformance_gate() {
    let (_t, ctx, m) = setup();
    let authority = Authority::valid();
    let mut mutation = request();
    mutation.files[0].relative_path = "src/agent.ts".into();
    mutation.files[0].content = Some("import x from './missing'".into());
    let error = mutate_with_authority(&ctx, &m, &mutation, &authority).unwrap_err();
    assert!(error
        .message
        .starts_with("Conformance hard gate blocked native agent fixture:"));
    assert_no_agent_write(&ctx, &m);
    assert_eq!(
        *authority.events.lock().unwrap(),
        vec!["admit", "prepare", "release"]
    );
}
#[test]
fn the_conformance_gate_keeps_escaping_imports_and_keys_out() {
    let (_t, ctx, m) = setup();
    let write = |path: &str, content: String| {
        let mut mutation = request();
        mutation.files[0].relative_path = path.into();
        mutation.files[0].content = Some(content);
        mutate_with_authority(&ctx, &m, &mutation, &Authority::valid())
    };
    let escaped = write("src/main.ts", "import value from '../../outside'".into()).unwrap_err();
    assert!(escaped.message.contains("Local import escapes the workspace"), "{}", escaped.message);
    let key = format!("export const key = '{}{}'", "AKIA", "A".repeat(16));
    let secret = write("src/key.ts", key).unwrap_err();
    assert!(secret.message.contains("A credential-like value is embedded in source"), "{}", secret.message);
    assert!(!secret.message.contains("AKIA"));
    assert!(!ctx.root(&m).unwrap().join("src").exists());
}
#[test]
fn admitted_noop_can_commit_its_serialized_transition_without_fake_file_receipt() {
    let (_t, ctx, m) = setup();
    let root = ctx.root(&m).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/agent.txt"), "approved bytes\n").unwrap();
    let authority = Authority::valid();
    let mut mutation = request();
    mutation.files[0].expected_previous_content_sha256 = Some(
        codevalanche_projects::files::tree::hash(b"approved bytes\n"),
    );
    let result = mutate_with_authority(&ctx, &m, &mutation, &authority).unwrap();
    assert!(result["mutationReceipt"].is_null());
    assert_eq!(result["fileChanges"], json!([]));
    assert!(!root.join(".creator/activity.json").exists());
    assert_eq!(
        *authority.events.lock().unwrap(),
        vec!["admit", "prepare", "current", "transition", "release"]
    );
}
