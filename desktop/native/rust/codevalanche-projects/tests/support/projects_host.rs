// The Projects native host fixture: a `Host` that records what the native
// routes ask of it, with switches for denial and recovery. Included by
// http_flow.rs and by the shell's Projects route tests
// (desktop/src-tauri/src/native_route_extensions/projects_ingress_tests.rs),
// so it names its types from the including file's imports.
struct Host {
    deny: bool,
}
thread_local! {static INGRESS_ADMISSIONS:std::cell::RefCell<Vec<ProjectsRequest>>=const{std::cell::RefCell::new(Vec::new())};}
thread_local! {static ROOT_DENIAL:std::cell::RefCell<Option<PathBuf>>=const{std::cell::RefCell::new(None)};static ROOT_CHECKS:std::cell::RefCell<Vec<(PathBuf,Option<String>)>>=const{std::cell::RefCell::new(Vec::new())};}
thread_local! {static RECOVERY_FIXTURE:std::cell::RefCell<Option<Value>>=const{std::cell::RefCell::new(None)};}
thread_local! {
    static WORKSPACE_DENIED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static REVOKE_AT_ROOT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AUTHORIZED_MANIFESTS: std::cell::RefCell<Vec<Value>> = const { std::cell::RefCell::new(Vec::new()) };
    static NOTIFICATION_READS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}
