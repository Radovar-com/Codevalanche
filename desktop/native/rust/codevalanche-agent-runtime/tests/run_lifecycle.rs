use codevalanche_agent_runtime::runtime::lifecycle::{project_has_occupancy, stranded_project_runs};
use codevalanche_projects::registry::ProjectLifecycleScope;
use serde_json::json;
use std::path::PathBuf;
fn scope() -> ProjectLifecycleScope {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    ProjectLifecycleScope {
        workspace_id: "workspace".into(),
        metadata_root: PathBuf::from(root),
        code_roots: vec![],
        conversation_ids: vec!["conversation".into()],
    }
}
#[test]
fn pending_paused_and_interrupted_runs_block_project_deletion() {
    for status in ["pending", "paused", "interrupted", "running"] {
        let run =
            json!({"status":status,"workspace":{"id":"workspace","conversationId":"conversation"}});
        assert!(project_has_occupancy(&scope(), &[run]).unwrap(), "{status}");
    }
}
#[test]
fn waiting_and_cancelling_runs_occupy_only_their_own_project() {
    // The kernel projects these live statuses (approval.requested,
    // user_question.requested, run.cancel.requested). They are known, so they
    // occupy their own project and never refuse the deletion of another one.
    for status in ["waiting_approval", "waiting_user_input", "cancel_requested"] {
        let own =
            json!({"status":status,"workspace":{"id":"workspace","conversationId":"conversation"}});
        assert!(project_has_occupancy(&scope(), &[own]).unwrap(), "{status}");
        let other = json!({"status":status,"workspace":{"id":"other-project","rootRef":"local:/elsewhere","conversationId":"c"}});
        assert!(
            !project_has_occupancy(&scope(), &[other]).unwrap(),
            "{status}"
        );
    }
}
#[test]
fn unknown_or_missing_identity_is_not_assumed_quiescent() {
    assert!(project_has_occupancy(&scope(), &[json!({"status":"finished"})]).is_err());
    assert!(project_has_occupancy(
        &scope(),
        &[json!({"status":"mystery","workspace":{"id":"workspace"}})]
    )
    .is_err());
}

