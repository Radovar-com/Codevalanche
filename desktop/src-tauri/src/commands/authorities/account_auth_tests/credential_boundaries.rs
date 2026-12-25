    use super::*;
    use std::sync::RwLock;
    use tempfile::{tempdir, TempDir};

    #[cfg(windows)]
    #[test]
    fn r10_credential_deadline_covers_stdin_stdout_and_reaps() {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

        let powershell = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let root = tempdir().expect("test directory");
        for (name, body, frame) in [
            ("stdin", "Start-Sleep -Seconds 30", vec![b'x'; 1024 * 1024]),
            ("stdout_closed", "[Console]::Out.Close(); Start-Sleep -Seconds 30", b"small frame\n".to_vec()),
            ("pipes_open", "Start-Sleep -Seconds 30", b"small frame\n".to_vec()),
        ] {
            let marker = root.path().join(format!("{name}.pid"));
            let marker_literal = serde_json::to_string(&marker.to_string_lossy()).expect("marker path");
            let script = format!("Set-Content -LiteralPath {marker_literal} -Value $PID; {body}");
            let mut command = Command::new(&powershell);
            command.args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            let started = Instant::now();
            let result = run_command_bounded(&mut command, &frame, MAX_STDOUT_BYTES, Duration::from_secs(1));
            assert!(matches!(result, Err(BoundedProcessError::Timeout)), "{name} must time out");
            assert!(started.elapsed() < Duration::from_secs(2), "{name} exceeded its deadline");
            let pid: u32 = std::fs::read_to_string(&marker).expect("child reported pid")
                .trim().parse().expect("numeric pid");
            let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) }; // SYNCHRONIZE
            if !handle.is_null() {
                // W64: TerminateProcess only starts the termination, and the
                // reap is bounded to 100 ms of the deadline, so a loaded
                // Windows may still be tearing the child down here (258 at a
                // zero wait). Killed, it ends within this bound; a child that
                // was never killed sleeps 30 s and fails it.
                let outcome = unsafe { WaitForSingleObject(handle, 5_000) };
                unsafe { CloseHandle(handle) };
                assert_eq!(outcome, WAIT_OBJECT_0, "{name} left a child alive");
            }
        }
    }

    fn staged_authority(contents: &[u8], manifest: Option<Value>) -> (TempDir, PathBuf) {
        let directory = tempdir().expect("tempdir");
        let executable = directory.path().join(executable_name());
        codevalanche_fs_journal::atomic::write_scratch_file(&executable, contents).expect("exe");
        let manifest = manifest.unwrap_or_else(|| {
            json!({
                "format": MANIFEST_FORMAT,
                "executable": executable_name(),
                "exeSha256": format!("{:x}", Sha256::digest(contents)),
                "platform": manifest_platform(),
                "arch": manifest_arch(),
            })
        });
        codevalanche_fs_journal::atomic::write_scratch_file(
            &directory.path().join(MANIFEST_FILE_NAME),
            &serde_json::to_vec_pretty(&manifest).expect("manifest"),
        )
        .expect("write manifest");
        (directory, executable)
    }

    #[test]
    fn the_adapter_covers_all_eight_account_auth_methods() {
        assert_eq!(PATHS.len(), 8);
    }

    #[test]
    fn credential_requests_bind_account_refs_and_payloads_inside_the_authority_process() {
        let binding = AuthorityBinding {
            user_data_path: r"C:\profile".into(),
            install_id: "install-1".into(),
            issuer: "https://accounts.example.test".into(),
            client_id: "codevalanche-desktop".into(),
            application_name: "Codevalanche".into(),
        };
        let payload = json!({
            "refreshToken": "refresh-private",
            "idToken": "id-private",
        });
        let request = build_authority_request(
            &binding,
            "save",
            Some("acct_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            Some(&payload),
        );
        assert_eq!(request["operation"], json!("save"));
        assert_eq!(
            request["accountRef"],
            json!("acct_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        );
        assert_eq!(request["payload"], payload);
        assert_eq!(request["issuer"], json!("https://accounts.example.test"));
        assert!(request.get("accessToken").is_none());
    }

    // ── admission ──────────────────────────────────────────────────────────

    #[test]
    fn a_binary_that_does_not_match_its_own_manifest_is_refused() {
        let (directory, executable) = staged_authority(b"authority build 1", None);
        assert!(admit(&executable).is_ok());

        // The exact attack this gate exists for: the binary is replaced after
        // the manifest was written. This process holds account tokens.
        std::fs::write(&executable, b"authority build 1 plus a backdoor").expect("tamper");
        assert_eq!(admit(&executable), Err(INTEGRITY_MISMATCH));
        drop(directory);
    }

    #[test]
    fn a_manifest_that_describes_something_else_is_refused() {
        for manifest in [
            json!({ "format": "codevalanche.account-credential-authority-package.v2",
                    "executable": executable_name(), "exeSha256": "0".repeat(64),
                    "platform": manifest_platform(), "arch": manifest_arch() }),
            json!({ "format": MANIFEST_FORMAT, "executable": "something-else.exe",
                    "exeSha256": "0".repeat(64),
                    "platform": manifest_platform(), "arch": manifest_arch() }),
            json!({ "format": MANIFEST_FORMAT, "executable": executable_name(),
                    "exeSha256": "0".repeat(64), "platform": "haiku", "arch": manifest_arch() }),
            json!({ "format": MANIFEST_FORMAT, "executable": executable_name(),
                    "exeSha256": "0".repeat(64),
                    "platform": std::env::consts::OS, "arch": "s390x" }),
            // A hash that is not a hash.
            json!({ "format": MANIFEST_FORMAT, "executable": executable_name(),
                    "exeSha256": "not-a-hash",
                    "platform": manifest_platform(), "arch": manifest_arch() }),
            // Uppercase hex is not the format the manifest declares.
            json!({ "format": MANIFEST_FORMAT, "executable": executable_name(),
                    "exeSha256": "A".repeat(64),
                    "platform": manifest_platform(), "arch": manifest_arch() }),
        ] {
            let (_directory, executable) = staged_authority(b"authority", Some(manifest.clone()));
            assert_eq!(
                admit(&executable),
                Err(MANIFEST_INVALID),
                "accepted manifest {manifest}"
            );
        }
    }

    #[test]
    fn a_missing_binary_or_manifest_is_refused_distinctly() {
        let directory = tempdir().expect("tempdir");
        assert_eq!(
            admit(&directory.path().join(executable_name())),
            Err(UNAVAILABLE)
        );
        // Present, but with no manifest beside it.
        let orphan = directory.path().join(executable_name());
        std::fs::write(&orphan, b"authority").expect("exe");
        assert_eq!(admit(&orphan), Err(MANIFEST_INVALID));
    }

    // ── the projection, which is the security boundary ─────────────────────

    #[test]
    fn a_token_can_never_reach_the_renderer_through_this_surface() {
        // The authority holds tokens. Even if it started returning them beside
        // the account records, the projection copies nine named fields and
        // cannot carry a tenth.
        let leaking = json!({
            "ok": true,
            "activeAccountRef": "acct_1",
            "accounts": [{
                "accountRef": "acct_1",
                "displayName": "Owner",
                "email": "owner@example.com",
                "roles": ["admin"],
                "created": true,
                "accessToken": "at_must_not_cross",
                "refreshToken": "rt_must_not_cross",
                "idToken": "id_must_not_cross",
            }],
        });
        let projected = project_account_list(&leaking);
        let rendered = projected.to_string();
        for secret in [
            "at_must_not_cross",
            "rt_must_not_cross",
            "id_must_not_cross",
        ] {
            assert!(!rendered.contains(secret), "{secret} crossed the boundary");
        }
        for forbidden in ["accessToken", "refreshToken", "idToken"] {
            assert!(!rendered.contains(forbidden), "{forbidden} key survived");
        }
        // And exactly the declared fields are present.
        let account = projected["accounts"][0].as_object().expect("account");
        let mut keys: Vec<&str> = account.keys().map(String::as_str).collect();
        keys.sort_unstable();
        let mut expected: Vec<&str> = ACCOUNT_FIELDS.to_vec();
        expected.push("active");
        expected.sort_unstable();
        assert_eq!(keys, expected);
        assert_eq!(projected["accounts"][0]["active"], json!(true));
        assert_eq!(projected["activeAccountRef"], json!("acct_1"));
    }

    #[test]
    fn an_active_ref_naming_no_listed_account_is_dropped() {
        // The UI would otherwise show a selection that does not exist.
        let listed = json!({
            "ok": true,
            "activeAccountRef": "acct_gone",
            "accounts": [{ "accountRef": "acct_1" }],
        });
        let projected = project_account_list(&listed);
        assert_eq!(projected["activeAccountRef"], Value::Null);
        assert_eq!(projected["accounts"][0]["active"], json!(false));
    }

    #[test]
    fn a_record_with_no_account_ref_is_dropped_and_odd_types_become_null() {
        let listed = json!({
            "ok": true,
            "activeAccountRef": Value::Null,
            "accounts": [
                { "accountRef": "" },
                { "displayName": "no ref" },
                { "accountRef": "acct_1", "displayName": 42, "roles": ["admin", 7, null],
                  "created": "yes", "lastOnlineAuthAt": Value::Null },
            ],
        });
        let projected = project_account_list(&listed);
        assert_eq!(projected["accounts"].as_array().expect("accounts").len(), 1);
        let account = &projected["accounts"][0];
        assert_eq!(account["accountRef"], json!("acct_1"));
        assert_eq!(account["displayName"], Value::Null);
        // Only the string roles survive, and `created` is a boolean or false.
        assert_eq!(account["roles"], json!(["admin"]));
        assert_eq!(account["created"], json!(false));
        assert_eq!(account["lastOnlineAuthAt"], Value::Null);
    }

    #[test]
    fn a_store_failure_is_reported_with_its_own_reason() {
        assert_eq!(
            project_account_list(&json!({ "ok": false, "code": "locked" }))["reason"],
            json!(STORE_UNAVAILABLE)
        );
        assert_eq!(
            project_account_list(&json!({ "ok": false, "reason": "keyring_locked" }))["reason"],
            json!("keyring_locked")
        );
        // A malformed answer is a failure, never an empty success.
        let malformed = project_account_list(&json!({ "ok": true, "accounts": "none" }));
        assert_eq!(malformed["ok"], json!(false));
        assert_eq!(malformed["accounts"], json!([]));
    }

    // ── the authority ──────────────────────────────────────────────────────

    #[test]
    fn the_state_offers_the_local_fallback_and_claims_no_broker_it_cannot_run() {
        // The welcome screen reads exactly these flags. `localFallback` false is
        // what removed "Continue as Guest"; a broker reported true would draw a
        // button whose click reaches the unported `accountAuth.start`.
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::unavailable());
        let answer = authority.invoke("accountAuth.getState", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        let capabilities = &answer["state"]["capabilities"];
        assert_eq!(capabilities["localFallback"], json!(true));
        for unavailable in ["signup", "google", "apple", "github"] {
            assert_eq!(
                capabilities[unavailable],
                json!(false),
                "{unavailable} was claimed"
            );
        }
        assert_eq!(capabilities["accounts"], json!("disabled"));
        assert_eq!(answer["state"]["phase"], json!("idle"));
        assert_eq!(answer["state"]["user"], Value::Null);
        assert!(
            crate::commands::account_auth::validate_response("accountAuth.getState", &answer,)
                .is_ok()
        );
    }

    #[test]
    fn continuing_without_an_account_succeeds_publishes_and_sticks() {
        let published: Arc<RwLock<Vec<Value>>> = Arc::new(RwLock::new(Vec::new()));
        let sink_target = Arc::clone(&published);
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig {
            executable_path: None,
            binding: AuthorityBinding::default(),
            backend: None,
            state_sink: Arc::new(move |frame| {
                sink_target.write().expect("sink").push(frame);
            }),
        });

        let answer = authority.invoke("accountAuth.skip", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["state"]["phase"], json!("success"));
        assert_eq!(answer["state"]["mode"], json!("skip"));
        // No account exists on this path, so no identity may be described.
        assert_eq!(answer["state"]["user"], Value::Null);
        assert!(
            crate::commands::account_auth::validate_response("accountAuth.skip", &answer,).is_ok()
        );

        // The renderer records the guest choice from the SUBSCRIPTION, and the
        // frame is the bare state rather than a wrapper.
        for _ in 0..200 {
            if !published.read().expect("frames").is_empty() { break; }
            std::thread::sleep(Duration::from_millis(5));
        }
        let frames = published.read().expect("frames").clone();
        assert_eq!(frames.len(), 1, "skip published {} frames", frames.len());
        assert_eq!(frames[0]["phase"], json!("success"));
        assert_eq!(frames[0]["mode"], json!("skip"));

        // A reload asks again; the choice must survive it within this launch.
        let after = authority.invoke("accountAuth.getState", &Value::Null);
        assert_eq!(after["state"]["phase"], json!("success"));
        assert_eq!(after["state"]["mode"], json!("skip"));
    }

    #[test]
    fn a_guest_only_shell_answers_the_full_state_machine_without_claiming_a_broker() {
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::unavailable());
        let started = authority.invoke("accountAuth.start", &json!("signin"));
        assert_eq!(started["ok"], json!(true));
        assert_eq!(started["state"]["phase"], json!("error"));
        assert_eq!(started["state"]["errorCode"], json!("accounts_disabled"));

        let cancelled = authority.invoke("accountAuth.cancel", &Value::Null);
        assert_eq!(cancelled["state"]["phase"], json!("error"));
        let signed_out = authority.invoke("accountAuth.signOut", &Value::Null);
        assert_eq!(signed_out["state"]["phase"], json!("idle"));
        assert_eq!(signed_out["state"]["errorCode"], Value::Null);

        let switched = authority.invoke(
            "accountAuth.switchAccount",
            &json!({ "accountRef": format!("acct_{}", "A".repeat(43)) }),
        );
        assert_eq!(switched["state"]["phase"], json!("error"));
        assert_eq!(
            switched["state"]["errorCode"],
            json!("account_switch_unavailable")
        );
    }

    #[test]
    fn listing_without_a_staged_authority_refuses_rather_than_reporting_no_accounts() {
        // "No accounts" and "I cannot read the store" look identical in a UI
        // that only counts, so they must not be the same answer.
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::unavailable());
        let answer = authority.invoke("accountAuth.listAccounts", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["state"]["ok"], json!(false));
        assert_eq!(answer["state"]["reason"], json!(UNAVAILABLE));
        assert_eq!(answer["state"]["accounts"], json!([]));
    }

    #[test]
    fn a_tampered_authority_refuses_the_list_instead_of_running_it() {
        let (directory, executable) = staged_authority(b"authority build 1", None);
        std::fs::write(&executable, b"tampered").expect("tamper");
        let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig {
            executable_path: Some(executable),
            binding: AuthorityBinding::default(),
            backend: None,
            state_sink: null_state_sink(),
        });
        let answer = authority.invoke("accountAuth.listAccounts", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["state"]["ok"], json!(false));
        assert_eq!(answer["state"]["reason"], json!(INTEGRITY_MISMATCH));
        drop(directory);
    }

    // ── the boot restore ───────────────────────────────────────────────────

    /// A backend whose `restore_session` answers from a script, counting calls.
    struct ScriptedRestoreBackend {
        outcomes: Mutex<std::collections::VecDeque<Result<Option<Value>, String>>>,
        /// The answer every call past the end of the script repeats.
        tail: Result<Option<Value>, String>,
        calls: std::sync::atomic::AtomicU32,
        /// Held by the test to keep a restore in flight while it looks at the
        /// state the renderer would read on mount.
        gate: Option<Arc<Mutex<()>>>,
        /// When set, every call reports an offline session from the vault
        /// before answering, the way the production backend does.
        offline: Option<RestoredOfflineSession>,
        /// How many times the state machine asked for the established session
        /// to be dropped.
        discards: Arc<std::sync::atomic::AtomicU32>,
        interactive_user: Option<Value>,
        sign_out_error: Option<String>,
        guest_gate: Option<Arc<Mutex<()>>>,
        guest_calls: std::sync::atomic::AtomicU32,
    }

    impl ScriptedRestoreBackend {
        fn repeating(outcome: Result<Option<Value>, String>) -> Arc<Self> {
            Arc::new(Self {
                outcomes: Mutex::new(std::collections::VecDeque::new()),
                tail: outcome,
                calls: std::sync::atomic::AtomicU32::new(0),
                gate: None,
                offline: None,
                discards: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                interactive_user: None,
                sign_out_error: None,
                guest_gate: None,
                guest_calls: std::sync::atomic::AtomicU32::new(0),
            })
        }

        fn gated(outcome: Result<Option<Value>, String>, gate: Arc<Mutex<()>>) -> Arc<Self> {
            Arc::new(Self {
                outcomes: Mutex::new(std::collections::VecDeque::new()),
                tail: outcome,
                calls: std::sync::atomic::AtomicU32::new(0),
                gate: Some(gate),
                offline: None,
                discards: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                interactive_user: None,
                sign_out_error: None,
                guest_gate: None,
                guest_calls: std::sync::atomic::AtomicU32::new(0),
            })
        }

        fn scripted(
            outcomes: Vec<Result<Option<Value>, String>>,
            tail: Result<Option<Value>, String>,
        ) -> Arc<Self> {
            Arc::new(Self {
                outcomes: Mutex::new(outcomes.into()),
                tail,
                calls: std::sync::atomic::AtomicU32::new(0),
                gate: None,
                offline: None,
                discards: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                interactive_user: None,
                sign_out_error: None,
                guest_gate: None,
                guest_calls: std::sync::atomic::AtomicU32::new(0),
            })
        }

        fn staging(
            offline: RestoredOfflineSession,
            outcome: Result<Option<Value>, String>,
        ) -> Arc<Self> {
            Arc::new(Self {
                outcomes: Mutex::new(std::collections::VecDeque::new()),
                tail: outcome,
                calls: std::sync::atomic::AtomicU32::new(0),
                gate: None,
                offline: Some(offline),
                discards: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                interactive_user: None,
                sign_out_error: None,
                guest_gate: None,
                guest_calls: std::sync::atomic::AtomicU32::new(0),
            })
        }

        fn calls(&self) -> u32 {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl AccountAuthBackend for ScriptedRestoreBackend {
        fn capabilities(&self) -> AccountAuthCapabilities {
            AccountAuthCapabilities {
                accounts: "configured",
                signup: false,
                google: false,
                apple: false,
                github: false,
                local_fallback: true,
            }
        }
        fn list_accounts(&self) -> Value {
            json!({ "ok": true, "activeAccountRef": Value::Null, "accounts": [] })
        }
        fn sign_in(
            &self,
            _mode: &str,
            _cancellation: &CancellationToken,
            _progress: &mut dyn FnMut(AuthProgress),
        ) -> Result<Value, String> {
            self.interactive_user.clone().ok_or_else(|| "unsupported".to_owned())
        }
        fn sign_out(&self) -> Result<(), String> {
            self.sign_out_error.clone().map_or(Ok(()), Err)
        }
        fn continue_as_guest(&self) -> Result<(), String> {
            self.guest_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(gate) = &self.guest_gate { drop(gate.lock().unwrap()); }
            Ok(())
        }
        fn discard_session(&self) -> Result<(), String> {
            self.discards.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn restore_session(&self) -> Result<Option<Value>, String> {
            self.restore_session_staged(&mut |_| {})
        }
        fn restore_session_staged(
            &self,
            on_offline: &mut dyn FnMut(RestoredOfflineSession),
        ) -> Result<Option<Value>, String> {
            if let Some(gate) = self.gate.as_ref() {
                drop(gate.lock().expect("gate"));
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(offline) = self.offline.clone() {
                on_offline(offline);
            }
            self.outcomes
                .lock()
                .expect("script")
                .pop_front()
                .unwrap_or_else(|| self.tail.clone())
        }
        fn switch_account(
            &self,
            _account_ref: &str,
            _progress: &mut dyn FnMut(AuthProgress),
        ) -> Result<Value, String> {
            Err("unsupported".to_owned())
        }
    }

    fn restored_user() -> Value {
        json!({
            "userId": "user-1",
            "tenantId": "acct-1",
            "displayName": "Owner",
            "email": "owner@example.test",
            "roles": ["owner"],
        })
    }

    /// The vault's child process runs in a cleared environment. On Linux its key
    /// is in the desktop keyring, unreachable without the session bus: every
    /// sign-in there would end in a vault that cannot be written.
    #[test]
    fn the_credential_authority_is_told_only_where_the_session_bus_is() {
        let mut command = Command::new("authority");
        command.env_clear();
        codevalanche_platform::launch::pass_session_bus(&mut command, |name| (name != "XDG_RUNTIME_DIR").then(|| "bus".into()));
        let passed: Vec<_> = command.get_envs().map(|(name, _)| name.to_string_lossy().into_owned()).collect();
        let expected: &[&str] = if cfg!(target_os = "linux") { &["DBUS_SESSION_BUS_ADDRESS"] } else { &[] };
        assert_eq!(passed, expected);
    }