impl codevalanche_projects::notifications::NotificationSources for Host {
    fn conversations(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::Conversation>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("conversations:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::conversations(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
    fn terminal_runs(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::TerminalRun>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("terminal:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::terminal_runs(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
    fn paused_runs(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::PausedRun>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("paused:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::paused_runs(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
}
impl RecoveryHost for Host {
    fn replay_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
        Ok(RECOVERY_FIXTURE.with(|f|f.borrow().as_ref().map(|v|json!({"runId":id,"status":if v["terminal"]==true{"completed"}else{"interrupted"},"toolCalls":[]}))))
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        Ok(RECOVERY_FIXTURE
            .with(|f| {
                if f.borrow().is_some() {
                    "worker_dead"
                } else {
                    "unknown"
                }
            })
            .into())
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        Ok(RECOVERY_FIXTURE.with(|f| {
            if f.borrow().is_some() {
                json!({"state":"available","files":[]})
            } else {
                json!({"state":"unavailable","reason":"workspace_root_unknown"})
            }
        }))
    }
    fn continue_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Value> {
        if RECOVERY_FIXTURE.with(|f| f.borrow().is_some()) {
            return Err(ProjectsError::new(
                502,
                "private_run_owner_failure",
                "resume_refused",
            ));
        }
        panic!("no known run")
    }
    fn stop_inventory(
        &self,
        _: &ProjectsContext,
        _: Option<&str>,
    ) -> codevalanche_projects::recovery::StopInventory {
        use codevalanche_projects::recovery::*;
        RECOVERY_FIXTURE.with(|f| {
            let f = f.borrow();
            let f = f.as_ref().expect("no known run");
            StopInventory {
                scope: match f["scope"].as_str() {
                    Some("worker_and_descendants") => Some(InventoryScope::WorkerAndDescendants),
                    Some("worker_lease_only") => Some(InventoryScope::WorkerLeaseOnly),
                    Some("none") => Some(InventoryScope::None),
                    _ => None,
                },
                unavailable_reason: f["reason"].as_str().map(str::to_owned),
            }
        })
    }
    fn stop_run(
        &self,
        ctx: &ProjectsContext,
        _: &str,
    ) -> ProjectsResult<codevalanche_projects::recovery::RecoveryStopReceipt> {
        use codevalanche_projects::recovery::*;
        let fixture = RECOVERY_FIXTURE.with(|f| f.borrow().as_ref().expect("no known run").clone());
        assert_ne!(
            fixture["terminal"], true,
            "terminal action must not call stop"
        );
        if fixture["error"].is_string() {
            return Err(ProjectsError::new(
                502,
                "private_run_owner_failure",
                fixture["error"].as_str().unwrap(),
            ));
        }
        Ok(RecoveryStopReceipt {
            outcome: if fixture["failed"] == true {
                RunStopOutcome::StopFailed {
                    reason: "still_running_after_kill".into(),
                    survivors: vec![],
                }
            } else {
                RunStopOutcome::Stopped {
                    escalated_to_kill: false,
                }
            },
            inventory: self.stop_inventory(ctx, None),
        })
    }
}
impl NativeProjectsHost for Host {
    fn workspace_authorization(
        &self,
    ) -> std::sync::Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        struct FixtureAuthority;
        impl codevalanche_projects::WorkspaceAuthorization for FixtureAuthority {
            fn authorize(
                &self,
                _: &ProjectsContext,
                manifest: &Value,
                _: &str,
            ) -> ProjectsResult<()> {
                AUTHORIZED_MANIFESTS.with(|v| v.borrow_mut().push(manifest.clone()));
                if WORKSPACE_DENIED.with(|v| v.get()) {
                    Err(ProjectsError::new(
                        403,
                        "",
                        "Workspace access denied for current user.",
                    ))
                } else {
                    Ok(())
                }
            }
        }
        std::sync::Arc::new(FixtureAuthority)
    }
    fn admit(
        &self,
        _: &ProjectsContext,
        request: &ProjectsRequest,
        _: &RouteMatch<'_>,
    ) -> ProjectsResult<TrustedRequestFacts> {
        if self.deny {
            return Err(ProjectsError::new(403, "forbidden", "Forbidden"));
        }
        INGRESS_ADMISSIONS.with(|v| v.borrow_mut().push(request.clone()));
        Ok(TrustedRequestFacts {
            request_id: "trusted-request".into(),
            auth_provider: "desktop-cookie".into(),
            entitlement_source: "local-owner".into(),
        })
    }
    fn check_project_root(
        &self,
        c: &ProjectsContext,
        p: &Path,
        id: Option<&str>,
    ) -> ProjectsResult<()> {
        if REVOKE_AT_ROOT.with(|v| v.get()) {
            WORKSPACE_DENIED.with(|v| v.set(true));
        }
        ROOT_CHECKS.with(|checks| {
            checks
                .borrow_mut()
                .push((p.to_path_buf(), id.map(str::to_owned)))
        });
        if ROOT_DENIAL.with(|denied| {
            denied.borrow().as_ref().is_some_and(|root| {
                p.canonicalize()
                    .ok()
                    .zip(root.canonicalize().ok())
                    .is_some_and(|(p, root)| p.starts_with(root))
            })
        }) {
            return Err(ProjectsError::new(
                403,
                "forbidden",
                "Browser access to app-private workspace roots is refused.",
            ));
        }
        if p.canonicalize()?
            .starts_with(c.storage_root.parent().unwrap().canonicalize()?)
        {
            Ok(())
        } else {
            Err(ProjectsError::new(403, "forbidden", "Forbidden"))
        }
    }
    fn readiness_facts(&self) -> ReadinessFacts {
        ReadinessFacts {
            development: true,
            identity_adapter: "local-dev".into(),
            allow_local_dev: true,
            enterprise_required: false,
            enterprise_secret_present: false,
            durable_audit_sink: false,
        }
    }
    fn onboarding_model(&self, c: &ProjectsContext) -> ProjectsResult<(PathBuf, Value)> {
        Ok((
            c.home_dir.clone(),
            json!({"starterModelLabel":"fixture","starterModelSizeBytes":1024,"starterModelMemoryBytes":2048,"starterModelMemoryKind":"minimum"}),
        ))
    }
    fn recovery(&self) -> &dyn RecoveryHost {
        self
    }
    fn notifications(&self) -> &dyn codevalanche_projects::notifications::NotificationSources {
        self
    }
    fn settings(&self) -> &dyn codevalanche_projects::preferences::ProjectsSettingsService {
        &codevalanche_projects::preferences::ExistingProjectsSettings
    }
    fn automations(&self) -> &dyn codevalanche_projects::registry::ProjectAutomationService {
        &codevalanche_projects::registry::NoScheduledProjectAuthorities
    }
    fn lifecycle(&self) -> &dyn codevalanche_projects::registry::ProjectLifecycleService {
        if SLOW_OWNER.with(std::cell::Cell::get) {
            return &SlowOwner;
        }
        if RUNNING_OWNER.with(std::cell::Cell::get) {
            return &RunningOwner;
        }
        &codevalanche_projects::registry::NoProjectAgentState
    }
    fn deletes_projects_later(&self) -> bool {
        DELETE_LATER.with(std::cell::Cell::get)
    }
    fn delete_project_later(&self, _: &ProjectsContext, id: &str) {
        LATER.with(|later| later.borrow_mut().push(id.to_owned()));
    }
    fn resume_project_deletions(&self, c: &ProjectsContext) {
        LATER.with(|later| later.borrow_mut().extend(codevalanche_projects::registry::requested_deletions(c)));
    }
    fn prepare_projects(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<()> {
        Ok(())
    }
    fn checkpoint_runtime_sources(
        &self,
        _: &ProjectsContext,
        _: &Value,
    ) -> ProjectsResult<codevalanche_projects::snapshots::CheckpointRuntimeSources> {
        Err(ProjectsError::new(
            503,
            "fixture_source_missing",
            "Fixture has no Agent run.",
        ))
    }
    fn preview_session(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Value> {
        Ok(Value::Null)
    }
    fn git_external_operation(
        &self,
        _: &ProjectsContext,
        _: &Value,
        _: &str,
        _: &std::collections::BTreeMap<String, String>,
        _: &Value,
    ) -> ProjectsResult<NativeResponse> {
        Err(ProjectsError::new(
            503,
            "fixture_source_missing",
            "Fixture has no GitHub owner.",
        ))
    }
}
thread_local! {
    static SLOW_OWNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static DELETE_LATER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static LATER: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}
/// The runtime and preview owners as Maintainer's PC measured them on 5 Dec 2026
/// (quiesce_project 4-13 s), shortened: they take their time, then let the project go.
struct SlowOwner;
struct Quiet;
impl codevalanche_projects::registry::ProjectQuiescence for Quiet {
    fn check_current(&self) -> ProjectsResult<()> {
        Ok(())
    }
}
const SLOW_OWNER_MS: u64 = 1500;
thread_local! {
    static RUNNING_OWNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static RUN_STOPPED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
/// A project with a conversation still running: it refuses to be quiesced until its runs stop.
struct RunningOwner;
impl codevalanche_projects::registry::ProjectLifecycleService for RunningOwner {
    fn stop_project_runs(&self, _: &ProjectsContext, _: &str) {
        RUN_STOPPED.with(|stopped| stopped.set(true));
    }
    fn quiesce_project(
        &self,
        _: &ProjectsContext,
        _: &codevalanche_projects::registry::ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn codevalanche_projects::registry::ProjectQuiescence>> {
        if !RUN_STOPPED.with(std::cell::Cell::get) {
            return Err(ProjectsError::new(409, "project_delete_running", "project_delete_running"));
        }
        Ok(Box::new(Quiet))
    }
}
impl codevalanche_projects::registry::ProjectLifecycleService for SlowOwner {
    fn quiesce_project(
        &self,
        _: &ProjectsContext,
        _: &codevalanche_projects::registry::ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn codevalanche_projects::registry::ProjectQuiescence>> {
        // A slow owner: it answers only after SLOW_OWNER_MS.
        let until = std::time::Instant::now() + std::time::Duration::from_millis(SLOW_OWNER_MS);
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            std::thread::park_timeout(left);
        }
        Ok(Box::new(Quiet))
    }
}
