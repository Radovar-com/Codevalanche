    struct PersistentGuestVault { inner: Arc<MemoryVault>, path: PathBuf }
    impl PersistentGuestVault {
        fn open(path: PathBuf) -> Arc<Self> {
            let inner = MemoryVault::seeded();
            if path.exists() {
                let data: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                inner.accounts.lock().unwrap().clear();
                for item in data["accounts"].as_array().unwrap() {
                    let reference = item["ref"].as_str().unwrap().to_owned();
                    inner.accounts.lock().unwrap().insert(reference.clone(), StoredCredential {
                        account_ref: reference, refresh_token: item["refresh"].as_str().unwrap().into(),
                        id_token: item["id"].as_str().map(str::to_owned), identity_snapshot: item["snapshot"].clone(),
                        last_online_auth_at: item["last"].as_str().map(str::to_owned),
                    });
                }
                *inner.active.lock().unwrap() = data["active"].as_str().map(str::to_owned);
                *inner.pending.lock().unwrap() = (!data["pending"].is_null()).then(|| PendingSignOut {
                    id_token: data["pending"]["id"].as_str().map(str::to_owned),
                    credential_clear_required: data["pending"]["clear"] == json!(true),
                });
            }
            Arc::new(Self { inner, path })
        }
        fn flush(&self) -> Result<(), String> {
            let pending = self.inner.pending.lock().unwrap().clone();
            let data = json!({
                "accounts": self.inner.accounts.lock().unwrap().values().map(|c| json!({
                    "ref": c.account_ref, "refresh": c.refresh_token, "id": c.id_token,
                    "snapshot": c.identity_snapshot, "last": c.last_online_auth_at,
                })).collect::<Vec<_>>(),
                "active": self.inner.active.lock().unwrap().clone(),
                "pending": pending.map(|p| json!({"id": p.id_token, "clear": p.credential_clear_required})),
            });
            // Staged, then renamed over the old file: #69's child can exit, and its
            // parent can read, while a boot cleanup thread is mid-flush.
            static STAGED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let staged = self.path.with_extension(format!("{}.{}.tmp", std::process::id(),
                STAGED.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
            codevalanche_fs_journal::atomic::write_scratch_file(&staged, data.to_string().as_bytes())
                .and_then(|()| codevalanche_fs_journal::atomic::move_entry(&staged, &self.path))
                .map_err(|_| "fixture_store_unavailable".into())
        }
    }
    impl CredentialVault for PersistentGuestVault {
        fn list(&self) -> Result<Value, String> { self.inner.list() }
        fn load(&self) -> Result<StoredCredential, String> { self.inner.load() }
        fn save(&self, c: &Value) -> Result<(), String> { self.inner.save(c)?; self.flush() }
        fn clear(&self) -> Result<(), String> { self.inner.clear()?; self.flush() }
        fn select(&self, r: &str) -> Result<(), String> { self.inner.select(r)?; self.flush() }
        fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> { self.inner.load_sign_out_pending() }
        fn save_sign_out_pending(&self, p: &PendingSignOut) -> Result<(), String> { self.inner.save_sign_out_pending(p)?; self.flush() }
        fn clear_sign_out_pending(&self) -> Result<(), String> { self.inner.clear_sign_out_pending()?; self.flush() }
    }

    struct LogoutFaultVault {
        inner: Arc<PersistentGuestVault>,
        load_fails: std::sync::atomic::AtomicBool,
        pending_fails: std::sync::atomic::AtomicBool,
        pending_reads: std::sync::atomic::AtomicU32,
        pending_read_failure_from: u32,
    }
    impl CredentialVault for LogoutFaultVault {
        fn list(&self) -> Result<Value, String> { self.inner.list() }
        fn load(&self) -> Result<StoredCredential, String> {
            if self.load_fails.load(std::sync::atomic::Ordering::SeqCst) { return Err("credential_store_unavailable".into()); }
            self.inner.load()
        }
        fn save(&self, c: &Value) -> Result<(), String> { self.inner.save(c) }
        fn clear(&self) -> Result<(), String> { self.inner.clear() }
        fn select(&self, r: &str) -> Result<(), String> { self.inner.select(r) }
        fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> {
            let call = self.pending_reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            if self.pending_read_failure_from > 0 && call >= self.pending_read_failure_from { return Err("credential_store_unavailable".into()); }
            self.inner.load_sign_out_pending()
        }
        fn save_sign_out_pending(&self, p: &PendingSignOut) -> Result<(), String> {
            if self.pending_fails.load(std::sync::atomic::Ordering::SeqCst) { return Err("credential_store_unavailable".into()); }
            self.inner.save_sign_out_pending(p)
        }
        fn clear_sign_out_pending(&self) -> Result<(), String> { self.inner.clear_sign_out_pending() }
    }

    #[test]
    fn guest_logout_followup_preference_failure_still_destroys_the_backend_session() {
        let profile = tempfile::tempdir().unwrap();
        std::fs::create_dir(profile.path().join("account-entry-choice.json")).unwrap();
        let (backend, session, vault) = live_backend();
        *backend.refresh_at.lock().unwrap() = Some(1);
        let backend = Arc::new(backend);
        let mut config = account_auth::AccountAuthConfig::with_backend(backend.clone(), account_auth::null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        let authority = account_auth::AccountAuthAuthorityImpl::new(config);
        assert_eq!(authority.invoke("accountAuth.signOut", &Value::Null)["state"]["errorCode"], json!("sign_out_incomplete"));
        assert!(session.lock().unwrap().is_none(), "failed preference save bypassed backend logout");
        assert!(backend.refresh_at.lock().unwrap().is_none(), "logout kept renewal alive");
        assert!(vault.load().is_err(), "logout did not clear its credential");
        std::fs::remove_dir(profile.path().join("account-entry-choice.json")).unwrap();
        assert_eq!(authority.invoke("accountAuth.skip", &Value::Null)["ok"], json!(true));
        let choice: Value = serde_json::from_slice(&std::fs::read(profile.path().join("account-entry-choice.json")).unwrap()).unwrap();
        assert_eq!(choice["choice"], json!("welcome"), "Guest lost the failed durable logout intent");
    }

    #[test]
    fn guest_logout_followup_vault_failures_still_destroy_session_and_withdraw_renewal() {
        let mut failures = 0;
        for load_fails in [true, false] {
            let checked = std::panic::catch_unwind(|| {
            let profile = tempfile::tempdir().unwrap();
            let (mut backend, session, _) = live_backend();
            let inner = PersistentGuestVault::open(profile.path().join("synthetic-vault.json"));
            inner.flush().unwrap();
            let vault = Arc::new(LogoutFaultVault { inner: inner.clone(), load_fails: std::sync::atomic::AtomicBool::new(load_fails), pending_fails: std::sync::atomic::AtomicBool::new(!load_fails), pending_reads: std::sync::atomic::AtomicU32::new(0), pending_read_failure_from: 0 });
            backend.vault = vault;
            *backend.refresh_at.lock().unwrap() = Some(1);
            assert_eq!(backend.sign_out().unwrap_err(), "sign_out_incomplete");
            assert!(session.lock().unwrap().is_none(), "vault failure bypassed session destruction (load={load_fails})");
            assert!(backend.refresh_at.lock().unwrap().is_none());
            assert_eq!(inner.load().unwrap().account_ref, account_ref('B'), "unrecorded provider credential was lost");
            assert!(inner.load_sign_out_pending().unwrap().is_none());
            });
            if checked.is_err() { failures += 1; }
        }
        assert_eq!(failures, 0, "vault load and pending-write cleanup cases must both pass");
    }

    #[test]
    fn guest_logout_followup_unjournaled_intent_survives_guest_start_switch_and_fresh_boot() {
        const CHILD: &str = "CODEVALANCHE_GUEST_LOGOUT_FOLLOWUP_PROFILE";
        if let Ok(profile) = std::env::var(CHILD) {
            let (mut backend, trace, _) = backend();
            let vault = PersistentGuestVault::open(PathBuf::from(&profile).join("synthetic-vault.json"));
            backend.vault = vault.clone();
            let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
            config.binding.user_data_path = profile;
            let authority = account_auth::AccountAuthAuthorityImpl::new(config);
            authority.restore_at_boot();
            for _ in 0..200 { if vault.load().is_err() { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(vault.load().is_err(), "fresh boot restored an unjournaled signed-out credential");
            assert!(!trace.lock().unwrap().contains(&"refresh"));
            assert!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"].is_null());
            return;
        }
        let mut failures = 0;
        for load_fails in [true, false] {
            for transition in ["guest", "start", "switch"] {
                let checked = std::panic::catch_unwind(|| {
                let profile = tempfile::tempdir().unwrap();
                let (mut backend, session, _) = live_backend();
                let inner = PersistentGuestVault::open(profile.path().join("synthetic-vault.json"));
                inner.flush().unwrap();
                backend.vault = Arc::new(LogoutFaultVault { inner: inner.clone(), load_fails: std::sync::atomic::AtomicBool::new(load_fails), pending_fails: std::sync::atomic::AtomicBool::new(!load_fails), pending_reads: std::sync::atomic::AtomicU32::new(0), pending_read_failure_from: 0 });
                let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
                config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
                let authority = account_auth::AccountAuthAuthorityImpl::new(config);
                assert_eq!(authority.invoke("accountAuth.signOut", &Value::Null)["state"]["errorCode"], json!("sign_out_incomplete"));
                match transition {
                    "guest" => { assert_eq!(authority.invoke("accountAuth.skip", &Value::Null)["ok"], json!(true)); }
                    "start" => { authority.invoke("accountAuth.start", &json!("signin")); }
                    _ => { authority.invoke("accountAuth.switchAccount", &json!({"accountRef": account_ref('A')})); }
                }
                if transition == "start" {
                    for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["phase"] != json!("waiting_browser") { break; } std::thread::sleep(Duration::from_millis(5)); }
                }
                let choice: Value = serde_json::from_slice(&std::fs::read(profile.path().join("account-entry-choice.json")).unwrap()).unwrap();
                let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
                drop(authority);
                let result = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "commands::authorities::account_auth_backend::tests::guest_logout_followup_unjournaled_intent_survives_guest_start_switch_and_fresh_boot", "--nocapture"])
                    .env(CHILD, profile.path()).output().unwrap();
                assert!(result.status.success(), "fresh process failed ({transition}, load={load_fails}, choice={}): {} {}", choice["choice"], String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
                assert_eq!(choice["choice"], json!("welcome"), "{transition} overwrote unjournaled logout (load={load_fails})");
                assert!(session.lock().unwrap().is_none());
                // The successful child has now cleared the active credential.
                assert!(PersistentGuestVault::open(profile.path().join("synthetic-vault.json")).load().is_err());
                if transition != "guest" { assert_eq!(state["errorCode"], json!("sign_out_incomplete")); }
                });
                if checked.is_err() { failures += 1; }
            }
        }
        assert_eq!(failures, 0, "all six failure/transition cases must retain Welcome and pass fresh boot");
    }

    #[test]
    fn guest_logout_followup_guest_fences_resumed_cleanup_before_start_or_switch_admission() {
        for switch in [false, true] {
            let profile = tempfile::tempdir().unwrap();
            std::fs::write(profile.path().join("account-entry-choice.json"), r#"{"version":1,"choice":"welcome"}"#).unwrap();
            let (mut backend, session, vault) = live_backend();
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let completed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let opener_gate = gate.clone(); let opener_entered = entered.clone(); let opener_completed = completed.clone();
            backend.opener = Arc::new(move |_| { opener_entered.store(true, std::sync::atomic::Ordering::SeqCst); drop(opener_gate.lock().unwrap()); opener_completed.store(true, std::sync::atomic::Ordering::SeqCst); Ok(()) });
            let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(config));
            let starting = authority.clone();
            let start = std::thread::spawn(move || if switch { starting.invoke("accountAuth.switchAccount", &json!({"accountRef": account_ref('A')})) }
                else { starting.invoke("accountAuth.start", &json!("signin")) });
            for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
            let cleanup_entered = entered.load(std::sync::atomic::Ordering::SeqCst);
            let guest = authority.invoke("accountAuth.skip", &Value::Null);
            let choice: Value = serde_json::from_slice(&std::fs::read(profile.path().join("account-entry-choice.json")).unwrap()).unwrap();
            drop(held); start.join().unwrap();
            for _ in 0..200 { if completed.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(cleanup_entered, "new account admission did not resume Welcome cleanup (switch={switch})");
            assert_eq!(guest["ok"], json!(true));
            assert_eq!(choice["choice"], json!("welcome"));
            assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["mode"], json!("skip"));
            assert!(session.lock().unwrap().is_none());
            assert!(vault.load().is_err(), "stale account flow selected a credential after Guest");
            assert!(vault.load_sign_out_pending().unwrap().is_some(), "Guest must preserve the canceled provider retry");
        }
    }

    #[test]
    fn guest_logout_followup_pending_read_failure_still_destroys_the_session() {
        for failure_from in [1, 2] {
            let profile = tempfile::tempdir().unwrap();
            let (mut backend, session, _) = live_backend();
            let inner = PersistentGuestVault::open(profile.path().join("synthetic-vault.json"));
            inner.save_sign_out_pending(&PendingSignOut { id_token: Some("id-old".into()), credential_clear_required: true }).unwrap();
            backend.vault = Arc::new(LogoutFaultVault { inner: inner.clone(), load_fails: std::sync::atomic::AtomicBool::new(false), pending_fails: std::sync::atomic::AtomicBool::new(false), pending_reads: std::sync::atomic::AtomicU32::new(0), pending_read_failure_from: failure_from });
            *backend.refresh_at.lock().unwrap() = Some(1);
            assert_eq!(backend.sign_out().unwrap_err(), "sign_out_incomplete");
            assert!(session.lock().unwrap().is_none(), "pending read {failure_from} bypassed session destruction");
            assert!(backend.refresh_at.lock().unwrap().is_none());
            assert!(inner.load_sign_out_pending().unwrap().unwrap().credential_clear_required);
            assert_eq!(inner.load().unwrap().account_ref, account_ref('B'));
        }
    }

    #[test]
    fn guest_repair_69_pending_cleanup_retries_in_a_fresh_process_without_identity_resurrection() {
        const CHILD_PROFILE: &str = "CODEVALANCHE_GUEST_REPAIR_CHILD_PROFILE";
        if let Ok(profile) = std::env::var(CHILD_PROFILE) {
            let (mut backend, trace, _) = backend();
            let vault_path = PathBuf::from(&profile).join("synthetic-vault.json");
            let vault = PersistentGuestVault::open(vault_path.clone());
            backend.vault = vault.clone();
            let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
            config.binding.user_data_path = profile;
            let authority = account_auth::AccountAuthAuthorityImpl::new(config);
            authority.restore_at_boot();
            // The file, not memory: the vault clears memory before it flushes, and
            // returning early would exit this process mid-write.
            let persisted_pending = || PersistentGuestVault::open(vault_path.clone()).load_sign_out_pending().unwrap();
            for _ in 0..200 { if persisted_pending().is_none() { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(persisted_pending().is_none(), "durable Guest suppressed pending cleanup");
            assert!(vault.load().is_err(), "old credential remained active");
            assert!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"].is_null());
            assert!(!trace.lock().unwrap().contains(&"refresh"), "logout resurrected the old identity");
            return;
        }
        for local_clear_fails in [true, false] {
            let profile = tempfile::tempdir().unwrap();
            let (mut backend, _, _) = backend();
            let vault = PersistentGuestVault::open(profile.path().join("synthetic-vault.json"));
            vault.flush().unwrap();
            if local_clear_fails { vault.inner.clear_failures.store(1, std::sync::atomic::Ordering::SeqCst); }
            backend.vault = vault.clone();
            if !local_clear_fails { backend.opener = Arc::new(|_| Err("provider_unavailable".into())); }
            let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            let authority = account_auth::AccountAuthAuthorityImpl::new(config);
            let signed_out = authority.invoke("accountAuth.signOut", &Value::Null);
            assert_eq!(signed_out["state"]["errorCode"], json!("sign_out_incomplete"));
            let pending = vault.load_sign_out_pending().unwrap().unwrap();
            assert_eq!(pending.id_token.as_deref(), Some("id-old"));
            assert_eq!(pending.credential_clear_required, local_clear_fails);
            drop(authority);
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "commands::authorities::account_auth_backend::tests::guest_repair_69_pending_cleanup_retries_in_a_fresh_process_without_identity_resurrection", "--nocapture"])
                .env(CHILD_PROFILE, profile.path()).output().unwrap();
            assert!(result.status.success(), "fresh process failed: {} {}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
            assert!(PersistentGuestVault::open(profile.path().join("synthetic-vault.json")).load_sign_out_pending().unwrap().is_none());
        }
    }

    struct CancelAtSessionBroker { inner: Arc<dyn OidcBrokerClient>, token: CancellationToken }
    impl OidcBrokerClient for CancelAtSessionBroker {
        fn begin(&self, m: &str, r: &str) -> Result<AuthorizationPlan, String> { self.inner.begin(m, r) }
        fn exchange(&self, c: &str, v: &str, r: &str) -> Result<OidcTokens, String> { self.inner.exchange(c, v, r) }
        fn refresh(&self, t: &str) -> Result<OidcTokens, String> { self.inner.refresh(t) }
        fn admit_interactive(&self, t: &str, n: &str) -> Result<Admission, String> { self.inner.admit_interactive(t, n) }
        fn admit_refresh(&self, t: &str, s: &str) -> Result<Admission, String> { self.inner.admit_refresh(t, s) }
        fn establish_session(&self, g: &str) -> Result<(), String> { self.inner.establish_session(g)?; self.token.cancel(); Ok(()) }
        fn destroy_session(&self) -> Result<(), String> { self.inner.destroy_session() }
        fn end_session_url(&self, t: &str) -> Result<Option<String>, String> { self.inner.end_session_url(t) }
    }

    #[test]
    fn guest_repair_70_canceled_commit_keeps_the_previous_saved_credential() {
        let (mut backend, session, vault) = live_backend();
        let previous = vault.load().unwrap();
        let token = CancellationToken::new();
        backend.broker = Arc::new(CancelAtSessionBroker { inner: backend.broker.clone(), token: token.clone() });
        assert_eq!(backend.sign_in("signin", &token, &mut |_| {}).unwrap_err(), "operation_canceled");
        let still_saved = vault.load().expect("canceled account commit deleted previous identity");
        assert_eq!(still_saved.account_ref, previous.account_ref);
        assert_eq!(still_saved.refresh_token, previous.refresh_token);
        assert_eq!(still_saved.identity_snapshot, previous.identity_snapshot);
        assert!(session.lock().unwrap().is_none());
        assert!(vault.load_sign_out_pending().unwrap().is_none());
    }

    #[test]
    fn guest_repair_69_failed_private_logout_withdraws_cookie_but_reports_failure() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0u8; 4096];
            let length = stream.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..length]);
            assert!(request.contains("codevalanche_session=synthetic-old-session"));
            let body = r#"{"ok":false,"reason":"logout_unavailable"}"#;
            write!(stream, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        let jar = Arc::new(SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
        jar.adopt("synthetic-old-session", None);
        let broker = SidecarOidcBrokerClient { sidecar_origin: origin, launch_token: "synthetic-launch".into(),
            admission_secret: "synthetic-admission".into(), session_jar: jar.clone(), timeout: Duration::from_secs(2), renewal_grants: Default::default() };
        assert_eq!(broker.destroy_session().unwrap_err(), "logout_unavailable");
        server.join().unwrap();
        assert!(jar.current(cookies::now_ms()).is_none(), "old private cookie stayed active behind Welcome");
    }

    #[test]
    fn private_logout_fences_native_admission_from_before_its_post_until_the_jar_clears() {
        // Decision D3: Node may revoke in memory and fail its mirror write, so
        // no native route may admit the value while the logout is in flight.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let jar = Arc::new(SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
        jar.adopt("synthetic-old-session", None);
        assert_eq!(jar.native_snapshot(cookies::now_ms()).map(|(_, _, fenced)| fenced), Some(false));
        let observed = jar.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0u8; 4096];
            let length = stream.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..length]);
            assert!(request.contains("/api/codevalanche/auth/logout"));
            assert!(request.contains("codevalanche_session=synthetic-old-session"));
            let in_flight = observed.native_snapshot(cookies::now_ms()).map(|(_, _, fenced)| fenced);
            let body = r#"{"ok":false,"reason":"logout_unavailable"}"#;
            write!(stream, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            in_flight
        });
        let broker = SidecarOidcBrokerClient { sidecar_origin: origin, launch_token: "synthetic-launch".into(),
            admission_secret: "synthetic-admission".into(), session_jar: jar.clone(), timeout: Duration::from_secs(2), renewal_grants: Default::default() };
        assert_eq!(broker.destroy_session().unwrap_err(), "logout_unavailable");
        assert_eq!(server.join().unwrap(), Some(true), "the value Node was revoking stayed admissible");
        assert!(jar.native_snapshot(cookies::now_ms()).is_none());
        // The fence ends with the round trip: a later sign-in is admissible.
        jar.adopt("synthetic-new-session", None);
        assert_eq!(jar.native_snapshot(cookies::now_ms()).map(|(_, _, fenced)| fenced), Some(false));
    }

    #[test]
    fn guest_repair_stale_welcome_write_failure_cannot_admit_a_newer_identity() {
        for switch in [false, true] {
            let profile = tempfile::tempdir().unwrap();
            std::fs::write(profile.path().join("account-entry-choice.json"), r#"{"version":1,"choice":"welcome"}"#).unwrap();
            let (backend, session, vault) = live_backend();
            let mut config = account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            let authority = account_auth::AccountAuthAuthorityImpl::new(config);
            // A directory at the preference path makes replacement fail. The
            // loaded Welcome intent must still guard the credential boundary.
            std::fs::remove_file(profile.path().join("account-entry-choice.json")).unwrap();
            std::fs::create_dir(profile.path().join("account-entry-choice.json")).unwrap();
            let before = vault.load().unwrap();
            if switch { authority.invoke("accountAuth.switchAccount", &json!({"accountRef": account_ref('A')})); }
            else { authority.invoke("accountAuth.start", &json!("signin")); }
            for _ in 0..200 {
                let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
                if state["phase"] == json!("error") || state["phase"] == json!("success") { break; }
                std::thread::sleep(Duration::from_millis(5));
            }
            let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
            assert_eq!(state["phase"], json!("error"), "new account admitted with stale durable logout intent (switch={switch})");
            assert_eq!(state["errorCode"], json!("account_choice_store_unavailable"));
            assert_eq!(vault.load().unwrap().account_ref, before.account_ref);
            assert_eq!(session.lock().unwrap().as_deref(), Some("grant-current"));
            std::fs::remove_dir(profile.path().join("account-entry-choice.json")).unwrap();
            authority.invoke("accountAuth.start", &json!("signin"));
            for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["phase"] == json!("success") { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"], json!("user-Ada"));
            let choice: Value = serde_json::from_slice(&std::fs::read(profile.path().join("account-entry-choice.json")).unwrap()).unwrap();
            assert_eq!(choice["choice"], json!("account"));
        }
    }
