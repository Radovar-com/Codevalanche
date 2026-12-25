    #[test]
    fn explicit_guest_choice_survives_native_restart_without_restoring_the_account() {
        // Owner decision 11 Oct 2026: Guest is permanent until an explicit
        // sign-in; a saved account is kept but not restored over it.
        let profile = tempdir().expect("profile");
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let make_authority = || {
            let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            AccountAuthAuthorityImpl::new(config)
        };
        let first = make_authority();
        assert_eq!(first.invoke("accountAuth.skip", &Value::Null)["ok"], json!(true));
        drop(first);
        let restarted = make_authority();
        restarted.restore_at_boot();
        for _ in 0..200 {
            if restarted.read_state()["phase"] != json!("restoring") { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        restarted.restore_after_backend_restart();
        for _ in 0..200 {
            if restarted.read_state()["phase"] != json!("restoring") { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(restarted.read_state()["phase"], json!("idle"));
        assert_eq!(restarted.read_state()["mode"], json!("skip"), "Guest must be a native profile choice");
        assert_eq!(backend.calls(), 0, "a Guest launch/restart must not restore the saved credential");
        assert!(restarted.read_state()["user"].is_null());
    }

    #[test]
    fn a_backend_restart_cannot_admit_a_restore_while_guest_cleanup_is_in_flight() {
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let mut backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        Arc::get_mut(&mut backend).unwrap().guest_gate = Some(Arc::clone(&gate));
        let authority = Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(backend.clone(), null_state_sink())));
        let choosing = Arc::clone(&authority);
        let guest = std::thread::spawn(move || choosing.invoke("accountAuth.skip", &Value::Null));
        for _ in 0..200 {
            if backend.guest_calls.load(Ordering::SeqCst) == 1 { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(backend.guest_calls.load(Ordering::SeqCst), 1);
        let guest_generation = authority.machine.lock().unwrap().operation.as_ref().map(|operation| operation.generation);
        authority.restore_after_backend_restart();
        let after_restart = authority.machine.lock().unwrap().operation.as_ref().map(|operation| operation.generation);
        drop(held);
        assert_eq!(guest.join().unwrap()["ok"], json!(true));
        assert_eq!(after_restart, guest_generation, "a restart may not admit a new restore after the explicit Guest choice");
        assert_eq!(backend.calls(), 0);
    }

    #[test]
    fn sign_out_returns_to_durable_guest_without_deleting_local_projects() {
        // Historical test identity retained. Owner #72 ruling (11 Oct 2026)
        // requires Welcome after logout; Guest requires its own explicit choice.
        let profile = tempdir().expect("profile");
        let registry = profile.path().join("local-projects.json");
        std::fs::write(&registry, "{\"local-dev\":[\"guest-project\"],\"acct-1\":[\"account-project\"]}").unwrap();
        let before = std::fs::read(&registry).unwrap();
        let mut config = AccountAuthConfig::with_backend(
            ScriptedRestoreBackend::repeating(Ok(Some(restored_user()))), null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        let authority = AccountAuthAuthorityImpl::new(config);
        assert_eq!(authority.invoke("accountAuth.signOut", &Value::Null)["state"]["mode"], Value::Null);
        drop(authority);
        let mut config = AccountAuthConfig::unavailable();
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        assert_eq!(AccountAuthAuthorityImpl::new(config).read_state()["mode"], Value::Null);
        assert_eq!(std::fs::read(&registry).unwrap(), before);
    }

    #[test]
    fn an_incomplete_remote_sign_out_still_keeps_guest_on_the_next_boot() {
        // Historical identity retained under owner #69/#72 ruling: an
        // incomplete logout keeps Welcome, with durable cleanup still owed.
        let profile = tempdir().expect("profile");
        let mut backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        Arc::get_mut(&mut backend).unwrap().sign_out_error = Some("sign_out_incomplete".to_owned());
        let mut config = AccountAuthConfig::with_backend(backend, null_state_sink());
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        let authority = AccountAuthAuthorityImpl::new(config);
        assert_eq!(authority.invoke("accountAuth.signOut", &Value::Null)["state"]["errorCode"], json!("sign_out_incomplete"));
        let mut config = AccountAuthConfig::unavailable();
        config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
        assert_eq!(AccountAuthAuthorityImpl::new(config).read_state()["mode"], Value::Null);
    }

    #[test]
    fn explicit_sign_in_replaces_the_native_guest_choice_for_next_boot_restore() {
        let profile = tempdir().expect("profile");
        let mut backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        Arc::get_mut(&mut backend).unwrap().interactive_user = Some(restored_user());
        let make_authority = || {
            let mut config = AccountAuthConfig::with_backend(backend.clone(), null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            AccountAuthAuthorityImpl::new(config)
        };
        let authority = make_authority();
        authority.invoke("accountAuth.skip", &Value::Null);
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 {
            if authority.read_state()["phase"] == json!("success") { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(authority.read_state()["user"]["userId"], json!("user-1"));
        let restarted = make_authority();
        restarted.restore_at_boot();
        for _ in 0..200 {
            if restarted.read_state()["phase"] == json!("success") { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(restarted.read_state()["user"]["userId"], json!("user-1"));
        assert_eq!(backend.calls(), 1);
    }

    /// Collect the frames a boot restore publishes, waiting for the thread.
    fn frames_after_restore_at_boot(
        backend: Arc<dyn AccountAuthBackend>,
        expected: usize,
    ) -> Vec<Value> {
        frames_after_restore(RestoreTrigger::Boot, backend, expected)
    }

    /// The same, for either trigger.
    ///
    /// Split out so the sidecar-restart path is exercised by the SAME harness as
    /// the boot path rather than by a second one that could drift from it. The
    /// old body is unchanged; only `authority.restore_at_boot()` became a match
    /// on the trigger.
    fn frames_after_restore(
        trigger: RestoreTrigger,
        backend: Arc<dyn AccountAuthBackend>,
        expected: usize,
    ) -> Vec<Value> {
        let published: Arc<RwLock<Vec<Value>>> = Arc::new(RwLock::new(Vec::new()));
        let sink_target = Arc::clone(&published);
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
            backend,
            Arc::new(move |frame| sink_target.write().expect("sink").push(frame)),
        ));
        match trigger {
            RestoreTrigger::Boot => authority.restore_at_boot(),
            RestoreTrigger::BackendRestart => authority.restore_after_backend_restart(),
        }
        // The restore runs off this thread; give it a bounded window to land.
        for _ in 0..200 {
            if published.read().expect("frames").len() >= expected {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(20));
        let frames = published.read().expect("frames").clone();
        drop(authority);
        frames
    }

    /// H95: THE RESTARTED SIDECAR IS HANDED THE SESSION AGAIN.
    ///
    /// A restarted sidecar is a fresh Node process whose session store is empty,
    /// so the cookie the shell still holds names an entry that no longer exists
    /// and every request comes back `401 central-account-session-expired`. The
    /// remedy is the boot's own chain, run again against the process that is
    /// answering now — so the restart path must reach the backend exactly as the
    /// boot did and publish the identity it gets back.
    #[test]
    fn a_sidecar_restart_re_establishes_the_account_session() {
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let frames = frames_after_restore(
            RestoreTrigger::BackendRestart,
            backend.clone() as Arc<dyn AccountAuthBackend>,
            1,
        );
        assert_eq!(
            backend.calls(),
            1,
            "the restarted sidecar was never handed the session chain"
        );
        // ONE frame, and it is the outcome. `restoring` is a promise that an
        // answer is coming, and the restart path is allowed to finish silently
        // when the vault holds nothing — so it publishes what it found and
        // nothing before it. The session store turns this `success` into a
        // re-read for every reader on screen.
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(frames[0]["phase"], json!("success"));
        assert_eq!(frames[0]["mode"], json!("restore"));
        assert_eq!(frames[0]["user"]["userId"], json!("user-1"));
    }

    /// The one arm that behaves differently from the boot.
    ///
    /// At boot, "nothing stored" is news the welcome screen is waiting for and
    /// is published as `idle`. After a sidecar restart the boot already settled
    /// that, and `idle` reaches `announceCodevalancheSessionSignOut` in the
    /// renderer — which would sign a Guest out of a local-owner session the
    /// restart never touched. So the restart path publishes nothing, and the
    /// operation slot is still handed back.
    #[test]
    fn nothing_stored_after_a_sidecar_restart_signs_nobody_out() {
        let backend = ScriptedRestoreBackend::repeating(Ok(None));
        let frames = frames_after_restore(
            RestoreTrigger::BackendRestart,
            backend.clone() as Arc<dyn AccountAuthBackend>,
            1,
        );
        assert_eq!(backend.calls(), 1);
        assert!(frames.is_empty(), "a Guest was signed out by a restart: {frames:?}");

        // The boot keeps saying it, unchanged.
        let boot = ScriptedRestoreBackend::repeating(Ok(None));
        let boot_frames = frames_after_restore_at_boot(boot as Arc<dyn AccountAuthBackend>, 2);
        assert_eq!(
            boot_frames
                .iter()
                .map(|frame| frame["phase"].as_str().unwrap_or_default().to_owned())
                .collect::<Vec<_>>(),
            vec!["restoring".to_owned(), "idle".to_owned()],
        );
    }

    /// The slot the silent arm holds has to come back, or the next restart — and
    /// an interactive sign-in with it — finds an operation already in flight and
    /// returns without doing anything.
    #[test]
    fn a_silent_restart_restore_hands_its_operation_slot_back() {
        let backend = ScriptedRestoreBackend::repeating(Ok(None));
        let published: Arc<RwLock<Vec<Value>>> = Arc::new(RwLock::new(Vec::new()));
        let sink_target = Arc::clone(&published);
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
            backend.clone() as Arc<dyn AccountAuthBackend>,
            Arc::new(move |frame| sink_target.write().expect("sink").push(frame)),
        ));
        for restart in 1..=3u32 {
            authority.restore_after_backend_restart();
            for _ in 0..200 {
                if backend.calls() >= restart {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            backend.calls(),
            3,
            "a later restart found the previous one's operation still held"
        );
        assert!(published.read().expect("frames").is_empty());
    }

    #[test]
    fn a_permanent_restore_failure_is_not_retried() {
        // `exchange_invalid` is a client/protocol answer from the broker, not a
        // network that is not up yet. The owner's 2026-09-09 boots spent 67 s
        // and 75 s asking three times for the same refusal.
        let backend = ScriptedRestoreBackend::repeating(Err("exchange_invalid".to_owned()));
        let (result, attempts) = run_restore_attempts(
            backend.as_ref(),
            &CancellationToken::new(),
            Duration::from_millis(0),
            &mut |_| {},
        );
        assert_eq!(result, Err("exchange_invalid".to_owned()));
        assert_eq!(attempts, 1, "a permanent failure was retried");
        assert_eq!(backend.calls(), 1);
    }

    #[test]
    fn a_transient_restore_failure_is_retried_to_the_attempt_limit() {
        for transient in [
            "account_status_unavailable",
            "sidecar_unreachable",
            "credential_authority_timeout",
            "credential_authority_unavailable",
            "network_error",
            "idp_unavailable",
            "account_store_unavailable",
            "credential_store_unavailable",
        ] {
            let backend = ScriptedRestoreBackend::repeating(Err(transient.to_owned()));
            let (result, attempts) = run_restore_attempts(
                backend.as_ref(),
                &CancellationToken::new(),
                Duration::from_millis(0),
                &mut |_| {},
            );
            assert_eq!(result, Err(transient.to_owned()));
            assert_eq!(attempts, RESTORE_ATTEMPTS, "{transient} was not retried");
            assert_eq!(backend.calls(), RESTORE_ATTEMPTS);
        }
    }

    #[test]
    fn a_transient_restore_failure_that_clears_restores_the_session() {
        let backend = ScriptedRestoreBackend::scripted(
            vec![Err("sidecar_unreachable".to_owned())],
            Ok(Some(restored_user())),
        );
        let (result, attempts) = run_restore_attempts(
            backend.as_ref(),
            &CancellationToken::new(),
            Duration::from_millis(0),
            &mut |_| {},
        );
        assert_eq!(result, Ok(Some(restored_user())));
        assert_eq!(attempts, 2);
    }

    fn phases(frames: &[Value]) -> Vec<&str> {
        frames
            .iter()
            .map(|frame| frame["phase"].as_str().expect("bare state frame"))
            .collect()
    }

    #[test]
    fn a_failed_boot_restore_publishes_a_typed_failure_frame() {
        // Until this existed the final failure published NOTHING: the renderer
        // stayed on the Guest tenant with no signal at all, and the focus
        // refresh could not repair it because no session cookie was ever set.
        let backend = ScriptedRestoreBackend::repeating(Err("exchange_invalid".to_owned()));
        let frames = frames_after_restore_at_boot(backend, 2);
        assert_eq!(phases(&frames), ["restoring", "error"]);
        assert_eq!(frames[1]["mode"], json!("restore"));
        assert_eq!(frames[1]["errorCode"], json!("exchange_invalid"));
        // A failure describes no identity.
        assert_eq!(frames[1]["user"], Value::Null);
        for frame in &frames {
            assert!(crate::commands::account_auth::validate_response(
                "accountAuth.onState",
                frame,
            )
            .is_ok());
        }
    }

    #[test]
    fn a_boot_restore_that_finds_nothing_settles_to_idle() {
        // A fresh install and a signed-out profile are not failures: the
        // welcome screen is already what the renderer shows for `idle`. It is
        // still an ANSWER — the chrome is holding its first paint on the
        // `restoring` frame and has to be told there is nothing coming.
        let backend = ScriptedRestoreBackend::repeating(Ok(None));
        let frames = frames_after_restore_at_boot(backend, 2);
        assert_eq!(phases(&frames), ["restoring", "idle"]);
        assert_eq!(frames[1]["user"], Value::Null);
        assert_eq!(frames[1]["errorCode"], Value::Null);
    }

    fn offline_session() -> RestoredOfflineSession {
        RestoredOfflineSession {
            user: restored_user(),
            grace_until: Some("2026-09-19T00:00:00.000Z".to_owned()),
            last_online_auth_at: "2026-09-12T00:00:00.000Z".to_owned(),
        }
    }

    #[test]
    fn the_stored_identity_is_published_before_the_network_answers() {
        // THE GUEST PAINT, REMOVED. The online chain — refresh, remote
        // admission, session — took 4.5-10.7 s on the owner's twelve measured
        // boots, against a boot gate that gives up at 6 s: the Studio was
        // revealed for the Guest tenant and swapped afterwards. The vault
        // already holds the identity, so a real session is established from it
        // first and published as `success`, with the `offline` record saying it
        // has not been re-verified yet.
        let backend = ScriptedRestoreBackend::staging(offline_session(), Ok(Some(restored_user())));
        let frames = frames_after_restore_at_boot(backend, 3);
        assert_eq!(phases(&frames), ["restoring", "success", "success"]);
        assert_eq!(frames[1]["user"]["tenantId"], json!("acct-1"));
        assert_eq!(frames[1]["offline"]["active"], json!(true));
        assert_eq!(frames[1]["offline"]["graceUntil"], json!("2026-09-19T00:00:00.000Z"));
        // The online frame that follows is the same identity with the offline
        // caveat gone, so nothing about the tenant changes and no reload is
        // provoked between the two.
        assert_eq!(frames[2]["user"]["tenantId"], json!("acct-1"));
        assert_eq!(frames[2]["offline"], Value::Null);
        for frame in &frames {
            assert!(crate::commands::account_auth::validate_response(
                "accountAuth.onState",
                frame,
            )
            .is_ok());
        }
    }

    #[test]
    fn a_transient_renewal_failure_behind_an_offline_session_never_signs_the_user_out() {
        // The user IS signed in — a real session is behind the published frame
        // — and a network that is not answering is exactly what the grace
        // window is for. Publishing the failure frame here would take a
        // working Studio back to the welcome screen because a refresh timed
        // out, which is the shape of every "it logged me out again" report.
        // The session stands, bounded by the operator's grace window, and the
        // wall-clock renewal deadline keeps trying.
        let backend = ScriptedRestoreBackend::staging(
            offline_session(),
            Err("sidecar_unreachable".to_owned()),
        );
        let discards = Arc::clone(&backend.discards);
        let frames = frames_after_restore_at_boot(backend, 2);
        assert_eq!(phases(&frames), ["restoring", "success"]);
        assert_eq!(frames[1]["offline"]["active"], json!(true));
        assert_eq!(frames[1]["errorCode"], Value::Null);
        assert_eq!(discards.load(Ordering::SeqCst), 0, "a transient answer ended the session");
    }

    #[test]
    fn an_unavailable_account_status_preserves_the_staged_identity() {
        let backend = ScriptedRestoreBackend::staging(
            offline_session(),
            Err("account_status_unavailable".to_owned()),
        );
        let discards = Arc::clone(&backend.discards);
        let frames = frames_after_restore_at_boot(backend, 2);
        assert_eq!(phases(&frames), ["restoring", "success"]);
        assert_eq!(frames[1]["user"]["tenantId"], json!("acct-1"));
        assert_eq!(frames[1]["offline"]["active"], json!(true));
        assert_eq!(discards.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn discovery_outage_keeps_the_offline_identity_after_boot_settles() {
        let backend = ScriptedRestoreBackend::staging(
            offline_session(),
            Err("discovery_unavailable".to_owned()),
        );
        let (published, frames) = std::sync::mpsc::channel();
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
            backend.clone(),
            Arc::new(move |frame| {
                let _ = published.send(frame);
            }),
        ));
        authority.restore_at_boot();

        // Offline success is provisional. The transient decision clears the operation
        // without publishing another frame. Only the worker and its drain keep the
        // publisher alive after we release the authority and retain its machine.
        let deadline = Instant::now() + RESTORE_RETRY_PAUSE * (RESTORE_ATTEMPTS - 1)
            + Duration::from_secs(10);
        let machine = Arc::clone(&authority.machine);
        drop(authority);
        loop {
            assert!(Instant::now() < deadline, "boot restore did not settle");
            let remaining = deadline.saturating_duration_since(Instant::now());
            match frames.recv_timeout(remaining) {
                Ok(_) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("boot restore did not settle"),
            }
        }
        let machine = machine.lock().unwrap();
        assert!(machine.operation.is_none(), "boot restore did not settle");
        let state = machine.state.clone();
        assert_eq!(state["phase"], json!("success"), "{state}");
        assert_eq!(state["user"]["tenantId"], json!("acct-1"));
        assert_eq!(state["offline"]["active"], json!(true));
        assert_eq!(state["offline"]["graceUntil"], json!("2026-09-19T00:00:00.000Z"));
        assert_eq!(backend.discards.load(Ordering::SeqCst), 0);
        assert_eq!(backend.calls(), RESTORE_ATTEMPTS);
    }

    #[test]
    fn a_definitive_answer_ends_the_offline_session_and_says_why() {
        // OFFLINE GRACE IS FOR A NETWORK THAT IS AWAY, NOT FOR AN ANSWER.
        // Every permanent class — the identity provider refusing the grant,
        // a subject that does not match, an email that is no longer verified —
        // is the account service SAYING something about this credential, and no
        // amount of grace may outlive it. The session established from the
        // snapshot is destroyed and the typed failure frame goes out exactly as
        // it did before the offline stage existed.
        for permanent in ["exchange_invalid", "invalid_grant", "offline_snapshot_invalid"] {
            let backend =
                ScriptedRestoreBackend::staging(offline_session(), Err(permanent.to_owned()));
            let discards = Arc::clone(&backend.discards);
            let frames = frames_after_restore_at_boot(backend, 3);
            assert_eq!(phases(&frames), ["restoring", "success", "error"], "{permanent}");
            assert_eq!(frames[2]["mode"], json!("restore"));
            assert_eq!(frames[2]["errorCode"], json!(permanent));
            assert_eq!(frames[2]["user"], Value::Null);
            assert_eq!(frames[2]["offline"], Value::Null);
            assert_eq!(
                discards.load(Ordering::SeqCst),
                1,
                "{permanent} left the offline session established behind the welcome screen",
            );
            for frame in &frames {
                assert!(crate::commands::account_auth::validate_response(
                    "accountAuth.onState",
                    frame,
                )
                .is_ok());
            }
        }
    }

    #[test]
    fn a_restored_boot_publishes_the_identity_it_restored() {
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let frames = frames_after_restore_at_boot(backend, 2);
        assert_eq!(phases(&frames), ["restoring", "success"]);
        assert_eq!(frames[1]["mode"], json!("restore"));
        assert_eq!(frames[1]["user"]["tenantId"], json!("acct-1"));
    }

    #[test]
    fn a_restore_in_flight_is_readable_from_the_state_the_renderer_mounts_against() {
        // THE BOOT RACE. `restore_at_boot` is fired before the window navigates
        // to /studio, so the chrome can mount AFTER the first frame was
        // published and miss it entirely. Measured on the reference system: the
        // Studio finished loading at +839 ms and the account landed at
        // +4 530 ms, 3 691 ms of composer painted for the Guest tenant. The
        // in-flight phase is therefore written to the state `getState` reads,
        // not only pushed down the subscription.
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().expect("hold the restore");
        let published: Arc<RwLock<Vec<Value>>> = Arc::new(RwLock::new(Vec::new()));
        let sink_target = Arc::clone(&published);
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
            ScriptedRestoreBackend::gated(Ok(Some(restored_user())), Arc::clone(&gate)),
            Arc::new(move |frame| sink_target.write().expect("sink").push(frame)),
        ));
        authority.restore_at_boot();

        let in_flight = authority.invoke("accountAuth.getState", &Value::Null);
        assert_eq!(in_flight["state"]["phase"], json!("restoring"));
        assert_eq!(in_flight["state"]["mode"], json!("restore"));
        assert_eq!(in_flight["state"]["user"], Value::Null);
        assert!(
            crate::commands::account_auth::validate_response("accountAuth.getState", &in_flight)
                .is_ok()
        );

        drop(held);
        for _ in 0..200 {
            if authority.invoke("accountAuth.getState", &Value::Null)["state"]["phase"]
                == json!("success")
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            phases(&published.read().expect("frames").clone()),
            ["restoring", "success"],
        );
    }

    /// LIVE. Runs the real credential authority's `list` operation.
    ///
    /// Read-only: `list` returns account metadata and never a token, which is
    /// asserted against the raw response as well as the projection. The binding
    /// points at a disposable user-data directory, so this reads an empty store
    /// rather than the owner's real one.
    ///
    /// Point `CODEVALANCHE_ACCOUNT_AUTHORITY_EXE` at the staged binary.
    #[test]
    fn the_real_authority_lists_accounts_without_returning_a_token() {
        let Ok(exe) = std::env::var("CODEVALANCHE_ACCOUNT_AUTHORITY_EXE") else {
            return;
        };
        let executable = PathBuf::from(exe);
        // Admission runs against the SHIPPED manifest: this proves the real
        // package hashes to what it declares.
        let admission = admit(&executable).expect("the shipped authority must admit");
        assert_eq!(admission.exe_sha256.len(), 64);

        let directory = tempdir().expect("tempdir");
        let binding = AuthorityBinding {
            user_data_path: directory.path().to_string_lossy().into_owned(),
            install_id: "install_probe".to_owned(),
            issuer: "https://accounts.example.invalid".to_owned(),
            client_id: "codevalanche-desktop".to_owned(),
            application_name: "Codevalanche".to_owned(),
        };
        let response =
            invoke_authority(&admission, &binding, "list").expect("the authority answered");
        assert!(response.get("ok").is_some_and(Value::is_boolean));

        // Nothing token-shaped in the RAW answer, let alone the projection.
        let raw = response.to_string();
        for forbidden in ["accessToken", "refreshToken", "idToken"] {
            assert!(!raw.contains(forbidden), "{forbidden} in a list response");
        }
        let projected = project_account_list(&response);
        // A disposable profile has no accounts; either shape is a valid answer,
        // and neither may carry an account this test did not create.
        assert_eq!(projected["accounts"], json!([]));
    }

    #[test]
    fn cancelling_an_additional_login_keeps_its_interactive_mode_on_the_wire() {
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(backend, null_state_sink()));
        for mode in ["signin", "signup", "google", "apple", "github"] {
            let token = CancellationToken::new();
            {
                let mut machine = authority.machine.lock().unwrap();
                machine.state = state_value("waiting_browser", Some(mode), None, Value::Null, &authority.capabilities);
                machine.operation = Some(Operation { generation: 1, kind: OperationKind::Interactive, cancellation: token.clone() });
            }
            let frame = authority.invoke("accountAuth.cancel", &Value::Null);
            assert!(token.is_cancelled());
            assert_eq!(frame["state"]["phase"], json!("idle"));
            assert_eq!(frame["state"]["mode"], json!(mode), "Cancel must not impersonate logout");
            assert!(crate::commands::account_auth::validate_response("accountAuth.cancel", &frame).is_ok());
        }
        let logout = authority.invoke("accountAuth.signOut", &Value::Null);
        assert_eq!(logout["state"]["mode"], Value::Null);
    }

    #[test]
    fn overlapping_cancel_never_relabels_a_real_logout_as_interactive_idle() {
        let backend = ScriptedRestoreBackend::repeating(Ok(Some(restored_user())));
        let authority = Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(backend, null_state_sink())));
        for attempt in 0..2_000 {
            {
                let mut machine = authority.machine.lock().unwrap();
                machine.state = state_value("waiting_browser", Some("signin"), None, Value::Null, &authority.capabilities);
                machine.entry_choice = Some("account");
                machine.operation = Some(Operation { generation: 1, kind: OperationKind::Interactive, cancellation: CancellationToken::new() });
            }
            let start = Arc::new(std::sync::Barrier::new(2));
            std::thread::scope(|scope| {
                let cancel_start = Arc::clone(&start);
                let cancel_authority = Arc::clone(&authority);
                scope.spawn(move || { cancel_start.wait(); cancel_authority.invoke("accountAuth.cancel", &Value::Null); });
                start.wait();
                authority.invoke("accountAuth.signOut", &Value::Null);
            });
            assert_eq!(authority.read_state()["mode"], Value::Null, "Cancel hid logout on overlap {attempt}");
        }
    }

    // Maintainer, 22 Dec 2026: after the last click in the browser the app comes
    // forward by itself; nothing else may take the screen.
    #[test]
    fn only_a_finished_browser_sign_in_brings_the_app_forward() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (sunk, raised) = (Arc::clone(&seen), Arc::clone(&seen));
        let sink = raising_state_sink(
            Arc::new(move |_| sunk.lock().unwrap().push("frame")),
            Arc::new(move || raised.lock().unwrap().push("raise")),
        );
        let frame = |phase: &str, mode: Option<&str>, code: Option<&str>| {
            json!({ "phase": phase, "mode": mode, "errorCode": code })
        };
        for mode in ["signin", "signup", "google", "apple", "github"] {
            sink(frame("success", Some(mode), None));
            // The state is delivered first, so the window appears signed in.
            assert_eq!(std::mem::take(&mut *seen.lock().unwrap()), ["frame", "raise"], "{mode}");
        }
        sink(frame("error", Some("signin"), Some("exchange_invalid")));
        assert_eq!(std::mem::take(&mut *seen.lock().unwrap()), ["frame", "raise"]);
        for quiet in [
            frame("success", Some("restore"), None),
            frame("success", Some("skip"), None),
            frame("error", Some("restore"), Some("idp_unavailable")),
            frame("error", Some("signin"), Some("timeout")),
            frame("waiting_browser", Some("signin"), None),
            frame("admitting", Some("signin"), None),
            frame("idle", Some("signin"), None),
            frame("idle", None, None),
        ] {
            sink(quiet.clone());
            assert_eq!(std::mem::take(&mut *seen.lock().unwrap()), ["frame"], "{quiet}");
        }
    }
