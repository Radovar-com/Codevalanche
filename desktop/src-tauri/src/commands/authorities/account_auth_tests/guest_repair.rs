    // Owner decision 11 Oct 2026 (BUGURI-LIVE #70, #119): Guest is permanent
    // and the same local Guest every boot until an explicit sign-in.
    struct RefusingGuestBackend { restore_gate: Arc<Mutex<()>> }
    impl AccountAuthBackend for RefusingGuestBackend {
        fn capabilities(&self) -> AccountAuthCapabilities {
            AccountAuthCapabilities { accounts: "configured", ..local_capabilities() }
        }
        fn list_accounts(&self) -> Value { json!({"ok": true, "accounts": []}) }
        fn sign_in(&self, _: &str, _: &CancellationToken, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { Err("unsupported".into()) }
        fn sign_out(&self) -> Result<(), String> { Ok(()) }
        fn switch_account(&self, _: &str, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { Err("unsupported".into()) }
        fn continue_as_guest(&self) -> Result<(), String> { Err("sidecar_unreachable".into()) }
        fn restore_session(&self) -> Result<Option<Value>, String> {
            drop(self.restore_gate.lock().unwrap());
            Ok(Some(restored_user()))
        }
    }

    #[test]
    fn guest_repair_71_backend_failure_does_not_persist_guest_and_settles_restore() {
        let profile = tempdir().unwrap();
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let mut config = AccountAuthConfig::with_backend(Arc::new(RefusingGuestBackend { restore_gate: gate.clone() }), null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        save_entry_choice(&config.binding, "account").unwrap();
        let authority = AccountAuthAuthorityImpl::new(config);
        authority.restore_at_boot();
        assert_eq!(authority.read_state()["phase"], json!("restoring"));
        let result = authority.invoke("accountAuth.skip", &Value::Null);
        assert_eq!(result["ok"], json!(false));
        assert_eq!(read_entry_choice(&authority.config.binding), Some("account"), "failed Guest persisted a choice");
        assert_eq!(authority.read_state()["phase"], json!("error"), "canceled restore left a spinner");
        assert!(authority.machine.lock().unwrap().operation.is_none());
        drop(held);
    }

    // Guest is the way in when nothing else works, so a preference file that
    // cannot be written (full disk, locked file) must not close it.
    #[test]
    fn guest_opens_for_this_launch_when_its_choice_cannot_be_saved() {
        let profile = tempdir().unwrap();
        std::fs::create_dir(profile.path().join("account-entry-choice.json")).unwrap();
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let backend = ScriptedRestoreBackend::gated(Ok(Some(restored_user())), gate.clone());
        let mut config = AccountAuthConfig::with_backend(backend, null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        let authority = AccountAuthAuthorityImpl::new(config);
        authority.restore_at_boot();
        assert_eq!(authority.read_state()["phase"], json!("restoring"));
        let answer = authority.invoke("accountAuth.skip", &Value::Null);
        assert_eq!(answer["ok"], json!(true), "Guest was refused");
        assert_eq!(answer["state"]["phase"], json!("success"));
        assert_eq!(answer["state"]["mode"], json!("skip"));
        // Not saved, so not claimed as saved; the launch itself stays Guest.
        assert_eq!(authority.machine.lock().unwrap().entry_choice, None);
        authority.restore_after_backend_restart();
        assert_eq!(authority.read_state()["mode"], json!("skip"), "a restart left the chosen Guest");
        std::fs::remove_dir(profile.path().join("account-entry-choice.json")).unwrap();
        authority.invoke("accountAuth.skip", &Value::Null);
        assert_eq!(read_entry_choice(&authority.config.binding), Some("guest"));
        drop(held);
    }

    #[test]
    fn guest_repair_70_guest_is_permanent_until_explicit_sign_in() {
        let profile = tempdir().unwrap();
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let backend = ScriptedRestoreBackend::gated(Ok(Some(restored_user())), gate.clone());
        let make = || {
            let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            AccountAuthAuthorityImpl::new(config)
        };
        let first = make();
        first.restore_at_boot();
        assert_eq!(first.read_state()["phase"], json!("restoring"));
        assert_eq!(first.invoke("accountAuth.skip", &Value::Null)["state"]["mode"], json!("skip"));
        drop(held);
        for _ in 0..200 { if backend.calls() == 1 { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(first.read_state()["user"].is_null(), "late restore beat Guest");
        assert_eq!(read_entry_choice(&first.config.binding), Some("guest"));
        let inspected = backend.calls();
        for boot in 0..2 {
            let restarted = make();
            restarted.restore_at_boot();
            restarted.restore_after_backend_restart();
            for _ in 0..200 { if restarted.read_state()["phase"] != json!("restoring") { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert_eq!(restarted.read_state()["mode"], json!("skip"), "boot {boot} left the chosen Guest");
            assert!(restarted.read_state()["user"].is_null(), "boot {boot} restored the saved account over Guest");
        }
        assert_eq!(backend.calls(), inspected, "a Guest boot touched the saved credential");
    }

    #[test]
    fn guest_repair_72_sign_out_returns_to_welcome_including_next_instance() {
        let profile = tempdir().unwrap();
        let mut config = AccountAuthConfig::unavailable();
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        let authority = AccountAuthAuthorityImpl::new(config);
        let result = authority.invoke("accountAuth.signOut", &Value::Null);
        assert_eq!(result["state"]["phase"], json!("idle"));
        assert!(result["state"]["mode"].is_null(), "logout silently entered Guest");
        let mut config = AccountAuthConfig::unavailable();
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        assert!(AccountAuthAuthorityImpl::new(config).read_state()["mode"].is_null());
    }

    #[test]
    fn guest_repair_failed_skip_preserves_the_declared_renderer_response_contract() {
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
            Arc::new(RefusingGuestBackend { restore_gate: Arc::new(Mutex::new(())) }), null_state_sink()));
        let result = authority.invoke("accountAuth.skip", &Value::Null);
        assert!(crate::commands::account_auth::validate_response("accountAuth.skip", &result).is_ok(),
            "Guest refusal was rejected by the renderer adapter: {result}");
        assert_eq!(result, json!({"ok": false, "error": "account_auth_skip_unavailable"}));
        assert_eq!(authority.read_state()["phase"], json!("error"));
        assert_eq!(authority.read_state()["errorCode"], json!("sidecar_unreachable"));
    }

    struct LogoutThenInteractiveBackend {
        entered: std::sync::atomic::AtomicBool,
        gate: Arc<Mutex<()>>,
    }
    impl AccountAuthBackend for LogoutThenInteractiveBackend {
        fn capabilities(&self) -> AccountAuthCapabilities { AccountAuthCapabilities { accounts: "configured", ..local_capabilities() } }
        fn list_accounts(&self) -> Value { json!({"ok": true, "accounts": []}) }
        fn sign_out(&self) -> Result<(), String> { Ok(()) }
        fn resume_sign_out(&self, token: &CancellationToken) -> Result<(), String> {
            if token.commit() { Ok(()) } else { Err("operation_canceled".into()) }
        }
        fn sign_in(&self, _: &str, token: &CancellationToken, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
            self.entered.store(true, Ordering::SeqCst);
            drop(self.gate.lock().unwrap());
            if token.is_cancelled() { Err("operation_canceled".into()) } else { Ok(restored_user()) }
        }
        fn switch_account(&self, _: &str, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { Err("unsupported".into()) }
    }

    #[test]
    fn guest_logout_followup_completed_cleanup_does_not_commit_the_new_browser_flow_token() {
        let profile = tempdir().unwrap();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let backend = Arc::new(LogoutThenInteractiveBackend { entered: std::sync::atomic::AtomicBool::new(false), gate: gate.clone() });
        let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        save_entry_choice(&config.binding, "welcome").unwrap();
        let authority = AccountAuthAuthorityImpl::new(config);
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if backend.entered.load(Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(backend.entered.load(Ordering::SeqCst));
        let token = authority.machine.lock().unwrap().operation.as_ref().unwrap().cancellation.clone();
        assert_eq!(authority.invoke("accountAuth.cancel", &Value::Null)["state"]["phase"], json!("idle"));
        assert!(token.is_cancelled(), "resumed cleanup made the later browser flow uncancellable");
        drop(held);
        assert!(authority.read_state()["user"].is_null());
        assert_eq!(read_entry_choice(&authority.config.binding), Some("account"), "completed cleanup must revoke Welcome before a newer account can be admitted");
    }

    struct CommittedCleanupBackend {
        in_cleanup: std::sync::atomic::AtomicBool,
        entered: std::sync::atomic::AtomicBool,
        cleanup_gate: Arc<Mutex<()>>,
        sign_in_gate: Arc<Mutex<()>>,
    }
    impl AccountAuthBackend for CommittedCleanupBackend {
        fn capabilities(&self) -> AccountAuthCapabilities { AccountAuthCapabilities { accounts: "configured", ..local_capabilities() } }
        fn list_accounts(&self) -> Value { json!({"ok": true, "accounts": []}) }
        fn sign_out(&self) -> Result<(), String> { Ok(()) }
        fn resume_sign_out(&self, token: &CancellationToken) -> Result<(), String> {
            let committed = token.commit();
            self.in_cleanup.store(true, Ordering::SeqCst);
            drop(self.cleanup_gate.lock().unwrap());
            if committed { Ok(()) } else { Err("operation_canceled".into()) }
        }
        fn sign_in(&self, _: &str, token: &CancellationToken, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
            self.entered.store(true, Ordering::SeqCst);
            drop(self.sign_in_gate.lock().unwrap());
            if token.is_cancelled() { Err("operation_canceled".into()) } else { Ok(restored_user()) }
        }
        fn switch_account(&self, _: &str, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { Err("unsupported".into()) }
    }

    // Integration review of df62f5dc1 (11 Oct 2026): a Cancel that lands while
    // the resumed cleanup holds the sign-in's committed token used to drop the
    // operation anyway, leaving `waiting_browser` with nothing to settle it.
    // #119 (11 Oct 2026): that Cancel was then ignored and the browser opened
    // anyway. It now shows idle at once and wins before any browser opens.
    #[test]
    fn guest_logout_followup_cancel_during_committed_cleanup_never_strands_the_flow() {
        let profile = tempdir().unwrap();
        let cleanup_gate = Arc::new(Mutex::new(())); let cleanup_held = cleanup_gate.lock().unwrap();
        let sign_in_gate = Arc::new(Mutex::new(())); let sign_in_held = sign_in_gate.lock().unwrap();
        let backend = Arc::new(CommittedCleanupBackend {
            in_cleanup: std::sync::atomic::AtomicBool::new(false),
            entered: std::sync::atomic::AtomicBool::new(false),
            cleanup_gate: cleanup_gate.clone(),
            sign_in_gate: sign_in_gate.clone(),
        });
        let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        save_entry_choice(&config.binding, "welcome").unwrap();
        let authority = AccountAuthAuthorityImpl::new(config);
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if backend.in_cleanup.load(Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(backend.in_cleanup.load(Ordering::SeqCst));
        assert_eq!(authority.invoke("accountAuth.cancel", &Value::Null)["state"]["phase"], json!("idle"), "Cancel during the cleanup was ignored");
        assert!(authority.machine.lock().unwrap().operation.is_some(), "the running cleanup lost its fence");
        drop(cleanup_held);
        for _ in 0..200 { if authority.machine.lock().unwrap().operation.is_none() { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(authority.machine.lock().unwrap().operation.is_none(), "the deferred Cancel stranded the flow");
        std::thread::sleep(Duration::from_millis(50));
        assert!(!backend.entered.load(Ordering::SeqCst), "the browser sign-in started after Cancel");
        assert_eq!(authority.read_state()["phase"], json!("idle"));
        assert_eq!(authority.invoke("accountAuth.cancel", &Value::Null)["state"]["phase"], json!("idle"));
        drop(sign_in_held);
        assert!(authority.read_state()["user"].is_null());
        assert_eq!(read_entry_choice(&authority.config.binding), Some("welcome"), "a cancelled sign-in left Welcome");
    }

    /// The browser finished just as Guest was chosen: the vault now holds the
    /// account, whatever the sign-in's token says (#119, case 2).
    struct SignInRaceBackend { entered: std::sync::atomic::AtomicBool, returned: std::sync::atomic::AtomicBool,
        gate: Arc<Mutex<()>>, restores: std::sync::atomic::AtomicU32 }
    impl AccountAuthBackend for SignInRaceBackend {
        fn capabilities(&self) -> AccountAuthCapabilities { AccountAuthCapabilities { accounts: "configured", ..local_capabilities() } }
        fn list_accounts(&self) -> Value { json!({"ok": true, "accounts": []}) }
        fn sign_out(&self) -> Result<(), String> { Ok(()) }
        fn sign_in(&self, _: &str, _: &CancellationToken, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
            self.entered.store(true, Ordering::SeqCst);
            drop(self.gate.lock().unwrap());
            self.returned.store(true, Ordering::SeqCst);
            Ok(restored_user())
        }
        fn restore_session(&self) -> Result<Option<Value>, String> {
            self.restores.fetch_add(1, Ordering::SeqCst);
            Ok(Some(restored_user()))
        }
        fn switch_account(&self, _: &str, _: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { Err("unsupported".into()) }
    }

    // #119 (2): the Guest button stays enabled during a sign-in, as in the
    // Codex CLI picker. Choosing it cancels the sign-in and holds next boot.
    #[test]
    fn guest_119_guest_chosen_during_sign_in_wins_and_holds_next_boot() {
        let profile = tempdir().unwrap();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let backend = Arc::new(SignInRaceBackend { entered: Default::default(), returned: Default::default(),
            gate: gate.clone(), restores: Default::default() });
        let make = || {
            let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            AccountAuthAuthorityImpl::new(config)
        };
        let first = make();
        first.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if backend.entered.load(Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(backend.entered.load(Ordering::SeqCst));
        assert_eq!(first.invoke("accountAuth.skip", &Value::Null)["state"]["mode"], json!("skip"), "Guest was refused during a sign-in");
        drop(held);
        for _ in 0..200 { if backend.returned.load(Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        std::thread::sleep(Duration::from_millis(50));
        assert!(first.read_state()["user"].is_null(), "the cancelled sign-in replaced Guest");
        assert_eq!(read_entry_choice(&first.config.binding), Some("guest"));
        let restarted = make();
        restarted.restore_at_boot();
        for _ in 0..200 { if restarted.read_state()["phase"] != json!("restoring") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(restarted.read_state()["mode"], json!("skip"));
        assert!(restarted.read_state()["user"].is_null(), "the account came back on the next boot");
        assert_eq!(backend.restores.load(Ordering::SeqCst), 0);
    }

    // B2: Sign out lands on Welcome; Guest chosen there is permanent too.
    #[test]
    fn guest_chosen_after_completed_sign_out_is_permanent() {
        let profile = tempdir().unwrap();
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let make = || {
            let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            AccountAuthAuthorityImpl::new(config)
        };
        let first = make();
        assert!(first.invoke("accountAuth.signOut", &Value::Null)["state"]["mode"].is_null(), "logout skipped Welcome");
        assert_eq!(read_entry_choice(&first.config.binding), Some("welcome"));
        assert_eq!(first.invoke("accountAuth.skip", &Value::Null)["state"]["mode"], json!("skip"));
        assert_eq!(read_entry_choice(&first.config.binding), Some("guest"), "Guest after logout stayed temporary");
        let restarted = make();
        restarted.restore_at_boot();
        assert_eq!(restarted.read_state()["mode"], json!("skip"));
        assert!(restarted.read_state()["user"].is_null());
        assert_eq!(backend.calls(), 0);
    }

    // B2: Guest chosen while the boot's logout cleanup is still running stays
    // Welcome until that cleanup completes, then becomes the permanent Guest.
    #[test]
    fn guest_chosen_during_boot_logout_cleanup_becomes_permanent_once_it_completes() {
        let profile = tempdir().unwrap();
        let cleanup_gate = Arc::new(Mutex::new(())); let cleanup_held = cleanup_gate.lock().unwrap();
        let backend = Arc::new(CommittedCleanupBackend { in_cleanup: Default::default(), entered: Default::default(),
            cleanup_gate: cleanup_gate.clone(), sign_in_gate: Arc::new(Mutex::new(())) });
        let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        save_entry_choice(&config.binding, "welcome").unwrap();
        let authority = AccountAuthAuthorityImpl::new(config);
        authority.restore_at_boot();
        for _ in 0..200 { if backend.in_cleanup.load(Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(backend.in_cleanup.load(Ordering::SeqCst));
        assert_eq!(authority.invoke("accountAuth.skip", &Value::Null)["state"]["mode"], json!("skip"));
        assert_eq!(read_entry_choice(&authority.config.binding), Some("welcome"), "Guest replaced an unfinished logout");
        drop(cleanup_held);
        for _ in 0..200 { if read_entry_choice(&authority.config.binding) == Some("guest") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(read_entry_choice(&authority.config.binding), Some("guest"), "completed logout left Guest temporary");
        assert_eq!(authority.read_state()["mode"], json!("skip"));
    }
