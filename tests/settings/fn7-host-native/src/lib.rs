#[path = "../../../../desktop/src-tauri/src/fn7_host/mod.rs"]
pub mod fn7_host;
#[path = "../../../../desktop/src-tauri/src/update_publisher.rs"]
pub mod update_publisher;

/// The shell's `window` module draws with Tauri, and this contract crate has no
/// window. The host asks it for exactly one thing, the listener that shows the
/// Computer Use presence (`fn7_host/mod.rs`, CU-PRESENCE, 26 Nov 2026); here
/// that listener hears every authority change and draws nothing. Without this
/// the crate stopped compiling the day the host first named the module, and
/// its tests went unrun without anyone being told.
pub mod window {
    pub mod computer_use_presence {
        use codevalanche_desktop_domain_api::computer_use::AuthorityListener;

        pub fn listener() -> AuthorityListener {
            std::sync::Arc::new(|_| {})
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fn7_host;
    use codevalanche_desktop_domain_api::{Context, DispatchError, Domain, Request, Router};
    use std::{
        collections::{BTreeMap, HashMap},
        path::PathBuf,
    };

    fn build(environment: &HashMap<&str, &str>) -> Result<Router, &'static str> {
        Ok(fn7_host::build_with_collaborators(environment, Default::default())?.router)
    }
    fn profile() -> tempfile::TempDir {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7/host");
        std::fs::create_dir_all(&root).unwrap();
        tempfile::tempdir_in(std::fs::canonicalize(root).unwrap()).unwrap()
    }
    fn environment(profile: &str) -> HashMap<&str, &str> {
        HashMap::from([
            ("CODEVALANCHE_DESKTOP_FN7_NATIVE", "1"),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile),
            ("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "1.0.1"),
        ])
    }
    fn request(method: &str, path: &str, body: &str) -> Request {
        Request {
            method: method.into(),
            path: path.into(),
            body: body.into(),
            query: vec![],
            headers: BTreeMap::new(),
            now_ms: 1793268000000,
        }
    }
    fn context() -> Context {
        Context {
            tenant_id: "tenant-fixture".into(),
            session_id: "session-fixture".into(),
            user_id: "user-fixture".into(),
            source: "local-owner".into(),
        }
    }
    #[test]
    fn disabled_host_does_not_resolve_an_implicit_real_profile() {
        assert!(matches!(
            build(&HashMap::new()),
            Err("fn7_disabled")
        ));
        assert!(matches!(
            build(&HashMap::from([("CODEVALANCHE_DESKTOP_FN7_NATIVE", "1")])),
            Err("fn7_profile_required")
        ));
    }
    #[test]
    fn invalid_profile_or_release_configuration_has_no_startup_effects() {
        let p = profile();
        let name = p.path().to_str().unwrap();
        let mut env = environment(name);
        env.insert(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
            "relative-settings.json",
        );
        assert!(matches!(
            build(&env),
            Err("fn7_settings_path_invalid")
        ));
        env.remove("CODEVALANCHE_DESKTOP_SETTINGS_PATH");
        env.insert(
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
            "http://127.0.0.1/feed.json",
        );
        assert!(matches!(
            build(&env),
            Err("fn7_update_feed_invalid")
        ));
        assert_eq!(std::fs::read_dir(p.path()).unwrap().count(), 0);
        assert!(matches!(
            build(&environment("relative-profile")),
            Err("fn7_profile_invalid")
        ));
    }
    #[test]
    fn flags_persist_in_only_the_explicit_profile_and_share_native_remote_state() {
        let p = profile();
        std::fs::write(p.path().join("remote-kill-switch.json"), r#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":null,"features":{"phoneCompanion":{"disabled":true,"issuedAtMs":null}}}"#).unwrap();
        let router = build(&environment(p.path().to_str().unwrap())).unwrap();
        let reply = router
            .dispatch(
                &request(
                    "PUT",
                    "/api/codevalanche-desktop/feature-flags",
                    r#"{"phoneCompanion":true}"#,
                ),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body["flags"]["phoneCompanion"]["enabled"], false);
        assert_eq!(reply.body["flags"]["phoneCompanion"]["source"], "remote");
        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(p.path().join("feature-flags.json")).unwrap())
                .unwrap();
        assert_eq!(persisted["flags"]["phoneCompanion"], true);
    }
    #[test]
    fn missing_cross_domain_authorities_remain_unbound_before_effects() {
        let p = profile();
        let host = fn7_host::build_with_collaborators(
            &environment(p.path().to_str().unwrap()),
            fn7_host::Collaborators::default(),
        )
        .unwrap();
        assert!(!host.bound_domains.contains(&Domain::Automations));
        assert!(!host.bound_domains.contains(&Domain::ComputerUse));
        for (method, path, domain) in [
            (
                "GET",
                "/api/codevalanche-desktop/automations",
                Domain::Automations,
            ),
            (
                "POST",
                "/api/codevalanche-desktop/computer-use",
                Domain::ComputerUse,
            ),
            (
                "GET",
                "/api/codevalanche-desktop/local-servers",
                Domain::LocalServers,
            ),
            (
                "GET",
                "/api/codevalanche-desktop/codex/windows-sandbox",
                Domain::Sandbox,
            ),
        ] {
            assert_eq!(
                host.router
                    .dispatch(&request(method, path, "{}"), &context())
                    .unwrap_err(),
                DispatchError::Unbound(domain)
            );
        }
        assert!(!p.path().join("automations").exists());
        assert!(!p.path().join("computer-use").exists());
    }
    #[test]
    fn running_release_status_and_idle_use_the_native_service_without_node() {
        let p = profile();
        let router = build(&environment(p.path().to_str().unwrap())).unwrap();
        let status = router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/update/status", ""),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(status.status, 200);
        assert_eq!(status.body["status"]["currentVersion"], "1.0.1");
        let idle = router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/update/idle", ""),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(idle.status, 200);
        assert_ne!(idle.body["canInstall"], true);
    }
    struct Evidence;
    impl codevalanche_desktop_domain_api::settings::SettingsProjection for Evidence {}
    fn settings_ports() -> fn7_host::SettingsPorts {
        fn7_host::SettingsPorts {
            projection: std::sync::Arc::new(Evidence),
            warm_catalog: std::sync::Arc::new(|| {}),
        }
    }
    #[test]
    fn settings_first_run_persists_utf16_bytes_and_rejects_stale_revision() {
        let p = profile();
        let ports = fn7_host::Collaborators {
            settings: Some(settings_ports()),
            ..Default::default()
        };
        let host =
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports)
                .unwrap();
        let before = host
            .router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/settings", ""),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            before.body["settingsAuthority"]["state"],
            "first_run_defaults"
        );
        let mut document = before.body["settings"].clone();
        document["profile"]["fullName"] = serde_json::json!("Host probe");
        let mut change = request(
            "PUT",
            "/api/codevalanche-desktop/settings",
            &document.to_string().replace("Host probe", "Host \\ud800"),
        );
        change.headers.insert(
            "x-codevalanche-settings-revision".into(),
            before.body["revision"].as_str().unwrap().into(),
        );
        let saved = host.router.dispatch(&change, &context()).unwrap().unwrap();
        assert_eq!(
            saved.status,
            200,
            "{}",
            String::from_utf8_lossy(&saved.encoded_body())
        );
        let saved_raw = String::from_utf8(saved.encoded_body()).unwrap();
        assert_eq!(
            codevalanche_desktop_domain_api::settings::LosslessValue::parse(&saved_raw).unwrap()
                ["ok"],
            true
        );
        assert!(std::fs::read_to_string(p.path().join("settings.json"))
            .unwrap()
            .contains("\\ud800"));
        let stale = host.router.dispatch(&change, &context()).unwrap().unwrap();
        assert_eq!(stale.status, 409);
    }
    #[test]
    fn two_registrations_for_the_same_profile_reuse_the_update_authority() {
        let p = profile();
        let env = environment(p.path().to_str().unwrap());
        let first = fn7_host::build_with_collaborators(&env, Default::default()).unwrap();
        let second = fn7_host::build_with_collaborators(&env, Default::default()).unwrap();
        assert!(std::sync::Arc::ptr_eq(
            &first.services.updates,
            &second.services.updates
        ));
        let mut conflict = env;
        conflict.insert("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "9.0.0");
        assert!(matches!(
            build(&conflict),
            Err("fn7_update_owner_configuration_conflict")
        ));
    }
    struct Release(std::sync::Arc<std::sync::atomic::AtomicBool>);
    impl Drop for Release {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    #[test]
    fn cleanup_manual_and_scheduler_lease_survives_until_the_router_is_dropped() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        };
        let p = profile();
        let manual = Arc::new(Mutex::new(None));
        let claimed = manual.clone();
        let released = Arc::new(AtomicBool::new(false));
        let release = released.clone();
        let ports = fn7_host::Collaborators {
            cleanup: Some(fn7_host::CleanupPorts {
                studio_interactive: Arc::new(|| true),
                requests_in_flight: Arc::new(|| 0),
                claim_manual_and_scheduled_owner: Arc::new(move |service| {
                    *claimed.lock().unwrap() = Some(service);
                    Ok(Box::new(Release(release.clone())))
                }),
            }),
            ..Default::default()
        };
        let host =
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports)
                .unwrap();
        let manual_owner = manual.lock().unwrap().take().unwrap();
        assert!(Arc::ptr_eq(
            host.services.cleanup.as_ref().unwrap(),
            &manual_owner
        ));
        let report = manual_owner.run_now(8_000_000_000_000).unwrap();
        assert_eq!(report["categories"].as_array().unwrap().len(), 5);
        assert_eq!(
            host.services.cleanup.as_ref().unwrap().last_report(),
            Some(report)
        );
        let router = host.router;
        drop(host.services);
        assert!(!released.load(Ordering::SeqCst));
        drop(router);
        assert!(released.load(Ordering::SeqCst));
    }
    #[test]
    fn disabled_cleanup_keeps_manual_ownership_without_starting_a_worker() {
        use std::sync::Arc;
        let p = profile();
        let mut env = environment(p.path().to_str().unwrap());
        env.insert("CODEVALANCHE_DESKTOP_DISK_CLEANUP", "0");
        let ports = fn7_host::Collaborators {
            cleanup: Some(fn7_host::CleanupPorts {
                studio_interactive: Arc::new(|| true),
                requests_in_flight: Arc::new(|| 0),
                claim_manual_and_scheduled_owner: Arc::new(|_| Ok(Box::new(()))),
            }),
            ..Default::default()
        };
        let host = fn7_host::build_with_collaborators(&env, ports).unwrap();
        assert!(host
            .services
            .cleanup
            .as_ref()
            .unwrap()
            .run_now(8_000_000_000_000)
            .is_none());
        assert_eq!(std::fs::read_dir(p.path()).unwrap().count(), 0);
    }
    #[test]
    fn refusing_cleanup_transfer_leaves_no_owner_or_cleanup_effect() {
        use std::sync::Arc;
        let p = profile();
        let ports = fn7_host::Collaborators {
            cleanup: Some(fn7_host::CleanupPorts {
                studio_interactive: Arc::new(|| true),
                requests_in_flight: Arc::new(|| 0),
                claim_manual_and_scheduled_owner: Arc::new(|_| Err("legacy_owner_still_running")),
            }),
            ..Default::default()
        };
        assert!(matches!(
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports),
            Err("legacy_owner_still_running")
        ));
        assert_eq!(std::fs::read_dir(p.path()).unwrap().count(), 0);
        assert!(build(&environment(p.path().to_str().unwrap())).is_ok());
    }
    fn cleanup_ports() -> fn7_host::Collaborators {
        use std::sync::Arc;
        fn7_host::Collaborators {
            cleanup: Some(fn7_host::CleanupPorts {
                studio_interactive: Arc::new(|| true),
                requests_in_flight: Arc::new(|| 0),
                claim_manual_and_scheduled_owner: Arc::new(|_| Ok(Box::new(()))),
            }),
            ..Default::default()
        }
    }
    #[test]
    fn a_profile_cannot_acquire_two_cleanup_workers_and_releases_on_shutdown() {
        let p = profile();
        let env = environment(p.path().to_str().unwrap());
        let first = fn7_host::build_with_collaborators(&env, cleanup_ports()).unwrap();
        assert!(matches!(
            fn7_host::build_with_collaborators(&env, cleanup_ports()),
            Err("fn7_runtime_already_owned")
        ));
        drop(first);
        assert!(fn7_host::build_with_collaborators(&env, cleanup_ports()).is_ok());
    }
    struct Activity;
    impl codevalanche_desktop_domain_api::computer_use::WorkspaceActivity for Activity {
        fn record(&self, _: codevalanche_desktop_domain_api::computer_use::ActivityRecord) {}
    }
    struct Journal;
    impl codevalanche_desktop_domain_api::computer_use::RunJournal for Journal {
        fn record(&self, _: &str, _: &str, _: BTreeMap<String, String>) {}
    }
    #[test]
    fn settings_commit_updates_the_exact_windows_computer_use_owner_lazily() {
        use std::sync::Arc;
        let p = profile();
        let ports = fn7_host::Collaborators {
            settings: Some(settings_ports()),
            computer_use: Some(fn7_host::ComputerUsePorts {
                activity: Arc::new(Activity),
                journal: Arc::new(Journal),
            }),
            ..Default::default()
        };
        let host =
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports)
                .unwrap();
        let runtime = host.services.computer_use.as_ref().unwrap();
        assert!(!runtime.native_host().is_started());
        let mut document = codevalanche_desktop_domain_api::settings::default_settings();
        document["computerUse"]["enabled"] = serde_json::json!(true);
        let saved = host
            .router
            .dispatch(
                &request(
                    "PUT",
                    "/api/codevalanche-desktop/settings",
                    &document.to_string(),
                ),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved.status, 200);
        assert_eq!(
            runtime.read_snapshot().authority.preference_enabled,
            Some(true)
        );
        document["computerUse"]["enabled"] = serde_json::json!(false);
        assert_eq!(
            host.router
                .dispatch(
                    &request(
                        "PUT",
                        "/api/codevalanche-desktop/settings",
                        &document.to_string()
                    ),
                    &context()
                )
                .unwrap()
                .unwrap()
                .status,
            200
        );
        assert_eq!(
            runtime.read_snapshot().authority.preference_enabled,
            Some(false)
        );
        assert!(!runtime.native_host().is_started());
        assert!(!p.path().join("computer-use").exists());
    }
    struct Workspaces(PathBuf);
    impl codevalanche_desktop_domain_api::local_host::local_servers::WorkspaceRegistry for Workspaces {
        fn workspace_root(&self, tenant: &str, id: &str) -> Result<PathBuf, String> {
            if tenant == "tenant-fixture" && id == "workspace-fixture" {
                Ok(self.0.clone())
            } else {
                Err("foreign_workspace".into())
            }
        }
    }
    struct Preview;
    impl codevalanche_desktop_domain_api::local_host::local_servers::PreviewPidSource for Preview {
        fn authoritative_preview_pids(&self, _: &str) -> Result<Vec<u64>, String> {
            Ok(vec![u64::from(std::process::id())])
        }
    }
    #[cfg(windows)]
    #[test]
    fn local_servers_combines_real_windows_collectors_and_owned_workspace_launches() {
        use std::sync::Arc;
        let p = profile();
        let workspace = profile();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::create_dir(workspace.path().join(".claude")).unwrap();
        std::fs::write(
            workspace.path().join(".claude/launch.json"),
            serde_json::json!({"configurations":[{"port":port,"name":"Native fixture"}]})
                .to_string(),
        )
        .unwrap();
        let ports = fn7_host::Collaborators {
            local_servers: Some(fn7_host::LocalServersPorts {
                preview_pids: Arc::new(Preview),
                workspaces: Arc::new(Workspaces(workspace.path().into())),
            }),
            ..Default::default()
        };
        let host =
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports)
                .unwrap();
        let mut probe = request("GET", "/api/codevalanche-desktop/local-servers", "");
        probe
            .query
            .push(("workspaceId".into(), "workspace-fixture".into()));
        probe
            .query
            .push(("tenantId".into(), "foreign-tenant".into()));
        let reply = host.router.dispatch(&probe, &context()).unwrap().unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body["launchServers"][0]["port"], port);
        assert_eq!(reply.body["launchServers"][0]["running"], true);
        let mut foreign = context();
        foreign.tenant_id = "foreign-tenant".into();
        let reply = host.router.dispatch(&probe, &foreign).unwrap().unwrap();
        assert_eq!(reply.body["launchServers"], serde_json::json!([]));
    }
    #[derive(Default)]
    struct MemoryPath(std::sync::Mutex<String>);
    impl codevalanche_desktop_host_domain::terminal_installation::UserPath for MemoryPath {
        fn read(&self) -> Result<String, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn compare_exchange(&self, expected: &str, next: &str) -> Result<(), String> {
            let mut value = self.0.lock().unwrap();
            if *value != expected {
                return Err("conflict".into());
            }
            *value = next.into();
            Ok(())
        }
    }
    #[cfg(windows)]
    #[test]
    fn terminal_command_uses_native_receipted_installation_and_current_launch_binding() {
        use std::sync::Arc;
        let p = profile();
        let launcher = p.path().join("fixture-native-launcher.exe");
        std::fs::write(&launcher, b"MZ test fixture; never executed").unwrap();
        std::fs::create_dir(p.path().join("auth")).unwrap();
        std::fs::write(
            p.path().join("auth/terminal-session.json"),
            r#"{"token":"fixture-current-launch"}"#,
        )
        .unwrap();
        let user_path = Arc::new(MemoryPath::default());
        let ports = fn7_host::Collaborators {
            terminal_command: Some(fn7_host::TerminalCommandPorts {
                executable: launcher,
                user_path: user_path.clone(),
            }),
            ..Default::default()
        };
        let mut env = environment(p.path().to_str().unwrap());
        env.insert(
            "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN",
            "fixture-current-launch",
        );
        let host = fn7_host::build_with_collaborators(&env, ports).unwrap();
        let installed = host
            .router
            .dispatch(
                &request(
                    "POST",
                    "/api/codevalanche-desktop/terminal-command",
                    r#"{"action":"install"}"#,
                ),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(installed.status, 200);
        assert_eq!(installed.body["installed"], true);
        let receipt: serde_json::Value = serde_json::from_slice(
            &std::fs::read(p.path().join("terminal-bin/installation.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(receipt["version"], 2);
        assert!(user_path.0.lock().unwrap().contains("terminal-bin"));
        let removed = host
            .router
            .dispatch(
                &request(
                    "POST",
                    "/api/codevalanche-desktop/terminal-command",
                    r#"{"action":"remove"}"#,
                ),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(removed.status, 200);
        assert_eq!(removed.body["installed"], false);
        assert_eq!(*user_path.0.lock().unwrap(), "");
    }
    #[test]
    fn running_release_manifest_is_read_only_as_fallback_metadata() {
        let p = profile();
        let manifest = p.path().join("release.json");
        std::fs::write(&manifest, serde_json::json!({"appName":"Codevalanche","version":"1.2.0","commit":"abcdef123","channel":"stable","generatedAt":"2026-10-29T00:00:00Z","updateSource":"manual-release","releasesUrl":"https://example.invalid/releases","autoUpdateReady":false,"installer":{"fileName":"fixture.exe","path":"https://example.invalid/fixture.exe","sizeBytes":1}}).to_string()).unwrap();
        let mut env = environment(p.path().to_str().unwrap());
        env.insert(
            "CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH",
            manifest.to_str().unwrap(),
        );
        let router = build(&env).unwrap();
        let reply = router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/update/status", ""),
                &context(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(reply.body["status"]["latestVersion"], "1.2.0");
        assert_eq!(
            reply.body["status"]["releasesUrl"],
            "https://example.invalid/releases"
        );
        assert!(!p.path().join("updates").exists());
    }
    #[test]
    fn small_updates_stay_off_unless_the_shell_turns_them_on() {
        let p = profile();
        let mut env = environment(p.path().to_str().unwrap());
        assert!(!fn7_host::Configuration::parse(&env).unwrap().small_updates);
        for (value, on) in [("", false), ("0", false), ("true", false), ("1", true)] {
            env.insert("CODEVALANCHE_DESKTOP_SMALL_UPDATES", value);
            assert_eq!(
                fn7_host::Configuration::parse(&env).unwrap().small_updates,
                on,
                "{value}"
            );
        }
    }
    #[test]
    fn malformed_private_update_configuration_is_refused_before_service_start() {
        let p = profile();
        let mut env = environment(p.path().to_str().unwrap());
        env.insert(
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
            "https://example.invalid/feed.json",
        );
        env.insert("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL", "stable");
        env.insert(
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION",
            "Bearer token\r\nCookie: secret",
        );
        env.insert("CODEVALANCHE_DESKTOP_UPDATE_COHORT", "staged");
        assert!(matches!(
            build(&env),
            Err("fn7_update_authorization_invalid")
        ));
        assert_eq!(std::fs::read_dir(p.path()).unwrap().count(), 0);
    }
    struct UnavailableProjects;
    impl codevalanche_desktop_domain_api::automations::ProjectsAuthority for UnavailableProjects {
        fn resolve(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
            _: &str,
        ) -> codevalanche_desktop_domain_api::automations::Result<
            codevalanche_desktop_domain_api::automations::Workspace,
        > {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_projects_unavailable",
                ),
            )
        }
        fn enumerate(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
        ) -> codevalanche_desktop_domain_api::automations::Result<
            Vec<codevalanche_desktop_domain_api::automations::Workspace>,
        > {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_projects_unavailable",
                ),
            )
        }
    }
    struct UnavailableAgent;
    impl codevalanche_desktop_domain_api::automations::AgentExecution for UnavailableAgent {
        fn start(
            &self,
            _: &codevalanche_desktop_domain_api::automations::ExecutionRequest,
        ) -> codevalanche_desktop_domain_api::automations::Result<
            codevalanche_desktop_domain_api::automations::ExecutionAccepted,
        > {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_agent_unavailable",
                ),
            )
        }
        fn cancel(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
            _: &codevalanche_desktop_domain_api::automations::Workspace,
            _: &serde_json::Value,
        ) -> codevalanche_desktop_domain_api::automations::Result<()> {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_agent_unavailable",
                ),
            )
        }
        fn observe(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
            _: &codevalanche_desktop_domain_api::automations::Workspace,
            _: &codevalanche_automation_delivery::DeliveryLeaseV1,
        ) -> codevalanche_desktop_domain_api::automations::Result<
            codevalanche_desktop_domain_api::automations::ExecutionObservation,
        > {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_agent_unavailable",
                ),
            )
        }
    }
    struct UnavailableBeat;
    impl codevalanche_desktop_domain_api::automations::BeatCollaborator for UnavailableBeat {
        fn housekeeping(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
        ) -> codevalanche_desktop_domain_api::automations::Result<()> {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_conversations_unavailable",
                ),
            )
        }
        fn reconcile_archive(
            &self,
            _: &codevalanche_desktop_domain_api::automations::AdmittedContext,
            _: i64,
        ) -> codevalanche_desktop_domain_api::automations::Result<serde_json::Value> {
            Err(
                codevalanche_desktop_domain_api::automations::DomainError::new(
                    503,
                    "fixture_conversations_unavailable",
                ),
            )
        }
        fn background_health(&self) -> serde_json::Value {
            serde_json::json!({"state":"unavailable"})
        }
    }
    #[test]
    fn automation_refuses_a_live_node_owner_before_opening_its_native_ledger() {
        use std::{sync::Arc, time::Duration};
        let p = profile();
        let ports = fn7_host::Collaborators {
            automations: Some(fn7_host::AutomationPorts {
                projects: Arc::new(UnavailableProjects),
                agent: Arc::new(UnavailableAgent),
                beat: Arc::new(UnavailableBeat),
                scheduler_context: Arc::new(|| {
                    Err(
                        codevalanche_desktop_domain_api::automations::DomainError::new(
                            401,
                            "scheduler_identity_unavailable",
                        ),
                    )
                }),
                interval: Duration::from_secs(60),
                claim_exclusive_writer: Arc::new(|| Err("legacy_automation_writer_active")),
            }),
            ..Default::default()
        };
        assert!(matches!(
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports),
            Err("legacy_automation_writer_active")
        ));
        assert!(!p.path().join("automation-delivery").exists());
        assert!(build(&environment(p.path().to_str().unwrap())).is_ok());
    }
    #[cfg(windows)]
    #[test]
    fn computer_use_reads_the_existing_app_rules_without_creating_a_parallel_store() {
        const TEST: &str =
            "tests::computer_use_reads_the_existing_app_rules_without_creating_a_parallel_store";
        if std::env::var("FN7_CU_RULE_PROCESS").as_deref() != Ok(TEST) {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([TEST, "--exact", "--nocapture", "--test-threads=1"])
                .env("FN7_CU_RULE_PROCESS", TEST)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        use codevalanche_computer_use_host::{
            windows_identity_for_executable, ComputerUseGrantStore, MachineLease, MachineOwner,
        };
        use codevalanche_computer_use_protocol::{
            ApplicationRule, ComputerUseErrorCode, ComputerUseRequest, ComputerUseResponse,
            ControlTier, GrantDecision, GrantScope, RequestEnvelope, PROTOCOL_VERSION,
        };
        use std::sync::Arc;
        let p = profile();
        let state = p.path().join("computer-use");
        std::fs::create_dir(&state).unwrap();
        let rules_path = state.join("app-rules.json");
        let mut rules = ComputerUseGrantStore::empty(rules_path.clone());
        rules
            .upsert(ApplicationRule {
                grant_id: "persisted-refusal".into(),
                identity: windows_identity_for_executable(&std::env::current_exe().unwrap()),
                display_name: "Owned test executable".into(),
                control_tier: ControlTier::Full,
                decision: GrantDecision::Deny,
                scope: GrantScope::Always,
                session_id: None,
                approved_at_ms: 1,
                revoked_at_ms: None,
            })
            .unwrap();
        rules.save().unwrap();
        let previous = std::fs::read(&rules_path).unwrap();
        // Since 4 Nov 2026 the operating system's lease is the owner and
        // `computer-use.lock` is only a note for a person reading it, so a lock
        // file written by hand no longer keeps anyone out. The earlier owner
        // here holds the real lease, as a running host would.
        let earlier = MachineLease::acquire(
            &state,
            MachineOwner {
                pid: std::process::id(),
                process_started_at_ms: 1,
                run_id: "earlier-native-host".into(),
                session_id: "earlier-session".into(),
                nonce: "earlier-nonce".into(),
            },
        )
        .unwrap();
        let note = std::fs::read_to_string(state.join("computer-use.lock")).unwrap();
        let mut document = codevalanche_desktop_domain_api::settings::default_settings();
        document["computerUse"]["enabled"] = serde_json::json!(true);
        std::fs::write(p.path().join("settings.json"), document.to_string()).unwrap();
        let ports = fn7_host::Collaborators {
            settings: Some(settings_ports()),
            computer_use: Some(fn7_host::ComputerUsePorts {
                activity: Arc::new(Activity),
                journal: Arc::new(Journal),
            }),
            ..Default::default()
        };
        let host =
            fn7_host::build_with_collaborators(&environment(p.path().to_str().unwrap()), ports)
                .unwrap();
        let runtime = host.services.computer_use.as_ref().unwrap();
        runtime
            .bind_run_workspace("rules-probe", "workspace-fixture")
            .unwrap();
        let response = runtime.request(RequestEnvelope {
            protocol_version: PROTOCOL_VERSION.into(),
            request_id: "rules-probe".into(),
            run_id: "rules-probe".into(),
            turn_id: "turn".into(),
            request: ComputerUseRequest::ListRules,
        });
        let ComputerUseResponse::Rules { rules } = response.response else {
            panic!("native rule read failed");
        };
        assert!(
            rules
                .iter()
                .any(|rule| rule.grant_id == "persisted-refusal"),
            "persisted policy was not loaded from app-rules.json"
        );
        let lease = MachineLease::acquire(
            &host.services.configuration.computer_use_state_root,
            MachineOwner {
                pid: std::process::id(),
                process_started_at_ms: 2,
                run_id: "new-probe".into(),
                session_id: "new-session".into(),
                nonce: "new-nonce".into(),
            },
        );
        assert_eq!(lease.unwrap_err().code, ComputerUseErrorCode::SessionBusy);
        // The refused owner left the earlier owner's note as it was.
        assert_eq!(
            std::fs::read_to_string(state.join("computer-use.lock")).unwrap(),
            note
        );
        assert_eq!(std::fs::read(&rules_path).unwrap(), previous);
        assert!(!state.join("grants.json").exists());
        assert!(!state.join("leases").exists());
        assert!(
            host.services
                .computer_use
                .as_ref()
                .unwrap()
                .stop_active_session()
                .ok
        );
        drop(earlier);
    }
    struct AutomationRelease(std::sync::mpsc::Sender<()>);
    impl Drop for AutomationRelease {
        fn drop(&mut self) {
            let _ = self.0.send(());
        }
    }
    #[test]
    fn cleanup_constructor_failure_joins_the_automation_worker_before_releasing_ownership() {
        use std::{
            sync::{mpsc, Arc, Condvar, Mutex},
            time::Duration,
        };
        let p = profile();
        let profile_name = p.path().to_str().unwrap().to_owned();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (cleanup_tx, cleanup_rx) = mpsc::channel();
        let (released_tx, released_rx) = mpsc::channel();
        let blocked = Arc::new((Mutex::new(false), Condvar::new()));
        let unblock = blocked.clone();
        let entered = Arc::new(Mutex::new(Some(entered_tx)));
        let constructor = std::thread::spawn(move || {
            let ports = fn7_host::Collaborators {
                automations: Some(fn7_host::AutomationPorts {
                    projects: Arc::new(UnavailableProjects),
                    agent: Arc::new(UnavailableAgent),
                    beat: Arc::new(UnavailableBeat),
                    interval: Duration::from_secs(60),
                    claim_exclusive_writer: Arc::new(move || {
                        Ok(Box::new(AutomationRelease(released_tx.clone())))
                    }),
                    scheduler_context: Arc::new(move || {
                        if let Some(signal) = entered.lock().unwrap().take() {
                            signal.send(()).unwrap();
                        }
                        let (lock, wake) = &*blocked;
                        let _released = wake
                            .wait_while(lock.lock().unwrap(), |released| !*released)
                            .unwrap();
                        Err(
                            codevalanche_desktop_domain_api::automations::DomainError::new(
                                401,
                                "scheduler_identity_unavailable",
                            ),
                        )
                    }),
                }),
                cleanup: Some(fn7_host::CleanupPorts {
                    studio_interactive: Arc::new(|| true),
                    requests_in_flight: Arc::new(|| 0),
                    claim_manual_and_scheduled_owner: Arc::new(move |_| {
                        cleanup_tx.send(()).unwrap();
                        Err("forced_cleanup_claim_failure")
                    }),
                }),
                ..Default::default()
            };
            fn7_host::build_with_collaborators(&environment(&profile_name), ports).map(|_| ())
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        cleanup_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let ownership_released_before_worker_exit =
            released_rx.recv_timeout(Duration::from_millis(100)).is_ok();
        {
            let (lock, wake) = &*unblock;
            *lock.lock().unwrap() = true;
            wake.notify_all();
        }
        assert_eq!(
            constructor.join().unwrap().unwrap_err(),
            "forced_cleanup_claim_failure"
        );
        assert!(
            !ownership_released_before_worker_exit,
            "automation ownership was released while the worker was still executing"
        );
        released_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
}
