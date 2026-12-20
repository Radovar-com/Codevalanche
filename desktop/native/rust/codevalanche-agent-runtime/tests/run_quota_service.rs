use codevalanche_agent_runtime::runtime::{
    RunScope,
    quota::{QuotaEffectMark, QuotaLedger, QuotaNativeOwner, QuotaRoots, QuotaService},
};
use codevalanche_agent_runtime::{AgentContext, AgentError, AgentResult};
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
struct TestOwner {
    metadata: PathBuf,
    authority: PathBuf,
    allowed: AtomicBool,
}
struct Mark;
impl QuotaEffectMark for Mark {
    fn assess(&self) -> AgentResult<(Value, Value)> {
        let e = json!({"status":"available","sha256":"a".repeat(64),"fileCount":0,"totalBytes":0});
        Ok((e.clone(), e))
    }
}
impl QuotaNativeOwner for TestOwner {
    fn roots(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<QuotaRoots> {
        if !self.allowed.load(Ordering::SeqCst) {
            return Err(AgentError::new(403, "denied", "denied"));
        }
        Ok(QuotaRoots {
            metadata_root: self.metadata.clone(),
            authority_root: self.authority.clone(),
        })
    }
    fn watermark(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn QuotaEffectMark>> {
        Ok(Box::new(Mark))
    }
    fn readiness(&self, _: &AgentContext, _: &RunScope, checkpoint: &Value) -> AgentResult<Value> {
        assert_eq!(
            checkpoint["lifecycle"]["state"], "paused_quota",
            "readiness must not be queried for ambiguity"
        );
        let evidence = "ready";
        Ok(
            json!({"format":"codevalanche-workspace-subscription-quota-readiness/v1","provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","subscriptionIdentitySha256":"a".repeat(64),"status":"ready","observedAt":"2026-07-15T10:00:01.000Z","resetAt":"2026-07-15T10:00:00.000Z","evidence":evidence,"evidenceSha256":codevalanche_agent_control::sha256_text(&codevalanche_agent_control::canonical_json(&json!(evidence)))}),
        )
    }
}
#[test]
fn scoped_service_checks_request_and_reauthorizes_the_claim_before_dispatch() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let temp = tempfile::Builder::new()
        .prefix("quota-service-")
        .tempdir_in(root)
        .unwrap();
    let metadata = temp.path().join("metadata");
    let authority = temp.path().join("authority");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let owner = Arc::new(TestOwner {
        metadata: metadata.clone(),
        authority: authority.clone(),
        allowed: AtomicBool::new(true),
    });
    let service = QuotaService::new(owner.clone());
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant".into(),
            owner_id: "actor".into(),
            now: "2026-07-15T10:00:01.000Z".into(),
            authorization: None,
        },
        request_id: "request".into(),
        now: "2026-07-15T10:00:01.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "tenant".into(),
        actor_id: "actor".into(),
        workspace_id: "workspace".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let logical = json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":"workspace","workspaceRoot":workspace.to_str().unwrap(),"runId":"run","action":"run_next_actions"});
    assert!(
        service
            .inspect(&ctx, &scope, "run", &logical)
            .unwrap()
            .is_none()
    );
    assert!(!metadata.exists() && !authority.exists());
    let q = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":"2026-07-15T10:00:00.000Z","rateLimitType":"five_hour","observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let (before, after) = service.watermark(&ctx, &scope).unwrap().assess().unwrap();
    service.pause(&ctx,&scope,"run",&logical,&json!({"modelId":"claude:fixture","prompt":"exact","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null}),&q,&before,&after).unwrap();
    let parked = temp.path().join("metadata-parked");
    std::fs::rename(&metadata, &parked).unwrap();
    assert!(service.inspect(&ctx, &scope, "run", &logical).is_err());
    assert!(!metadata.exists());
    std::fs::rename(&parked, &metadata).unwrap();
    let mut bad = logical.clone();
    bad["runId"] = json!("other");
    assert!(service.inspect(&ctx, &scope, "run", &bad).is_err());
    let claim = service
        .prepare_resume(&ctx, &scope, "run", &logical, 30000)
        .unwrap();
    assert_eq!(claim.stored_request()["providerRequest"]["prompt"], "exact");

    // Keep the checkpoint ID and owner roots, but present a different logical workspace root.
    let other_workspace = temp.path().join("other-workspace");
    std::fs::create_dir(&other_workspace).unwrap();
    let other_scope = RunScope {
        workspace_root: other_workspace,
        ..scope.clone()
    };
    let mut other_logical = logical.clone();
    other_logical["workspaceRoot"] = json!(other_scope.workspace_root.to_str().unwrap());
    let mut expired = ctx.clone();
    expired.now = "2026-07-15T10:01:01.000Z".into();
    expired.projects.now = expired.now.clone();
    assert_eq!(claim.checkpoint()["lifecycle"]["state"], "started");
    assert_eq!(
        claim.checkpoint()["lifecycle"]["leaseExpiresAt"],
        "2026-07-15T10:00:31.000Z"
    );
    let id = claim.checkpoint()["checkpointId"].as_str().unwrap();
    let authority_log = authority.join(format!("{id}.jsonl"));
    let signed_before = std::fs::read(&authority_log).unwrap();
    let refused = service
        .inspect(&expired, &other_scope, "run", &other_logical)
        .unwrap_err();
    assert_eq!(refused.status, 409);
    assert_eq!(
        refused.code,
        "codevalanche_desktop_agent_quota_request_mismatch"
    );
    let ledger = QuotaLedger::open(&metadata, &authority, id).unwrap();
    assert_eq!(&ledger.read().unwrap().unwrap(), claim.checkpoint());
    assert_eq!(std::fs::read(&authority_log).unwrap(), signed_before);

    owner.allowed.store(false, Ordering::SeqCst);
    assert!(service.mark_resumed(&ctx, &claim, "dispatch").is_err());
    owner.allowed.store(true, Ordering::SeqCst);
    assert_eq!(
        service.mark_resumed(&ctx, &claim, "dispatch").unwrap()["lifecycle"]["state"],
        "resumed"
    );
}
#[test]
fn refuses_incomplete_provider_snapshot_instead_of_inventing_fields() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let temp = tempfile::Builder::new()
        .prefix("quota-incomplete-")
        .tempdir_in(root)
        .unwrap();
    let metadata = temp.path().join("metadata");
    let authority = temp.path().join("authority");
    let workspace = temp.path().join("workspace");
    for p in [&metadata, &authority, &workspace] {
        std::fs::create_dir(p).unwrap();
    }
    let owner = Arc::new(TestOwner {
        metadata,
        authority,
        allowed: AtomicBool::new(true),
    });
    let service = QuotaService::new(owner);
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant".into(),
            owner_id: "actor".into(),
            now: "2026-07-15T10:00:01.000Z".into(),
            authorization: None,
        },
        request_id: "request".into(),
        now: "2026-07-15T10:00:01.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "tenant".into(),
        actor_id: "actor".into(),
        workspace_id: "workspace".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let logical = json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":"workspace","workspaceRoot":workspace.to_str().unwrap(),"runId":"run","action":"run_next_actions"});
    let q = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":null,"rateLimitType":null,"observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let (before, after) = service.watermark(&ctx, &scope).unwrap().assess().unwrap();
    assert!(
        service
            .pause(
                &ctx,
                &scope,
                "run",
                &logical,
                &json!({"prompt":"partial"}),
                &q,
                &before,
                &after
            )
            .is_err()
    );
    let mut missing = q.clone();
    missing.as_object_mut().unwrap().remove("resetAt");
    assert!(
        service
            .pause(
                &ctx,
                &scope,
                "run",
                &logical,
                &Value::Null,
                &missing,
                &before,
                &after
            )
            .is_err()
    );
    let paused = service
        .pause(
            &ctx,
            &scope,
            "run",
            &logical,
            &Value::Null,
            &q,
            &before,
            &after,
        )
        .unwrap();
    assert_eq!(paused["lifecycle"]["state"], "ambiguous");
    assert_eq!(
        paused["lifecycle"]["reason"],
        "provider_request_snapshot_unavailable"
    );
    assert!(
        service
            .prepare_resume(&ctx, &scope, "run", &logical, 30000)
            .is_err()
    );
}
#[test]
fn provider_snapshot_model_name_is_not_a_new_model_restriction() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let temp = tempfile::Builder::new()
        .prefix("quota-model-")
        .tempdir_in(root)
        .unwrap();
    let metadata = temp.path().join("metadata");
    let authority = temp.path().join("authority");
    let workspace = temp.path().join("workspace");
    for p in [&metadata, &authority, &workspace] {
        std::fs::create_dir(p).unwrap();
    }
    let owner = Arc::new(TestOwner {
        metadata,
        authority,
        allowed: AtomicBool::new(true),
    });
    let service = QuotaService::new(owner);
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant".into(),
            owner_id: "actor".into(),
            now: "2026-07-15T10:00:01.000Z".into(),
            authorization: None,
        },
        request_id: "request".into(),
        now: "2026-07-15T10:00:01.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "tenant".into(),
        actor_id: "actor".into(),
        workspace_id: "workspace".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let logical = json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":"workspace","workspaceRoot":workspace.to_str().unwrap(),"runId":"run","action":"run_next_actions"});
    let q = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":null,"rateLimitType":null,"observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let snapshot = json!({"modelId":"provider-native-model","prompt":"exact","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null});
    let (before, after) = service.watermark(&ctx, &scope).unwrap().assess().unwrap();
    assert!(
        service
            .pause(
                &ctx, &scope, "run", &logical, &snapshot, &q, &before, &after
            )
            .is_ok()
    );
}
