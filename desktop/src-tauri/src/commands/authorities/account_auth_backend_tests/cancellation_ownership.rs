    #[test]
    fn delayed_guest_or_sign_out_cleanup_cannot_clear_a_newer_committed_account() {
        for (guest, switch) in [(true, false), (false, false), (true, true), (false, true)] {
            let (mut backend, trace, _) = backend();
            let session = Arc::new(Mutex::new(None));
            backend.broker = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
            let vault = MemoryVault::seeded(); backend.vault = vault.clone();
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let wrapper = Arc::new(CleanupGateBackend { inner: Arc::new(backend), gate: gate.clone(), entered: entered.clone(), guest, discard: false });
            let profile = tempfile::tempdir().unwrap();
            let mut config = account_auth::AccountAuthConfig::with_backend(wrapper, account_auth::null_state_sink());
            config.binding.user_data_path = profile.path().to_string_lossy().into_owned();
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(config));
            let cleaning = authority.clone();
            let cleanup = std::thread::spawn(move || cleaning.invoke(if guest { "accountAuth.skip" } else { "accountAuth.signOut" }, &Value::Null));
            for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
            if switch { authority.invoke("accountAuth.switchAccount", &json!({"accountRef": account_ref('A')})); }
            else { authority.invoke("accountAuth.start", &json!("signin")); }
            for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"] == json!("user-Ada") { break; } std::thread::sleep(Duration::from_millis(5)); }
            let expected_session = if switch { "grant-rotated-1" } else { "grant-private" };
            assert_eq!(session.lock().unwrap().as_deref(), Some(expected_session));
            assert_eq!(vault.load().unwrap().account_ref, account_ref('A'));
            drop(held); cleanup.join().unwrap();
            assert_eq!(session.lock().unwrap().as_deref(), Some(expected_session), "stale cleanup destroyed the new session (Guest={guest}, switch={switch})");
            assert_eq!(vault.load().unwrap().account_ref, account_ref('A'));
            assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"], json!("user-Ada"));
            let preference: Value = serde_json::from_slice(&std::fs::read(profile.path().join("account-entry-choice.json")).unwrap()).unwrap();
            assert_eq!(preference["choice"], json!("account"));
        }
    }

    #[test]
    fn every_pending_sign_out_retry_path_keeps_guest_responsive_and_preserves_retry_ownership() {
        for path in ["signin", "restore", "periodic", "switch"] {
            let (mut backend, trace, _) = backend();
            let session = Arc::new(Mutex::new(Some("grant-current".into())));
            let inner = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
            backend.broker = Arc::new(EndSessionGateBroker { inner, gate: gate.clone(), entered: entered.clone(), calls: std::sync::atomic::AtomicU32::new(0), hold_every: true });
            let vault = MemoryVault::seeded();
            *vault.pending.lock().unwrap() = Some(PendingSignOut { id_token: Some("id-old".into()), credential_clear_required: true });
            backend.vault = vault.clone();
            *backend.refresh_at.lock().unwrap() = Some(1);
            let backend = Arc::new(backend); let retrying = backend.clone();
            let retry = std::thread::spawn(move || match path {
                "signin" => { let _ = retrying.sign_in("signin", &CancellationToken::new(), &mut |_| {}); },
                "restore" => { let _ = retrying.restore_session(); },
                "periodic" => { retrying.renew_if_due(unix_now_ms()); },
                "switch" => { let _ = retrying.switch_account(&account_ref('A'), &mut |_| {}); },
                _ => unreachable!(),
            });
            for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(entered.load(std::sync::atomic::Ordering::SeqCst), "{path} did not reach pending remote completion");
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(backend.clone(), account_auth::null_state_sink())));
            let choosing = authority.clone(); let (sender, receiver) = std::sync::mpsc::channel();
            let guest = std::thread::spawn(move || sender.send(choosing.invoke("accountAuth.skip", &Value::Null)).unwrap());
            let immediate = receiver.recv_timeout(Duration::from_millis(250));
            drop(held); guest.join().unwrap(); retry.join().unwrap();
            assert!(immediate.is_ok(), "Guest waited for pending retry via {path}");
            assert_eq!(immediate.unwrap()["ok"], json!(true));
            assert!(session.lock().unwrap().is_none(), "late retry activated an account via {path}");
            assert!(vault.load().is_err(), "pending logout must not recreate its cleared credential");
            let pending = vault.pending.lock().unwrap();
            let pending = pending.as_ref().expect("withdrawn completion must keep the retry record");
            assert_eq!(pending.id_token.as_deref(), Some("id-old"));
            assert!(!pending.credential_clear_required, "completed local clear was not checkpointed via {path}");
        }
    }

    #[test]
    fn held_old_publications_cannot_leave_subscribers_on_an_identity_older_than_get_state() {
        for (old_mode, new_mode) in [("skip", "signin"), ("restore", "skip"), ("signin", "skip"), ("signin", "switch")] {
            let (mut backend, trace, _) = backend();
            let session = Arc::new(Mutex::new(Some("grant-current".into())));
            backend.broker = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
            let vault = MemoryVault::seeded(); backend.vault = vault.clone();
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
            let sink_gate = gate.clone(); let sink_entered = entered.clone(); let sink_frames = frames.clone();
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(Arc::new(backend), Arc::new(move |frame| {
                if frame["phase"] == json!("success") && frame["mode"] == json!(old_mode) && frame["offline"].is_null()
                    && !sink_entered.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    drop(sink_gate.lock().unwrap());
                }
                sink_frames.lock().unwrap().push(frame);
            }))));
            let starting = authority.clone();
            let old = std::thread::spawn(move || match old_mode {
                "skip" => { starting.invoke("accountAuth.skip", &Value::Null); },
                "restore" => starting.restore_at_boot(),
                "signin" => { starting.invoke("accountAuth.start", &json!("signin")); },
                _ => unreachable!(),
            });
            for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
            match new_mode {
                "skip" => { authority.invoke("accountAuth.skip", &Value::Null); },
                "signin" => { authority.invoke("accountAuth.start", &json!("signin")); },
                "switch" => { authority.invoke("accountAuth.switchAccount", &json!({"accountRef": account_ref('B')})); },
                _ => unreachable!(),
            }
            for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["mode"] == json!(new_mode)
                && authority.invoke("accountAuth.getState", &Value::Null)["state"]["phase"] == json!("success") { break; } std::thread::sleep(Duration::from_millis(5)); }
            let current = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
            assert_eq!(current["phase"], json!("success")); assert_eq!(current["mode"], json!(new_mode));
            drop(held); old.join().unwrap();
            std::thread::sleep(Duration::from_millis(30));
            assert_eq!(frames.lock().unwrap().last(), Some(&current), "{old_mode} publication arrived after {new_mode}");
            if new_mode == "skip" { assert!(session.lock().unwrap().is_none()); }
            else { assert!(session.lock().unwrap().is_some()); assert!(vault.load().is_ok()); }
        }
    }

    #[test]
    fn a_pending_browser_dispatch_keeps_guest_responsive_and_checkpoints_local_cleanup() {
        let (mut backend, session, vault) = live_backend();
        *vault.pending.lock().unwrap() = Some(PendingSignOut { id_token: Some("id-old".into()), credential_clear_required: true });
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let opener_gate = gate.clone(); let opener_entered = entered.clone();
        backend.opener = Arc::new(move |_| { opener_entered.store(true, std::sync::atomic::Ordering::SeqCst); drop(opener_gate.lock().unwrap()); Ok(()) });
        let backend = Arc::new(backend); let signing_in = backend.clone();
        let retry = std::thread::spawn(move || signing_in.sign_in("signin", &CancellationToken::new(), &mut |_| {}));
        for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(backend, account_auth::null_state_sink())));
        let choosing = authority.clone(); let (sender, receiver) = std::sync::mpsc::channel();
        let guest = std::thread::spawn(move || sender.send(choosing.invoke("accountAuth.skip", &Value::Null)).unwrap());
        let immediate = receiver.recv_timeout(Duration::from_millis(250));
        drop(held); guest.join().unwrap();
        assert_eq!(retry.join().unwrap().unwrap_err(), "operation_canceled");
        assert!(immediate.is_ok(), "Guest waited for the already dispatched browser completion");
        assert_eq!(immediate.unwrap()["ok"], json!(true));
        assert!(session.lock().unwrap().is_none());
        assert!(!vault.pending.lock().unwrap().as_ref().unwrap().credential_clear_required);
    }

    #[test]
    fn external_pending_completion_cannot_clear_a_replaced_retry_record() {
        let (mut backend, _, vault) = live_backend();
        *vault.pending.lock().unwrap() = Some(PendingSignOut { id_token: Some("id-old".into()), credential_clear_required: true });
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        backend.broker = Arc::new(EndSessionGateBroker { inner: backend.broker.clone(), gate: gate.clone(), entered: entered.clone(), calls: std::sync::atomic::AtomicU32::new(0), hold_every: true });
        let backend = Arc::new(backend); let signing_in = backend.clone();
        let retry = std::thread::spawn(move || signing_in.sign_in("signin", &CancellationToken::new(), &mut |_| {}));
        for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        let replacement = PendingSignOut { id_token: Some("id-replacement".into()), credential_clear_required: false };
        vault.save_sign_out_pending(&replacement).unwrap();
        drop(held);
        assert_eq!(retry.join().unwrap().unwrap_err(), "operation_canceled");
        assert_eq!(vault.load_sign_out_pending().unwrap(), Some(replacement));
    }

    #[test]
    fn publication_drops_queued_frames_from_an_operation_withdrawn_by_guest() {
        let (backend, session, _) = live_backend();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink_gate = gate.clone(); let sink_entered = entered.clone(); let sink_frames = frames.clone();
        let authority = account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(Arc::new(backend), Arc::new(move |frame| {
            if frame["phase"] == json!("waiting_browser") { sink_entered.store(true, std::sync::atomic::Ordering::SeqCst); drop(sink_gate.lock().unwrap()); }
            sink_frames.lock().unwrap().push(frame);
        })));
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst)
            && authority.invoke("accountAuth.getState", &Value::Null)["state"]["phase"] == json!("success") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"], json!("user-Ada"));
        let guest = authority.invoke("accountAuth.skip", &Value::Null)["state"].clone();
        drop(held);
        for _ in 0..200 { if frames.lock().unwrap().last() == Some(&guest) { break; } std::thread::sleep(Duration::from_millis(5)); }
        let frames = frames.lock().unwrap();
        assert_eq!(frames.len(), 2, "withdrawn queued sign-in frames crossed the publication fence");
        assert_eq!(frames[0]["phase"], json!("waiting_browser"));
        assert_eq!(frames[1], guest);
        assert!(session.lock().unwrap().is_none());
    }

    #[test]
    fn state_sink_can_read_authority_and_choose_guest_reentrantly() {
        let (backend, session, _) = live_backend();
        let holder = Arc::new(Mutex::new(None::<std::sync::Weak<account_auth::AccountAuthAuthorityImpl>>));
        let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let chosen = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sink_holder = holder.clone(); let sink_frames = frames.clone(); let sink_chosen = chosen.clone();
        let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(Arc::new(backend), Arc::new(move |frame| {
            sink_frames.lock().unwrap().push(frame.clone());
            let authority = sink_holder.lock().unwrap().as_ref().and_then(std::sync::Weak::upgrade).unwrap();
            let read = authority.invoke("accountAuth.getState", &Value::Null);
            assert_eq!(read["state"].as_object().unwrap().len(), 6);
            if frame["phase"] == json!("success") && !frame["user"].is_null() && !sink_chosen.swap(true, std::sync::atomic::Ordering::SeqCst) {
                assert_eq!(authority.invoke("accountAuth.skip", &Value::Null)["ok"], json!(true));
            }
        }))));
        *holder.lock().unwrap() = Some(Arc::downgrade(&authority));
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if frames.lock().unwrap().last().is_some_and(|frame| frame["mode"] == json!("skip")) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(chosen.load(std::sync::atomic::Ordering::SeqCst));
        let current = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
        assert_eq!(current["mode"], json!("skip"));
        assert_eq!(frames.lock().unwrap().last(), Some(&current));
        assert!(session.lock().unwrap().is_none());
    }

    #[test]
    fn guest_and_new_sign_in_do_not_wait_for_old_remote_sign_out_completion() {
        let (mut backend, trace, _) = backend();
        let session = Arc::new(Mutex::new(Some("grant-current".into())));
        let inner = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        backend.broker = Arc::new(EndSessionGateBroker { inner, gate: gate.clone(), entered: entered.clone(), calls: std::sync::atomic::AtomicU32::new(0), hold_every: false });
        let vault = MemoryVault::seeded(); backend.vault = vault.clone();
        let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(Arc::new(backend), account_auth::null_state_sink())));
        let signing_out = authority.clone();
        let logout = std::thread::spawn(move || signing_out.invoke("accountAuth.signOut", &Value::Null));
        for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        let choosing = authority.clone(); let (sender, receiver) = std::sync::mpsc::channel();
        let guest = std::thread::spawn(move || sender.send(choosing.invoke("accountAuth.skip", &Value::Null)).unwrap());
        let immediate = receiver.recv_timeout(Duration::from_millis(250));
        if immediate.is_err() {
            drop(held); guest.join().unwrap(); logout.join().unwrap();
            panic!("Guest waited for remote end-session lookup");
        }
        assert_eq!(immediate.unwrap()["ok"], json!(true));
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"] == json!("user-Ada") { break; } std::thread::sleep(Duration::from_millis(5)); }
        let before = session.lock().unwrap().clone();
        drop(held); guest.join().unwrap(); logout.join().unwrap();
        assert_eq!(before.as_deref(), Some("grant-private"));
        assert_eq!(*session.lock().unwrap(), before);
        assert_eq!(vault.load().unwrap().account_ref, account_ref('A'));
        assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"], json!("user-Ada"));
    }

    #[test]
    fn periodic_renewal_cannot_block_guest_or_reactivate_the_withdrawn_account() {
        for pause_admission in [false, true] {
            let (mut backend, trace, _) = backend();
            let session = Arc::new(Mutex::new(Some("grant-current".into())));
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: (!pause_admission).then(|| gate.clone()),
                admission_gate: pause_admission.then(|| gate.clone()), session: Some(session.clone()) });
            let vault = MemoryVault::seeded(); backend.vault = vault.clone();
            *backend.refresh_at.lock().unwrap() = Some(1);
            let backend = Arc::new(backend); let renewing = backend.clone();
            let renewal = std::thread::spawn(move || renewing.renew_if_due(unix_now_ms()));
            let waiting_on = if pause_admission { "admit-refresh" } else { "refresh" };
            for _ in 0..200 { if trace.lock().unwrap().contains(&waiting_on) { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(trace.lock().unwrap().contains(&waiting_on));
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(backend.clone(), account_auth::null_state_sink())));
            let choosing = authority.clone(); let (sender, receiver) = std::sync::mpsc::channel();
            let guest = std::thread::spawn(move || sender.send(choosing.invoke("accountAuth.skip", &Value::Null)).unwrap());
            let immediate = receiver.recv_timeout(Duration::from_millis(250));
            drop(held); guest.join().unwrap(); renewal.join().unwrap();
            assert!(immediate.is_ok(), "Guest waited for periodic {waiting_on}");
            assert_eq!(immediate.unwrap()["ok"], json!(true));
            assert!(session.lock().unwrap().is_none(), "renewal reactivated the old session after Guest");
            assert_eq!(vault.load().unwrap().refresh_token, "refresh-rotated");
            assert!(backend.refresh_at.lock().unwrap().is_none());
        }
    }

    #[test]
    fn delayed_definitive_restore_cleanup_cannot_discard_a_new_account_session() {
        let (mut backend, trace, _) = backend();
        let session = Arc::new(Mutex::new(None));
        backend.broker = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: Some("account_suspended"), refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
        let vault = MemoryVault::seeded(); backend.vault = vault.clone();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let wrapper = Arc::new(CleanupGateBackend { inner: Arc::new(backend), gate: gate.clone(), entered: entered.clone(), guest: false, discard: true });
        let authority = account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(wrapper, account_auth::null_state_sink()));
        authority.restore_at_boot();
        for _ in 0..200 { if entered.load(std::sync::atomic::Ordering::SeqCst) { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        authority.invoke("accountAuth.start", &json!("signin"));
        for _ in 0..200 { if authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"] == json!("user-Ada") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert_eq!(session.lock().unwrap().as_deref(), Some("grant-private"));
        drop(held);
        // The authority restore is detached; give its paused local cleanup a
        // bounded opportunity to return before observing the newer session.
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(session.lock().unwrap().as_deref(), Some("grant-private"));
        assert_eq!(vault.load().unwrap().account_ref, account_ref('A'));
    }

    #[test]
    fn delayed_periodic_admission_cannot_replace_same_or_other_account_switch_ownership() {
        for (reference, user_id) in [(account_ref('B'), "user-Grace"), (account_ref('A'), "user-Ada")] {
            let (mut backend, trace, _) = backend();
            let session = Arc::new(Mutex::new(Some("grant-current".into())));
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: None,
                admission_gate: Some(gate.clone()), session: Some(session.clone()) });
            let vault = MemoryVault::seeded(); backend.vault = vault.clone();
            *backend.refresh_at.lock().unwrap() = Some(1);
            let backend = Arc::new(backend); let renewing = backend.clone();
            let renewal = std::thread::spawn(move || renewing.renew_if_due(unix_now_ms()));
            for _ in 0..200 { if trace.lock().unwrap().contains(&"admit-refresh") { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(trace.lock().unwrap().contains(&"admit-refresh"));
            assert_eq!(vault.load().unwrap().refresh_token, "refresh-rotated", "rotation must land before another selection is admitted");
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig::with_backend(backend.clone(), account_auth::null_state_sink())));
            let switching = authority.clone(); let selected = reference.clone();
            let (sender, receiver) = std::sync::mpsc::channel();
            let switch = std::thread::spawn(move || sender.send(switching.invoke("accountAuth.switchAccount", &json!({"accountRef": selected}))).unwrap());
            let immediate = receiver.recv_timeout(Duration::from_millis(250));
            let session_before_old_admission = session.lock().unwrap().clone();
            drop(held); switch.join().unwrap(); renewal.join().unwrap();
            assert!(immediate.is_ok(), "a completed rotation must allow the next account commit while old admission waits");
            assert_eq!(immediate.unwrap()["state"]["user"]["userId"], json!(user_id));
            assert_eq!(session_before_old_admission.as_deref(), Some("grant-rotated-2"));
            assert_eq!(*session.lock().unwrap(), session_before_old_admission, "old admission replaced the new lease's session");
            assert_eq!(vault.load().unwrap().account_ref, reference);
            assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"]["userId"], json!(user_id));
        }
    }

    #[test]
    fn rotation_handoff_precedes_same_or_other_account_switch_commit() {
        for reference in [account_ref('A'), account_ref('B')] {
            let (mut backend, trace, _) = backend();
            let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
            let session = Arc::new(Mutex::new(Some("grant-current".into())));
            backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None, refresh_gate: Some(gate.clone()), admission_gate: None, session: Some(session.clone()) });
            let vault = MemoryVault::seeded(); backend.vault = vault.clone();
            *backend.refresh_at.lock().unwrap() = Some(1);
            let backend = Arc::new(backend); let renewing = backend.clone();
            let renewal = std::thread::spawn(move || renewing.renew_if_due(unix_now_ms()));
            for _ in 0..200 { if trace.lock().unwrap().contains(&"refresh") { break; } std::thread::sleep(Duration::from_millis(5)); }
            assert!(trace.lock().unwrap().contains(&"refresh"));
            let switching = backend.clone(); let selected = reference.clone(); let (sender, receiver) = std::sync::mpsc::channel();
            let switch = std::thread::spawn(move || sender.send(switching.switch_account(&selected, &mut |_| {})).unwrap());
            // On a busy machine the switch can start late: count from the moment it has withdrawn the renewal.
            let withdrawn = || backend.mutation.lock().unwrap().renewal.as_ref().is_some_and(|(_, _, token)| token.is_cancelled());
            for _ in 0..2000 {
                if withdrawn() { break; }
                let early = receiver.recv_timeout(Duration::from_millis(5));
                assert!(early.is_err(), "the switch answered before it withdrew the renewal: {early:?}");
            }
            assert!(withdrawn(), "the switch never withdrew the renewal");
            let premature = receiver.recv_timeout(Duration::from_millis(100));
            let before = vault.load().unwrap();
            drop(held); renewal.join().unwrap(); switch.join().unwrap();
            assert!(premature.is_err(), "new selection committed before the consumed refresh was saved");
            assert_eq!(before.account_ref, account_ref('B'));
            assert_eq!(receiver.recv_timeout(Duration::from_secs(1)).unwrap().unwrap()["userId"],
                json!(if reference == account_ref('A') { "user-Ada" } else { "user-Grace" }));
            assert_eq!(vault.load().unwrap().account_ref, reference);
            assert_eq!(vault.accounts.lock().unwrap()[&account_ref('B')].refresh_token, "refresh-rotated");
            assert_eq!(session.lock().unwrap().as_deref(), Some("grant-rotated-1"));
        }
    }

    #[test]
    fn boot_and_periodic_renewal_share_one_refresh_lease() {
        let (mut backend, trace, _) = backend();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: None, refresh_gate: Some(gate.clone()), admission_gate: None, session: None });
        *backend.refresh_at.lock().unwrap() = Some(1);
        let backend = Arc::new(backend); let restoring = backend.clone();
        let restore = std::thread::spawn(move || restoring.restore_session());
        for _ in 0..200 { if trace.lock().unwrap().contains(&"refresh") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(trace.lock().unwrap().contains(&"refresh"));
        // Force the clock past the offline session's next renewal as well.
        assert!(!backend.renew_if_due(u64::MAX));
        drop(held); restore.join().unwrap().unwrap();
        assert_eq!(trace.lock().unwrap().iter().filter(|step| **step == "refresh").count(), 1);
    }

    #[test]
    fn a_refresh_cannot_resurrect_a_credential_after_pending_logout_cleanup() {
        let (mut backend, trace, _) = backend();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: None, refresh_gate: Some(gate.clone()), admission_gate: None, session: None });
        let vault = MemoryVault::seeded(); backend.vault = vault.clone();
        *backend.refresh_at.lock().unwrap() = Some(1);
        let backend = Arc::new(backend); let renewing = backend.clone();
        let renewal = std::thread::spawn(move || renewing.renew_if_due(unix_now_ms()));
        for _ in 0..200 { if trace.lock().unwrap().contains(&"refresh") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(trace.lock().unwrap().contains(&"refresh"));
        vault.clear_failures.store(1, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(backend.sign_out().unwrap_err(), "sign_out_incomplete");
        let signing_in = backend.clone();
        let login = std::thread::spawn(move || signing_in.sign_in("signin", &CancellationToken::new(), &mut |_| {}));
        for _ in 0..200 { if trace.lock().unwrap().contains(&"admit") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(trace.lock().unwrap().contains(&"admit"));
        drop(held); renewal.join().unwrap(); login.join().unwrap().unwrap();
        assert_eq!(vault.load().unwrap().account_ref, account_ref('A'));
        assert!(!vault.accounts.lock().unwrap().contains_key(&account_ref('B')), "old refresh resurrected the credential pending logout removed");
    }

    #[test]
    fn restore_waits_for_periodic_ownership_instead_of_reporting_no_account() {
        let (mut backend, trace, _) = backend();
        let gate = Arc::new(Mutex::new(())); let held = gate.lock().unwrap();
        backend.broker = Arc::new(FakeBroker { trace: trace.clone(), reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: Some(gate.clone()), session: None });
        *backend.refresh_at.lock().unwrap() = Some(1);
        let backend = Arc::new(backend); let renewing = backend.clone();
        let periodic = std::thread::spawn(move || renewing.renew_if_due(unix_now_ms()));
        for _ in 0..200 { if trace.lock().unwrap().contains(&"admit-refresh") { break; } std::thread::sleep(Duration::from_millis(5)); }
        assert!(trace.lock().unwrap().contains(&"admit-refresh"));
        let restoring = backend.clone(); let (sender, receiver) = std::sync::mpsc::channel();
        let restore = std::thread::spawn(move || sender.send(restoring.restore_session()).unwrap());
        let premature = receiver.recv_timeout(Duration::from_millis(100));
        drop(held); periodic.join().unwrap(); restore.join().unwrap();
        assert!(premature.is_err(), "a busy vault was reported as absent: {premature:?}");
        assert_eq!(receiver.recv_timeout(Duration::from_secs(1)).unwrap().unwrap().unwrap()["userId"], json!("user-Grace"));
    }
