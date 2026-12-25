    fn backend() -> BackendFixture {
        backend_with(false)
    }

    fn backend_with(reference_refresh: bool) -> BackendFixture {
        backend_parts(reference_refresh).0
    }

    /// The fixture plus the vault's failure switches, for the tests that need
    /// a store that refuses rather than one that answers.
    #[allow(clippy::type_complexity)]
    fn backend_parts(
        reference_refresh: bool,
    ) -> (
        BackendFixture,
        Arc<Mutex<Option<&'static str>>>,
        Arc<Mutex<Option<usize>>>,
    ) {
        let trace = Arc::new(Mutex::new(Vec::new()));
        let saved = Arc::new(Mutex::new(Vec::new()));
        let load_refusal = Arc::new(Mutex::new(None));
        let save_failure_from = Arc::new(Mutex::new(None));
        let broker = Arc::new(FakeBroker {
            trace: Arc::clone(&trace),
            reference_refresh,
            refresh_failure: None,
            offline_unlimited: false,
            admission_failure: None,
            refresh_gate: None,
            admission_gate: None,
            session: None,
        });
        let vault = Arc::new(FakeVault {
            trace: Arc::clone(&trace),
            saved: Arc::clone(&saved),
            load_refusal: Arc::clone(&load_refusal),
            save_failure_from: Arc::clone(&save_failure_from),
            save_calls: Arc::new(Mutex::new(0)),
            pending: Mutex::new(None),
        });
        let opener_trace = Arc::clone(&trace);
        let backend = ProductionAccountAuthBackend::new(
            configured(),
            broker,
            vault,
            Arc::new(FakeCallbackFactory),
            Arc::new(move |_url| {
                opener_trace.lock().unwrap().push("open-browser");
                Ok(())
            }),
        );
        ((backend, trace, saved), load_refusal, save_failure_from)
    }

    impl ProductionAccountAuthBackend {
        pub(crate) fn poll_synthetic_renewal(&self, now: Option<u64>) -> bool {
            self.renew_if_due(now.unwrap_or_else(unix_now_ms))
        }
    }

    #[test]
    fn a_dead_grant_retires_the_periodic_deadline_only_on_final_refusal() {
        for reason in ["network_error", "invalid_grant"] {
            let (mut backend, trace, _) = backend();
            backend.broker = Arc::new(FakeBroker {
                trace: trace.clone(), reference_refresh: false, refresh_failure: Some(reason),
                offline_unlimited: false, admission_failure: None, refresh_gate: None,
                admission_gate: None, session: None,
            });
            *backend.refresh_at.lock().unwrap() = Some(0);
            assert!(backend.poll_synthetic_renewal(None));
            assert_eq!(backend.refresh_at.lock().unwrap().is_none(), reason == "invalid_grant");
            assert_eq!(trace.lock().unwrap().contains(&"clear"), reason == "invalid_grant");
        }
    }

    #[test]
    fn renewal_rotates_vault_credentials_without_destroying_current_session() {
        let (backend, trace, saved) = backend();
        backend.renew_stored_session(None).expect("renew");
        assert_eq!(trace.lock().unwrap().as_slice(), ["load", "refresh", "save", "admit-refresh", "session", "save"]);
        assert_eq!(saved.lock().unwrap()[0]["refreshToken"], json!("refresh-rotated"));
        assert!(backend.refresh_at.lock().unwrap().is_some());
        backend.continue_as_guest().expect("guest");
        assert!(backend.refresh_at.lock().unwrap().is_none());
    }

    #[test]
    fn boot_restore_reestablishes_the_session_from_the_vault_without_a_browser() {
        let (backend, trace, saved) = backend();
        let user = backend
            .restore_session()
            .expect("restore")
            .expect("a stored credential restores a user");
        let trace = trace.lock().unwrap();
        // The refresh chain ran once, the session was re-established, and no
        // browser was ever opened: a restore is silent.
        assert!(trace.contains(&"refresh"), "{trace:?}");
        assert!(trace.contains(&"admit-refresh"), "{trace:?}");
        assert!(trace.contains(&"session"), "{trace:?}");
        assert!(!trace.contains(&"open-browser"), "{trace:?}");
        assert!(!trace.contains(&"begin"), "{trace:?}");
        assert_eq!(saved.lock().unwrap()[0]["refreshToken"], json!("refresh-rotated"));
        assert!(user.get("subject").is_some() || user.get("userId").is_some(), "{user}");
        assert!(backend.refresh_at.lock().unwrap().is_some());
    }

    #[test]
    fn guest_withdraws_a_delayed_restore_without_waiting_or_losing_rotated_credentials() {
        for pause_admission in [false, true] {
            let (mut backend, trace, saved) = backend();
            let gate = Arc::new(Mutex::new(()));
            let held = gate.lock().unwrap();
            backend.broker = Arc::new(FakeBroker {
                trace: Arc::clone(&trace), reference_refresh: false, refresh_failure: None,
                offline_unlimited: false, admission_failure: None,
                refresh_gate: (!pause_admission).then(|| Arc::clone(&gate)),
                admission_gate: pause_admission.then(|| Arc::clone(&gate)),
                session: None,
            });
            let backend = Arc::new(backend);
            let authority = Arc::new(account_auth::AccountAuthAuthorityImpl::new(
                account_auth::AccountAuthConfig::with_backend(backend.clone(), account_auth::null_state_sink())));
            authority.restore_at_boot();
            let waiting_on = if pause_admission { "admit-refresh" } else { "refresh" };
            for _ in 0..200 {
                if trace.lock().unwrap().contains(&waiting_on) { break; }
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(trace.lock().unwrap().contains(&waiting_on), "restore did not reach its network gate");
            let (sender, receiver) = std::sync::mpsc::channel();
            let guest_authority = Arc::clone(&authority);
            let guest = std::thread::spawn(move || {
                sender.send(guest_authority.invoke("accountAuth.skip", &Value::Null)).unwrap();
            });
            let immediate = receiver.recv_timeout(Duration::from_millis(250));
            drop(held);
            guest.join().unwrap();
            assert!(immediate.is_ok(), "Guest waited for the remote {waiting_on} request");
            assert_eq!(immediate.unwrap()["ok"], json!(true));
            for _ in 0..200 {
                if !saved.lock().unwrap().is_empty() { break; }
                std::thread::sleep(Duration::from_millis(5));
            }
            std::thread::sleep(Duration::from_millis(20));
            let calls = trace.lock().unwrap();
            assert_eq!(calls.iter().filter(|step| **step == "session").count(), 1,
                "a withdrawn restore must not activate after Guest: {calls:?}");
            assert!(!calls.contains(&"clear"), "Guest must preserve renewable vault material");
            let credentials = saved.lock().unwrap();
            assert_eq!(credentials.len(), 1);
            assert_eq!(credentials[0]["refreshToken"], json!("refresh-rotated"));
            assert_eq!(credentials[0]["lastOnlineAuthAt"], json!("2026-08-31T00:00:00Z"));
            assert_eq!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["mode"], json!("skip"));
            assert!(backend.refresh_at.lock().unwrap().is_none());
        }
    }

    #[test]
    fn discovery_outage_renews_locally_then_recovers_at_the_next_deadline() {
        let (mut backend, trace, saved) = backend();
        let session = Arc::new(Mutex::new(None));
        let broker = |refresh_failure| Arc::new(FakeBroker {
            trace: trace.clone(),
            reference_refresh: false,
            refresh_failure,
            offline_unlimited: false,
            admission_failure: None,
            refresh_gate: None,
            admission_gate: None,
            session: Some(session.clone()),
        });
        backend.broker = broker(Some("discovery_unavailable"));
        let user = backend.renew_stored_session(None).expect("offline renewal").unwrap();
        assert_eq!(user["userId"], json!("user-Grace"));
        assert_eq!(session.lock().unwrap().as_deref(), Some("grant-offline"));
        assert!(saved.lock().unwrap().is_empty());
        assert!(!trace.lock().unwrap().contains(&"clear"));

        let due = backend.refresh_at.lock().unwrap().expect("next renewal");
        backend.broker = broker(None);
        assert!(!backend.renew_if_due(due - 1));
        assert!(backend.renew_if_due(due));
        assert_eq!(session.lock().unwrap().as_deref(), Some("grant-rotated-1"));
        assert_eq!(saved.lock().unwrap().last().unwrap()["refreshToken"], json!("refresh-rotated"));
    }

    #[test]
    fn discovery_validation_errors_do_not_start_offline_renewal() {
        for reason in ["discovery_invalid", "discovery_issuer_mismatch"] {
            let (mut backend, trace, _) = backend();
            backend.broker = Arc::new(FakeBroker {
                trace: trace.clone(), reference_refresh: false, refresh_failure: Some(reason),
                offline_unlimited: false, admission_failure: None, refresh_gate: None,
                admission_gate: None, session: None,
            });
            assert_eq!(backend.renew_stored_session(None), Err(reason.to_owned()));
            assert!(!trace.lock().unwrap().contains(&"admit-offline"));
        }
    }

    #[test]
    fn unlimited_offline_renewal_keeps_a_short_session_alive_but_never_overrides_revocation() {
        for reason in ["network_error", "invalid_grant"] {
            let (mut backend, trace, _) = backend();
            backend.broker = Arc::new(FakeBroker { trace: Arc::clone(&trace), reference_refresh: false,
                refresh_failure: Some(reason), offline_unlimited: true, admission_failure: None,
                refresh_gate: None, admission_gate: None, session: None });
            let result = backend.renew_stored_session(None);
            assert_eq!(result.is_ok(), reason == "network_error");
            let calls = trace.lock().unwrap();
            assert_eq!(calls.contains(&"admit-offline"), reason == "network_error");
            assert_eq!(calls.contains(&"clear"), reason == "invalid_grant");
            if reason == "network_error" {
                assert!(calls.contains(&"session"));
                assert!(backend.refresh_at.lock().unwrap().is_some());
            }
        }
    }

    #[test]
    fn a_definitive_admission_refusal_retires_the_offline_credential_on_both_renewal_routes() {
        for reference_refresh in [false, true] {
            for reason in ["account_session_revoked", "account_suspended", "account_deletion_pending", "account_deleted",
                "account_tenant_suspended", "account_membership_suspended", "identity_link_required", "subject_mismatch",
                "email_verification_required", "account_status_unavailable"] {
                let (mut backend, trace, _) = backend_with(reference_refresh);
                backend.broker = Arc::new(FakeBroker { trace: Arc::clone(&trace), reference_refresh,
                    refresh_failure: None, offline_unlimited: true, admission_failure: Some(reason),
                    refresh_gate: None, admission_gate: None, session: None });
                let result = backend.renew_stored_session(None);
                let transient = reason == "account_status_unavailable";
                assert_eq!(result.is_ok(), transient, "{reason}");
                let calls = trace.lock().unwrap();
                assert_eq!(calls.contains(&"clear"), !transient, "{reason}: {calls:?}");
                assert_eq!(calls.contains(&"admit-offline"), transient, "{reason}: {calls:?}");
            }
        }
    }

    #[test]
    fn the_boot_restore_establishes_a_session_from_the_vault_before_the_network() {
        // The identity is on this disk; only the confirmation is on the
        // network. The offline admission and its session run first, so the
        // renderer has the account's tenant before the refresh chain — two
        // round trips to the identity provider, 4.5-10.7 s on the owner's
        // twelve measured boots — has even started.
        let ((backend, trace, _saved), _, _) = backend_parts(false);
        let mut staged: Vec<RestoredOfflineSession> = Vec::new();
        let user = backend
            .restore_session_staged(&mut |restored| staged.push(restored))
            .expect("restore")
            .expect("a stored credential restores a user");
        assert!(user.get("subject").is_some() || user.get("userId").is_some(), "{user}");
        let trace = trace.lock().unwrap();
        let offline_at = trace
            .iter()
            .position(|step| *step == "admit-offline")
            .unwrap_or_else(|| panic!("no offline admission: {trace:?}"));
        let refresh_at = trace
            .iter()
            .position(|step| *step == "refresh")
            .unwrap_or_else(|| panic!("no refresh: {trace:?}"));
        assert!(offline_at < refresh_at, "{trace:?}");
        assert_eq!(trace[offline_at + 1], "session", "{trace:?}");
        assert_eq!(staged.len(), 1, "{staged:?}");
        assert_eq!(staged[0].grace_until.as_deref(), Some("2026-09-07T00:00:00.000Z"));
        assert_eq!(staged[0].last_online_auth_at, "2026-08-31T00:00:00Z");
        assert_eq!(staged[0].user["tenantId"], json!("tenant-1"));
    }

    #[test]
    fn discarding_a_session_keeps_the_credential_and_queues_no_sign_out() {
        // Withdrawing an offline session the online chain refused is not a
        // sign-out: `sign_out` clears the vault and stages an end-session round
        // trip to the identity provider. The credential must survive so the
        // next boot can try again.
        let ((backend, trace, _saved), _, _) = backend_parts(false);
        backend.restore_session().expect("restore").expect("a user");
        trace.lock().unwrap().clear();
        backend.discard_session().expect("discard");
        let trace = trace.lock().unwrap();
        assert_eq!(trace.as_slice(), ["destroy-session"], "{trace:?}");
        assert!(backend.refresh_at.lock().unwrap().is_none());
    }

    #[test]
    fn the_boot_restore_reads_the_vault_once() {
        // Every vault call launches the credential authority as a child
        // process. The restore used to check the store and then have
        // `renew_stored_session` read it again — two launches, on the one path
        // where the user is watching a logo until it finishes. The owner's
        // boots spent 3.2–7.2 s between `authorities_registered` and
        // `account session restored` (main.log, 12 boots).
        let ((backend, trace, _saved), _, _) = backend_parts(false);
        backend.restore_session().expect("restore").expect("a user");
        let trace = trace.lock().unwrap();
        assert_eq!(
            trace.iter().filter(|step| **step == "load").count(),
            1,
            "{trace:?}",
        );
    }

    #[test]
    fn a_credential_write_that_fails_after_admission_keeps_the_session_and_the_credential() {
        // THE WORST SIGN-OUT IN THE FILE. A renewal writes the vault twice: the
        // rotated refresh token BEFORE admission (`preserve_rotated_refresh`,
        // because rotation has already consumed the previous one), and the
        // refreshed identity snapshot after it. The second write failing used
        // to run `compensate_failed_commit` — destroy the session that had just
        // been established and CLEAR THE VAULT — so a store the OS would not
        // let us write for a moment (an authority process that could not launch,
        // a file an antivirus had open) signed the user out AND destroyed the
        // credential that would have signed them back in at the next boot.
        //
        // Nothing about that failure invalidates either. The session is live,
        // the rotated credential is already on disk from the first write, and
        // the only thing lost is a display-name/timestamp refresh.
        let ((backend, trace, saved), _, save_failure_from) = backend_parts(false);
        *save_failure_from.lock().unwrap() = Some(2);
        let user = backend
            .renew_stored_session(None)
            .expect("a snapshot write must not undo a live session").expect("a renewed user");
        assert!(user.get("subject").is_some() || user.get("userId").is_some(), "{user}");
        let trace = trace.lock().unwrap();
        assert!(trace.contains(&"session"), "{trace:?}");
        assert!(!trace.contains(&"clear"), "the credential was wiped: {trace:?}");
        assert!(
            !trace.contains(&"destroy-session"),
            "the live session was destroyed: {trace:?}",
        );
        assert_eq!(saved.lock().unwrap()[0]["refreshToken"], json!("refresh-rotated"));
        assert!(
            backend.refresh_at.lock().unwrap().is_some(),
            "the next renewal was left unscheduled",
        );
    }

    #[test]
    fn only_an_empty_store_reports_no_account_at_boot() {
        // A STORE THAT REFUSES IS NOT AN ABSENT ACCOUNT. `Ok(None)` leaves the
        // state machine `idle` and publishes nothing, so the user who signed in
        // yesterday gets the welcome screen and no reason. Only the authority's
        // own "there is no token file" answer may produce it.
        let expectations: [(&str, Result<Option<()>, &str>); 5] = [
            (VAULT_NOTHING_STORED, Ok(None)),
            ("corrupted", Err("corrupted")),
            ("envelope_binding_mismatch", Err("envelope_binding_mismatch")),
            ("account_store_unavailable", Err("account_store_unavailable")),
            (
                "credential_authority_unavailable",
                Err("credential_authority_unavailable"),
            ),
        ];
        for (refusal, expected) in expectations {
            let ((backend, _trace, _saved), load_refusal, _) = backend_parts(false);
            *load_refusal.lock().unwrap() = Some(refusal);
            let restored = backend.restore_session();
            match expected {
                Ok(None) => assert!(
                    matches!(restored, Ok(None)),
                    "{refusal} should report no account, got {restored:?}",
                ),
                Err(code) => assert_eq!(
                    restored.err().as_deref(),
                    Some(code),
                    "{refusal} must be reported, not swallowed",
                ),
                Ok(Some(_)) => unreachable!(),
            }
        }
    }

    #[test]
    fn a_refresh_without_an_id_token_is_admitted_by_reference_and_keeps_the_stored_id_token() {
        let (backend, trace, saved) = backend_with(true);
        let user = backend.renew_stored_session(None).expect("renew by reference").expect("a renewed user");
        let trace = trace.lock().unwrap();
        assert!(trace.contains(&"admit-refresh-by-reference"), "{trace:?}");
        assert!(!trace.contains(&"admit-refresh"), "{trace:?}");
        assert!(trace.contains(&"session"), "{trace:?}");
        let saved = saved.lock().unwrap();
        // The rotated refresh token is preserved; the id_token slot keeps the
        // stored one, since the grant carried none.
        assert_eq!(saved[0]["refreshToken"], json!("refresh-rotated"));
        assert_eq!(saved[0]["idToken"], json!("id-old"));
        assert_eq!(saved.last().unwrap()["idToken"], json!("id-old"));
        assert!(user.get("subject").is_some() || user.get("userId").is_some(), "{user}");
    }

    #[test]
    fn refresh_deadline_precedes_expiry_and_is_not_a_hot_loop() {
        let (backend, _, _) = backend();
        let now_ms = 1_757_000_000_000u64;
        let mut tokens = OidcTokens { id_token: "id".into(), refresh_token: "refresh".into(), expires_in_seconds: Some(3600), refresh_reference: None };
        backend.schedule_refresh_at(&tokens, now_ms);
        assert_eq!(*backend.refresh_at.lock().unwrap(), Some(now_ms + 3_540_000));
        tokens.expires_in_seconds = Some(1);
        backend.schedule_refresh_at(&tokens, now_ms);
        assert_eq!(*backend.refresh_at.lock().unwrap(), Some(now_ms + 30_000));
    }

    #[test]
    fn the_renewal_deadline_is_wall_clock_so_a_machine_that_slept_renews_at_once() {
        // The deadline used to be a monotonic `Instant`. On Windows that is
        // QueryPerformanceCounter, which does not advance while the machine is
        // suspended — but the access token expires on the wall clock, and the
        // account service answers an expired token with a 401 that the sidecar
        // cannot tell from a revocation. A laptop that slept through its
        // renewal window therefore woke with a dead session and a deadline that
        // was still, by its own clock, minutes away.
        let (backend, _, _) = backend();
        let stamped_ms = 1_757_000_000_000u64;
        let tokens = OidcTokens { id_token: "id".into(), refresh_token: "refresh".into(), expires_in_seconds: Some(3600), refresh_reference: None };
        backend.schedule_refresh_at(&tokens, stamped_ms);
        assert!(!backend.renewal_due(stamped_ms + 3_539_999));
        assert!(backend.renewal_due(stamped_ms + 3_540_000));
        // Eight hours of sleep, no monotonic time passed: still due.
        assert!(backend.renewal_due(stamped_ms + 8 * 60 * 60 * 1000));
        backend.continue_as_guest().expect("guest");
        assert!(!backend.renewal_due(stamped_ms + 8 * 60 * 60 * 1000));
    }

    #[test]
    fn interactive_sign_in_commits_session_before_the_credential_and_returns_only_user_data() {
        let (backend, trace, saved) = backend();
        let mut phases = Vec::new();
        let user = backend
            .sign_in("signin", &CancellationToken::new(), &mut |phase| {
                phases.push(phase)
            })
            .expect("sign in");

        assert_eq!(phases, [AuthProgress::Exchanging, AuthProgress::Admitting]);
        assert_eq!(user["displayName"], json!("Ada"));
        assert!(user.get("refreshToken").is_none());
        assert_eq!(
            trace.lock().unwrap().as_slice(),
            [
                "begin",
                "open-browser",
                "exchange",
                "admit",
                "session",
                "save"
            ]
        );
        let stored = saved.lock().unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0]["refreshToken"], json!("refresh-private"));
        assert_eq!(stored[0]["idToken"], json!("id-private"));
    }

    #[test]
    fn sign_out_destroys_the_session_before_clearing_the_active_credential() {
        let (backend, trace, _saved) = backend();
        backend.sign_out().expect("sign out");
        assert_eq!(
            trace.lock().unwrap().as_slice(),
            [
                "load",
                "stage-sign-out",
                "destroy-session",
                "clear",
                "stage-sign-out",
                "end-session",
                "open-browser",
                "clear-pending",
            ]
        );
    }

    #[test]
    fn account_switch_destroys_then_selects_refreshes_admits_and_commits() {
        let (backend, trace, saved) = backend();
        let user = backend
            .switch_account(&account_ref('B'), &mut |_phase| {})
            .expect("switch");
        assert_eq!(user["displayName"], json!("Grace"));
        assert_eq!(
            trace.lock().unwrap().as_slice(),
            [
                "destroy-session",
                "select",
                "load",
                "refresh",
                "save",
                "admit-refresh",
                "session",
                "save",
            ]
        );
        assert_eq!(
            saved.lock().unwrap()[0]["refreshToken"],
            json!("refresh-rotated")
        );
    }

    #[test]
    fn private_sidecar_config_becomes_exact_renderer_capabilities() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            let mut request = [0u8; 4096];
            let read = socket.read(&mut request).expect("read");
            let request = String::from_utf8_lossy(&request[..read]).into_owned();
            let body = json!({
                "ok": true,
                "status": "configured",
                "capabilities": { "signup": true, "enabledBrokers": ["google", "github"] },
                "issuerUrl": "https://accounts.example.test/realms/codevalanche",
                "clientId": "codevalanche-desktop",
                "fixedCallbackPort": 43122,
            })
            .to_string();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .expect("write");
            request
        });

        let (configuration, _client) = SidecarOidcBrokerClient::connect(
            origin,
            "launch-token-for-this-launch".into(),
            "admission-secret-for-this-launch".into(),
            Arc::new(SessionCookieJar::new(
                crate::proxy::cookies::SessionAuthority::Accounts,
            )),
        )
        .expect("connect");
        assert_eq!(configuration.capabilities.accounts, "configured");
        assert!(configuration.capabilities.signup);
        assert!(configuration.capabilities.google);
        assert!(!configuration.capabilities.apple);
        assert!(configuration.capabilities.github);
        assert!(configuration.capabilities.local_fallback);
        assert_eq!(configuration.fixed_callback_port, Some(43122));
        let request = server.join().expect("server");
        assert!(
            request.contains("x-codevalanche-desktop-admission: admission-secret-for-this-launch")
        );
        assert!(!request.to_ascii_lowercase().contains("authorization:"));
    }

    #[test]
    fn rust_loopback_callback_validates_state_and_returns_only_the_code() {
        let factory = LoopbackCallbackFactory;
        let callback = factory.bind(None).expect("callback");
        let target = callback.redirect_uri().replace(
            "/codevalanche/oidc/callback",
            "/codevalanche/oidc/callback?state=state-1&code=code-1",
        );
        let parsed = url::Url::parse(&target).expect("callback url");
        let port = parsed.port().expect("port");
        let sender = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            write!(
                stream,
                "GET {}?{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                parsed.path(),
                parsed.query().unwrap_or_default(),
                port,
            )
            .expect("request");
            let mut response = String::new();
            stream.read_to_string(&mut response).expect("response");
            assert!(response.starts_with("HTTP/1.1 302 Found"), "{response}");
            assert!(
                response.contains("\r\nlocation: https://codevalanche.com/account/signed-in/\r\n"),
                "{response}"
            );
            assert_callback_page(&response, loopback::OIDC_CALLBACK_ACCEPTED_PAGE);
        });
        let code = callback
            .wait_for_code("state-1", &CancellationToken::new())
            .expect("code");
        sender.join().expect("sender");
        assert_eq!(code, "code-1");
    }

    /// The loopback answer is a real page, not bare text: HTML framing with the
    /// exact content-length of the UTF-8 body, self-contained (nothing fetched),
    /// on the product's ground, with the product name, the message, a close
    /// button and the delayed self-close.
    fn assert_callback_page(response: &str, expected_body: &str) {
        let (head, body) = response
            .split_once("\r\n\r\n")
            .expect("headers end with a blank line");
        // The separator consumed the last header's line ending; put it back so
        // every header, including the final one, is matched as a whole line.
        let head = format!("{head}\r\n");
        assert!(
            head.contains("\r\ncontent-type: text/html; charset=utf-8\r\n"),
            "{head}"
        );
        assert!(head.contains("\r\nconnection: close\r\n"), "{head}");
        assert!(
            head.contains(&format!("\r\ncontent-length: {}\r\n", expected_body.len())),
            "{head}"
        );
        assert_eq!(body, expected_body);
        assert_eq!(body.len(), expected_body.len());
        assert!(body.starts_with("<!doctype html>"));
        assert!(body.contains("#0B0F14"));
        assert!(body.contains("<h1>Codevalanche</h1>"));
        assert!(body.contains("onclick=\"window.close()\">Close this window</button>"));
        assert!(body.contains("setTimeout(function(){try{window.close()}catch(e){}},1500)"));
        for external in ["src=", "href=", "@import", "url("] {
            assert!(!body.contains(external), "the page must reference nothing: {external}");
        }
    }

    #[test]
    fn rust_loopback_callback_rejects_a_foreign_state_with_the_rejected_page() {
        let factory = LoopbackCallbackFactory;
        let callback = factory.bind(None).expect("callback");
        let parsed = url::Url::parse(callback.redirect_uri()).expect("callback url");
        let port = parsed.port().expect("port");
        let sender = std::thread::spawn(move || {
            let request = |query: &str| {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
                write!(
                    stream,
                    "GET {}?{query} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                    parsed.path(),
                    port,
                )
                .expect("request");
                let mut response = String::new();
                stream.read_to_string(&mut response).expect("response");
                response
            };
            // A foreign state is refused with the rejected page — and ignored,
            // not fatal: the listener keeps waiting for the real callback.
            let rejected = request("state=someone-else&code=code-1");
            assert!(rejected.starts_with("HTTP/1.1 400 Bad Request"), "{rejected}");
            assert_callback_page(&rejected, loopback::OIDC_CALLBACK_REJECTED_PAGE);
            assert!(rejected.contains("Sign-in was rejected. Return to Codevalanche and try again."));
            let accepted = request("state=state-1&code=code-1");
            assert!(accepted.starts_with("HTTP/1.1 302 Found"), "{accepted}");
            assert!(accepted.contains("You're signed in. You can return to Codevalanche."));
        });
        let code = callback
            .wait_for_code("state-1", &CancellationToken::new())
            .expect("code");
        sender.join().expect("sender");
        assert_eq!(code, "code-1");
    }

    /// The browser was closed and "Sign in" chosen again: the fixed port is
    /// still held by the attempt being replaced for a moment.
    #[test]
    fn a_second_attempt_waits_for_the_port_the_first_one_is_letting_go() {
        let first = LoopbackCallbackFactory.bind(None).expect("callback");
        let port = url::Url::parse(first.redirect_uri()).unwrap().port().unwrap();
        let cancellation = CancellationToken::new();
        let waiting = cancellation.clone();
        let old = std::thread::spawn(move || first.wait_for_code("state-1", &waiting));
        assert!(cancellation.cancel());
        let second = LoopbackCallbackFactory.bind(Some(port)).expect("the second attempt gets the port");
        assert!(second.redirect_uri().contains(&port.to_string()));
        assert_eq!(old.join().unwrap().unwrap_err(), "operation_canceled");
        // A port another program keeps is still an answer, not a wait without end.
        let started = std::time::Instant::now();
        assert!(LoopbackCallbackFactory.bind(Some(port)).is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    /// Browsers open spare connections ahead of time and security software
    /// probes new ports: a silent one, a closed one, a head cut short and one
    /// with no end used to end the sign-in with "callback_unavailable".
    #[test]
    fn stray_connections_never_end_or_delay_the_sign_in() {
        let callback = LoopbackCallbackFactory.bind(None).expect("callback");
        let port = url::Url::parse(callback.redirect_uri()).unwrap().port().unwrap();
        let connect = move || TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let silent = connect();
        drop(connect());
        connect().write_all(b"GET /codevalanche/oidc/callback?state=state-1&code=cut").unwrap();
        connect().write_all(b"\r\n\r\n").unwrap();
        let mut endless = connect();
        let _ = endless.write_all(&[b'a'; 64 * 1024]);
        let mut real = connect();
        write!(real, "GET /codevalanche/oidc/callback?state=state-1&code=code-1 HTTP/1.1\r\n\r\n").unwrap();
        let started = std::time::Instant::now();
        assert_eq!(callback.wait_for_code("state-1", &CancellationToken::new()).as_deref(), Ok("code-1"));
        assert!(started.elapsed() < Duration::from_millis(1_500), "a silent connection held the real one back");
        drop(silent);
    }

    /// A byte now and then kept a connection's place open without an end, and
    /// enough of them left none for the browser's answer.
    #[test]
    fn connections_that_never_finish_a_request_make_room_for_the_callback() {
        let callback = LoopbackCallbackFactory.bind(None).expect("callback");
        let port = url::Url::parse(callback.redirect_uri()).unwrap().port().unwrap();
        let (answer, answers) = std::sync::mpsc::channel();
        std::thread::spawn(move || answer.send(callback.wait_for_code("state-1", &CancellationToken::new())));
        let slow: Vec<_> = (0..40).map(|_| {
            let mut socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
            socket.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
            // A byte each time the read runs out, until the listener hangs up.
            std::thread::spawn(move || while socket.write_all(b"a").is_ok() {
                if matches!(socket.read(&mut [0; 1]), Ok(0)) { break }
            })
        }).collect();
        for connection in slow { connection.join().unwrap(); }
        let mut real = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(real, "GET /codevalanche/oidc/callback?state=state-1&code=code-1 HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(answers.recv_timeout(Duration::from_secs(5)), Ok(Ok("code-1".to_owned())));
    }

    #[test]
    fn cancelling_on_the_sign_in_page_is_not_reported_as_a_failure() {
        for (error, reason) in [("access_denied", "sign_in_cancelled"), ("server_error", "idp_declined")] {
            let callback = LoopbackCallbackFactory.bind(None).expect("callback");
            let port = url::Url::parse(callback.redirect_uri()).unwrap().port().unwrap();
            let mut browser = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(browser, "GET /codevalanche/oidc/callback?state=state-1&error={error} HTTP/1.1\r\n\r\n").unwrap();
            assert_eq!(callback.wait_for_code("state-1", &CancellationToken::new()).err().as_deref(), Some(reason));
        }
    }

    #[test]
    fn credential_authority_load_decodes_only_the_internal_typed_record() {
        let loaded = decode_stored_credential(&json!({
            "ok": true,
            "accountRef": account_ref('A'),
            "tokens": {
                "refreshToken": "refresh-private",
                "idToken": "id-private",
                "identitySnapshot": { "sub": "subject-a", "roles": ["member"] },
                "lastOnlineAuthAt": "2026-08-31T00:00:00Z",
            },
        }))
        .expect("credential");
        assert_eq!(loaded.account_ref, account_ref('A'));
        assert_eq!(loaded.refresh_token, "refresh-private");
        assert_eq!(loaded.id_token.as_deref(), Some("id-private"));
        assert_eq!(loaded.identity_snapshot["sub"], json!("subject-a"));

        assert!(decode_stored_credential(&json!({
            "ok": true,
            "accountRef": "acct_short",
            "tokens": { "refreshToken": "x", "identitySnapshot": {} },
        }))
        .is_err());
    }

    #[test]
    fn pending_sign_out_missing_is_empty_and_malformed_work_is_refused() {
        assert!(
            decode_pending_sign_out(&json!({ "ok": false, "code": "missing" }))
                .expect("missing")
                .is_none()
        );
        let pending = decode_pending_sign_out(&json!({
            "ok": true,
            "pending": {
                "idToken": "id-private",
                "inspectCurrentSession": true,
                "credentialClearRequired": true,
            },
        }))
        .expect("pending")
        .expect("work");
        assert_eq!(pending.id_token.as_deref(), Some("id-private"));
        assert!(pending.credential_clear_required);
        assert!(decode_pending_sign_out(&json!({ "ok": true, "pending": {} })).is_err());
        // One attempt's refusal is retried; a record nothing will open again is
        // finished the strict way. It used to refuse every later sign-in.
        assert!(decode_pending_sign_out(&json!({ "ok": false, "code": "token_store_read_failed" })).is_err());
        for damaged in ["corrupted", "decrypt_failed", "envelope_binding_mismatch", "envelope_clock_invalid"] {
            let pending = decode_pending_sign_out(&json!({ "ok": false, "code": damaged })).expect(damaged).expect("work");
            assert!(pending.credential_clear_required && pending.id_token.is_none(), "{damaged}");
        }
    }

    /// A saved sign-in the machine can no longer open must not trap the person
    /// in the account: signing out clears it. One that could not be read just
    /// now is kept for the retry, as before.
    #[test]
    fn signing_out_finishes_over_a_damaged_credential_and_waits_for_a_busy_one() {
        let ((backend, trace, _), refusal, _) = backend_parts(false);
        *refusal.lock().unwrap() = Some("decrypt_failed");
        backend.sign_out().expect("signed out over a damaged credential");
        assert!(trace.lock().unwrap().contains(&"clear"));
        let ((backend, trace, _), refusal, _) = backend_parts(false);
        *refusal.lock().unwrap() = Some("token_store_read_failed");
        assert_eq!(backend.sign_out().err().as_deref(), Some("sign_out_incomplete"));
        assert!(!trace.lock().unwrap().contains(&"clear"));
    }

    /// LOT 1, BOX 3 — CONCURRENT CALLERS THAT SEE THE EXPIRY RENEW ONCE.
    ///
    /// The refresh grant is single-use and Supabase ROTATES it, so a second
    /// renewal racing the first presents a credential the first has already
    /// consumed: `invalid_grant`, and a live session lost to its own renewal.
    /// The deduplication is the ORDER — the mutation lock first, the deadline
    /// read under it — and this pins it: eight threads all find the session due,
    /// exactly one renews, and the broker sees one `refresh`.
    #[test]
    fn concurrent_renewals_for_one_expiry_spend_a_single_refresh_grant() {
        let ((backend, trace, _saved), _refusal, _failures) = backend_parts(false);
        let backend = Arc::new(backend);
        // Stamp a deadline that has already passed, the way a laptop waking
        // from suspend finds one.
        *backend.refresh_at.lock().unwrap() = Some(1);
        let performed = Arc::new(Mutex::new(0usize));
        let mut threads = Vec::new();
        for _ in 0..8 {
            let backend = Arc::clone(&backend);
            let performed = Arc::clone(&performed);
            threads.push(std::thread::spawn(move || {
                if backend.renew_if_due(unix_now_ms()) {
                    *performed.lock().unwrap() += 1;
                }
            }));
        }
        for thread in threads {
            thread.join().expect("renewal thread");
        }
        assert_eq!(*performed.lock().unwrap(), 1, "one caller may renew");
        let trace = trace.lock().unwrap();
        assert_eq!(
            trace.iter().filter(|step| **step == "refresh").count(),
            1,
            "one refresh grant spent: {trace:?}",
        );
        assert_eq!(
            trace.iter().filter(|step| **step == "admit-refresh").count(),
            1,
            "one admission: {trace:?}",
        );
        // And the renewal moved the deadline forward, which is what makes every
        // later caller a no-op rather than a second spend.
        assert!(backend.refresh_at.lock().unwrap().unwrap() > unix_now_ms());
        assert!(!backend.renew_if_due(unix_now_ms()), "not due any more");
    }

    /// Records the refresh tokens a backend asks the provider to revoke, and
    /// can hold the revocation open to prove sign-out never waits for it.
    struct RevocationRecordingBroker {
        inner: Arc<dyn OidcBrokerClient>,
        revoked: Mutex<std::sync::mpsc::Sender<String>>,
        gate: Option<Arc<Mutex<()>>>,
        failure: Option<&'static str>,
    }

    impl OidcBrokerClient for RevocationRecordingBroker {
        fn begin(&self, mode: &str, redirect: &str) -> Result<AuthorizationPlan, String> { self.inner.begin(mode, redirect) }
        fn exchange(&self, code: &str, verifier: &str, redirect: &str) -> Result<OidcTokens, String> { self.inner.exchange(code, verifier, redirect) }
        fn refresh(&self, token: &str) -> Result<OidcTokens, String> { self.inner.refresh(token) }
        fn admit_interactive(&self, token: &str, nonce: &str) -> Result<Admission, String> { self.inner.admit_interactive(token, nonce) }
        fn admit_refresh(&self, token: &str, subject: &str) -> Result<Admission, String> { self.inner.admit_refresh(token, subject) }
        fn admit_offline(&self, snapshot: &Value, checkpoint: &str) -> Result<Admission, String> { self.inner.admit_offline(snapshot, checkpoint) }
        fn admit_refresh_by_reference(&self, reference: &str, subject: &str) -> Result<Admission, String> { self.inner.admit_refresh_by_reference(reference, subject) }
        fn establish_session(&self, grant: &str) -> Result<(), String> { self.inner.establish_session(grant) }
        fn destroy_session(&self) -> Result<(), String> { self.inner.destroy_session() }
        fn end_session_url(&self, token: &str) -> Result<Option<String>, String> { self.inner.end_session_url(token) }
        fn revoke_refresh(&self, refresh_token: &str) -> Result<(), String> {
            if let Some(gate) = &self.gate { drop(gate.lock().unwrap()); }
            self.revoked.lock().unwrap().send(refresh_token.to_owned()).unwrap();
            match self.failure { Some(reason) => Err(reason.to_owned()), None => Ok(()) }
        }
    }

    fn recording_revocations(
        backend: &mut ProductionAccountAuthBackend,
        gate: Option<Arc<Mutex<()>>>,
        failure: Option<&'static str>,
    ) -> std::sync::mpsc::Receiver<String> {
        let (sender, receiver) = std::sync::mpsc::channel();
        backend.broker = Arc::new(RevocationRecordingBroker { inner: backend.broker.clone(), revoked: Mutex::new(sender), gate, failure });
        receiver
    }

    #[test]
    fn sign_out_revokes_the_cleared_credential_at_the_provider_without_waiting_for_it() {
        // S3: the shell's sign-out used to clear the vault and stop there; the
        // refresh token stayed live at the identity provider, so any copy of
        // the vault could renew the session. The provider is now told, but
        // the local sign-out never waits for it: an offline laptop signs out
        // at once, and an outage is not a failed sign-out.
        let (mut backend, trace, _saved) = backend();
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let revocations = recording_revocations(&mut backend, Some(gate.clone()), Some("network_error"));
        backend.sign_out().expect("sign-out completes locally while the provider is unreachable");
        assert_eq!(
            trace.lock().unwrap().as_slice(),
            ["load", "stage-sign-out", "destroy-session", "clear", "stage-sign-out", "end-session", "open-browser", "clear-pending"],
            "the local sign-out is unchanged and finished before the provider answered",
        );
        assert!(revocations.try_recv().is_err(), "nothing reached the provider while it was held");
        drop(held);
        assert_eq!(revocations.recv_timeout(Duration::from_secs(5)).expect("revocation dispatched"), "refresh-old");
        assert!(revocations.recv_timeout(Duration::from_millis(200)).is_err(), "exactly one revocation");
    }

    #[test]
    fn retried_sign_out_cleanup_revokes_the_credential_it_clears() {
        // An interrupted sign-out (the vault could not be cleared the first
        // time) is completed later by whichever account action runs next; that
        // retry ends the cleared credential at the provider too.
        let (mut backend, session, vault) = live_backend();
        *vault.pending.lock().unwrap() = Some(PendingSignOut { id_token: Some("id-old".into()), credential_clear_required: true });
        let revocations = recording_revocations(&mut backend, None, None);
        backend.sign_out().expect("pending sign-out settles");
        assert!(session.lock().unwrap().is_none());
        assert!(vault.load().is_err(), "the credential was cleared");
        assert_eq!(revocations.recv_timeout(Duration::from_secs(5)).expect("revocation dispatched"), "refresh-old");
        assert!(revocations.recv_timeout(Duration::from_millis(200)).is_err(), "exactly one revocation");
    }

    #[test]
    fn sign_out_with_nothing_stored_revokes_nothing_and_switching_or_guest_never_revokes() {
        // Only a credential the user signed OUT is ended at the provider.
        // Switching accounts, continuing as Guest and discarding a refused
        // session all keep the credential for later.
        let (mut backend, _session, vault) = live_backend();
        let revocations = recording_revocations(&mut backend, None, None);
        backend.switch_account(&account_ref('A'), &mut |_| {}).expect("switch");
        backend.continue_as_guest().expect("guest");
        backend.discard_session().expect("discard");
        assert!(revocations.recv_timeout(Duration::from_millis(300)).is_err(), "switch, Guest and discard kept the credential");
        assert!(vault.load().is_ok());
        *vault.active.lock().unwrap() = None;
        backend.sign_out().expect("sign-out with an empty vault");
        assert!(revocations.recv_timeout(Duration::from_millis(300)).is_err(), "nothing stored, nothing revoked");
    }

    #[test]
    fn sidecar_client_asks_the_private_broker_to_revoke_and_reports_its_refusal() {
        for (status, body, expected) in [
            ("200 OK", r#"{"ok":true,"outcome":"revoked"}"#, Ok(())),
            ("503 Service Unavailable", r#"{"ok":false,"reason":"revocation_unavailable"}"#, Err("revocation_unavailable".to_owned())),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut received = Vec::new();
                let mut bytes = [0u8; 4096];
                loop {
                    let text = String::from_utf8_lossy(&received).into_owned();
                    if let Some((head, payload)) = text.split_once("\r\n\r\n") {
                        let length = head.lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse::<usize>().unwrap()))
                            .unwrap_or(0);
                        if payload.len() >= length { break; }
                    }
                    let read = stream.read(&mut bytes).unwrap();
                    if read == 0 { break; }
                    received.extend_from_slice(&bytes[..read]);
                }
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                String::from_utf8_lossy(&received).into_owned()
            });
            let broker = SidecarOidcBrokerClient { sidecar_origin: origin, launch_token: "synthetic-launch".into(),
                admission_secret: "synthetic-admission".into(),
                session_jar: Arc::new(SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts)),
                timeout: Duration::from_secs(2), renewal_grants: Default::default() };
            assert_eq!(broker.revoke_refresh("refresh-old"), expected);
            let request = server.join().unwrap();
            assert!(request.starts_with("POST /api/codevalanche/auth/desktop/oidc "), "{request}");
            assert!(request.to_ascii_lowercase().contains("x-codevalanche-desktop-admission: synthetic-admission"));
            let payload: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
            assert_eq!(payload, json!({ "action": "revoke", "refreshToken": "refresh-old" }));
        }
    }