mod actual_runtime {
    include!("run_admission.rs");
    use codevalanche_agent_runtime::runtime::lifecycle::*;
    use codevalanche_projects::files::AgentMutationScope;
    use codevalanche_projects::recovery::{RecoveryStopReceipt, StopInventory};
    use codevalanche_projects::registry::{ProjectLifecycleScope, ProjectLifecycleService};
    use codevalanche_projects::{ProjectsContext, ProjectsResult};
    struct Host;
    struct ProjectLock;
    impl NativeProjectGuard for ProjectLock {
        fn check_current(&self) -> ProjectsResult<()> {
            Ok(())
        }
        fn stop_preview_and_watchers(&self) -> ProjectsResult<()> {
            Ok(())
        }
    }
    impl LifecycleNativeHost for Host {
        fn reserve_project(
            &self,
            _: &ProjectsContext,
            _: &ProjectLifecycleScope,
        ) -> ProjectsResult<Box<dyn NativeProjectGuard>> {
            Ok(Box::new(ProjectLock))
        }
        fn reserve_mutation(
            &self,
            _: &ProjectsContext,
            _: &AgentMutationScope,
            _: &RunScope,
            _: &Value,
        ) -> ProjectsResult<Box<dyn NativeMutationGuard>> {
            panic!("not exercised")
        }
        fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
            Ok("unknown".into())
        }
        fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
            panic!("not exercised")
        }
        fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> StopInventory {
            panic!("not exercised")
        }
        fn stop_and_prove_closure(
            &self,
            _: &ProjectsContext,
            _: &str,
        ) -> ProjectsResult<RecoveryStopReceipt> {
            panic!("not exercised")
        }
    }
    #[test]
    fn admitted_canonical_run_blocks_deletion_until_cancelled() {
        let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let tmp = tempfile::tempdir_in(root).unwrap();
        let owners = Arc::new(Owners {
            log: Arc::new(Mutex::new(vec![])),
            root: tmp.path().into(),
        });
        let now = "2026-10-28T13:00:00.000Z";
        let store = RuntimeStore::open(JournalConfig {
            root_dir: tmp.path().join("events"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rt = NativeRuntime::new(
            store,
            RuntimeServices {
                materials:Arc::new(accepted_material::AcceptedMaterialProducer::new(owners.clone())),
                quota:Arc::new(quota::QuotaService::new(owners.clone())),
                effects: owners.clone(),
                artifacts: owners.clone(),
                ai: owners.clone(),
                host: owners.clone(),
                conversations: owners.clone(),
                queue: owners.clone(),
                plans: owners.clone(),
                actors: Arc::new(NativeActors),
                receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                    persistence: receipts::ReceiptStore::open(
                        tmp.path(),
                        receipts::ReceiptKey::new("fixture-audit-secret-12345678900000000".into())
                            .unwrap(),
                    )
                    .unwrap(),
                }),
            },
            Arc::new(RealClock),
        );
        let ctx = AgentContext {
            projects: ProjectsContext {
                storage_root: tmp.path().into(),
                profile_dir: tmp.path().into(),
                home_dir: tmp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "request_fixture".into(),
            now: now.into(),
        };
        let service = LifecycleRuntime {
            runtime: rt.clone(),
            host: Arc::new(Host),
        };
        let scope = ProjectLifecycleScope {
            workspace_id: "workspace_fixture".into(),
            metadata_root: tmp.path().into(),
            code_roots: vec![tmp.path().into()],
            conversation_ids: vec!["conversation_fixture".into()],
        };
        let admitted=rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",tmp.path().display()),"conversationId":"conversation_fixture"},"goal":"Do work"})).unwrap();
        assert!(service.quiesce_project(&ctx.projects, &scope).is_err());
        rt.cancel(&ctx, &admitted.run_id, "user").unwrap();
        assert!(service.quiesce_project(&ctx.projects, &scope).is_ok());
    }
}
/// ui-1141 (9 Nov 2026): several projects may share one folder, each by its own
/// id. Deleting one removes only its data, never the folder, so a live run of
/// another project on that folder no longer blocks it; its own still does.
#[test]
fn a_live_run_of_another_project_on_the_same_folder_does_not_block_deletion() {
    let mut s = scope();
    s.code_roots.push(s.metadata_root.clone());
    let root = format!("local:{}", s.metadata_root.display());
    for status in ["running", "pending", "paused", "interrupted", "waiting_approval"] {
        let neighbour = json!({"status":status,"workspace":{"id":"neighbour","rootRef":root,"conversationId":"default"}});
        assert!(!project_has_occupancy(&s, &[neighbour]).unwrap(), "{status}");
        let own = json!({"status":status,"workspace":{"id":"workspace","rootRef":root,"conversationId":"default"}});
        assert!(project_has_occupancy(&s, &[own]).unwrap(), "{status}");
    }
}
#[test]
fn degraded_terminal_run_is_not_assumed_safe_to_delete() {
    let run = json!({"status":"finished","workspace":{"id":"workspace"},"degradedEvents":[{"reason":"unsupported_event"}]});
    assert!(project_has_occupancy(&scope(), &[run]).is_err());
}

#[test]
fn only_this_projects_interrupted_or_paused_runs_are_stranded() {
    let root = PathBuf::from(if cfg!(windows) { r"C:\code\p" } else { "/code/p" });
    let runs = [
        json!({"runId":"a","status":"interrupted","workspace":{"id":"workspace"}}),
        json!({"runId":"b","status":"paused","workspace":{"id":"workspace","rootRef":format!("local:{}",root.display())}}),
        // Another project on the same folder: its stranded run is its own (ui-1141).
        json!({"runId":"g","status":"interrupted","workspace":{"id":"neighbour","rootRef":format!("local:{}",root.display())}}),
        json!({"runId":"c","status":"running","workspace":{"id":"workspace"}}),
        json!({"runId":"d","status":"waiting_approval","workspace":{"id":"workspace"}}),
        json!({"runId":"e","status":"interrupted","workspace":{"id":"other"}}),
        json!({"runId":"f","status":"finished","workspace":{"id":"workspace"}}),
    ];
    assert_eq!(stranded_project_runs("workspace", &runs), vec!["a", "b"]);
}

/// 1.1.73.9 (Maintainer's retest, 23 Nov 2026): deleting a project answered 409
/// "still running" because ANOTHER project had a degraded or unknown run. Only
/// the project's own runs decide; its own degraded or unknown run still refuses.
#[test]
fn a_degraded_or_unknown_run_of_another_project_does_not_block_deletion() {
    let degraded = json!({"status":"finished","workspace":{"id":"other-project"},"degradedEvents":[{"reason":"unsupported_event"}]});
    let unknown = json!({"status":"mystery","workspace":{"id":"other-project"}});
    let unstatused = json!({"workspace":{"id":"other-project"}});
    assert!(!project_has_occupancy(&scope(), &[degraded, unknown, unstatused]).unwrap());
    let own_degraded = json!({"status":"finished","workspace":{"id":"workspace"},"degradedEvents":[{"reason":"unsupported_event"}]});
    assert!(project_has_occupancy(&scope(), &[own_degraded]).is_err());
    let own_unknown = json!({"status":"mystery","workspace":{"id":"workspace"}});
    assert!(project_has_occupancy(&scope(), &[own_unknown]).is_err());
}
