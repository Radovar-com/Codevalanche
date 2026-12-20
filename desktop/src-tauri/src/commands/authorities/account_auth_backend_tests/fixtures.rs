    use super::*;
    use crate::commands::authorities::account_auth::{
        AccountAuthBackend, AccountAuthCapabilities, AuthProgress, CancellationToken,
    };
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};

    fn account_ref(fill: char) -> String {
        format!("acct_{}", fill.to_string().repeat(43))
    }

    fn configured() -> BrokerConfiguration {
        BrokerConfiguration {
            capabilities: AccountAuthCapabilities {
                accounts: "configured",
                signup: true,
                google: true,
                apple: false,
                github: true,
                local_fallback: true,
            },
            issuer_url: "https://accounts.example.test/realms/codevalanche".into(),
            client_id: "codevalanche-desktop".into(),
            fixed_callback_port: None,
        }
    }

    fn admitted_user(name: &str) -> Value {
        json!({
            "userId": format!("user-{name}"),
            "tenantId": "tenant-1",
            "subject": format!("subject-{name}"),
            "displayName": name,
            "email": format!("{}@example.test", name.to_ascii_lowercase()),
            "avatarUrl": Value::Null,
            "roles": ["member"],
            "issuer": "https://accounts.example.test/realms/codevalanche",
            "created": false,
        })
    }

    struct FakeBroker {
        trace: Arc<Mutex<Vec<&'static str>>>,
        /// Answer refreshes the way Supabase does: no id_token, a reference.
        reference_refresh: bool,
        refresh_failure: Option<&'static str>,
        offline_unlimited: bool,
        admission_failure: Option<&'static str>,
        refresh_gate: Option<Arc<Mutex<()>>>,
        admission_gate: Option<Arc<Mutex<()>>>,
        session: Option<Arc<Mutex<Option<String>>>>,
    }

    impl OidcBrokerClient for FakeBroker {
        fn begin(&self, _mode: &str, redirect_uri: &str) -> Result<AuthorizationPlan, String> {
            self.trace.lock().unwrap().push("begin");
            assert_eq!(
                redirect_uri,
                "http://127.0.0.1:43121/codevalanche/oidc/callback"
            );
            Ok(AuthorizationPlan {
                url: "https://accounts.example.test/authorize?state=state-1".into(),
                state: "state-1".into(),
                nonce: "nonce-1".into(),
                code_verifier: "verifier-1".into(),
            })
        }

        fn exchange(
            &self,
            code: &str,
            code_verifier: &str,
            redirect_uri: &str,
        ) -> Result<OidcTokens, String> {
            self.trace.lock().unwrap().push("exchange");
            assert_eq!((code, code_verifier), ("code-1", "verifier-1"));
            assert!(redirect_uri.starts_with("http://127.0.0.1:"));
            Ok(OidcTokens {
                id_token: "id-private".into(),
                refresh_token: "refresh-private".into(),
                expires_in_seconds: Some(300),
                refresh_reference: None,
            })
        }

        fn refresh(&self, refresh_token: &str) -> Result<OidcTokens, String> {
            self.trace.lock().unwrap().push("refresh");
            if let Some(gate) = &self.refresh_gate { drop(gate.lock().unwrap()); }
            if let Some(reason) = self.refresh_failure { return Err(reason.to_owned()); }
            if self.session.is_some() {
                assert!(["refresh-old", "refresh-rotated", "refresh-private"].contains(&refresh_token));
            } else { assert_eq!(refresh_token, "refresh-old"); }
            if self.reference_refresh {
                // Supabase: a refresh grant has no id_token, only a reference.
                return Ok(OidcTokens {
                    id_token: String::new(),
                    refresh_token: "refresh-rotated".into(),
                    expires_in_seconds: Some(300),
                    refresh_reference: Some("refresh:ref-1".into()),
                });
            }
            Ok(OidcTokens {
                id_token: "id-rotated".into(),
                refresh_token: "refresh-rotated".into(),
                expires_in_seconds: Some(300),
                refresh_reference: None,
            })
        }

        fn admit_refresh_by_reference(
            &self,
            refresh_reference: &str,
            expected_subject: &str,
        ) -> Result<Admission, String> {
            self.trace.lock().unwrap().push("admit-refresh-by-reference");
            if let Some(reason) = self.admission_failure { return Err(reason.to_owned()); }
            assert_eq!(
                (refresh_reference, expected_subject),
                ("refresh:ref-1", "subject-Grace")
            );
            Ok(Admission {
                grant_code: "grant-rotated".into(),
                user: admitted_user("Grace"),
                offline_grace_until: None, offline_unlimited: false,
            })
        }

        fn admit_offline(
            &self,
            snapshot: &Value,
            last_online_auth_at: &str,
        ) -> Result<Admission, String> {
            self.trace.lock().unwrap().push("admit-offline");
            // The shell sends the snapshot the vault holds and the checkpoint
            // beside it — and no token of any kind. Folding the checkpoint into
            // the request body is the sidecar client's business, not this
            // seam's.
            assert_eq!(snapshot.get("sub").and_then(Value::as_str), Some("subject-Grace"));
            assert_eq!(last_online_auth_at, "2026-08-31T00:00:00Z");
            assert!(snapshot.get("refreshToken").is_none(), "{snapshot}");
            Ok(Admission {
                grant_code: "grant-offline".into(),
                user: admitted_user("Grace"),
                offline_grace_until: if self.offline_unlimited { None } else { Some("2026-09-07T00:00:00.000Z".into()) }, offline_unlimited: self.offline_unlimited,
            })
        }

        fn admit_interactive(
            &self,
            id_token: &str,
            expected_nonce: &str,
        ) -> Result<Admission, String> {
            self.trace.lock().unwrap().push("admit");
            assert_eq!((id_token, expected_nonce), ("id-private", "nonce-1"));
            Ok(Admission {
                grant_code: "grant-private".into(),
                user: admitted_user("Ada"),
                offline_grace_until: None, offline_unlimited: false,
            })
        }

        fn admit_refresh(
            &self,
            id_token: &str,
            expected_subject: &str,
        ) -> Result<Admission, String> {
            let admission_number = {
                let mut trace = self.trace.lock().unwrap();
                trace.push("admit-refresh");
                trace.iter().filter(|step| **step == "admit-refresh").count()
            };
            if admission_number == 1 {
                if let Some(gate) = &self.admission_gate { drop(gate.lock().unwrap()); }
            }
            if let Some(reason) = self.admission_failure { return Err(reason.to_owned()); }
            assert_eq!(id_token, "id-rotated");
            assert!(["subject-Grace", "subject-Ada"].contains(&expected_subject));
            Ok(Admission {
                grant_code: if self.session.is_some() { format!("grant-rotated-{admission_number}") } else { "grant-rotated".into() },
                user: admitted_user(if expected_subject == "subject-Ada" { "Ada" } else { "Grace" }),
                offline_grace_until: None, offline_unlimited: false,
            })
        }

        fn establish_session(&self, grant_code: &str) -> Result<(), String> {
            self.trace.lock().unwrap().push("session");
            assert!(grant_code.starts_with("grant-"));
            if let Some(session) = &self.session { *session.lock().unwrap() = Some(grant_code.to_owned()); }
            Ok(())
        }

        fn destroy_session(&self) -> Result<(), String> {
            self.trace.lock().unwrap().push("destroy-session");
            if let Some(session) = &self.session { *session.lock().unwrap() = None; }
            Ok(())
        }

        fn end_session_url(&self, id_token: &str) -> Result<Option<String>, String> {
            self.trace.lock().unwrap().push("end-session");
            assert!(id_token.starts_with("id-"));
            Ok(Some("https://accounts.example.test/logout".into()))
        }
    }

    struct FakeVault {
        trace: Arc<Mutex<Vec<&'static str>>>,
        saved: Arc<Mutex<Vec<Value>>>,
        /// `Some(code)` makes `load` refuse with that code, as the packaged
        /// authority does for a missing, corrupted or foreign-bound store.
        load_refusal: Arc<Mutex<Option<&'static str>>>,
        /// `Some(n)` makes the nth `save` onwards fail, as a store the OS will
        /// not let us write. 1-based, so a test can fail the write that lands
        /// AFTER admission without touching the one that precedes it.
        save_failure_from: Arc<Mutex<Option<usize>>>,
        save_calls: Arc<Mutex<usize>>,
        pending: Mutex<Option<PendingSignOut>>,
    }

    impl CredentialVault for FakeVault {
        fn list(&self) -> Result<Value, String> {
            self.trace.lock().unwrap().push("list");
            Ok(json!({
                "ok": true,
                "activeAccountRef": account_ref('A'),
                "accounts": [
                    { "accountRef": account_ref('A'), "active": true },
                    { "accountRef": account_ref('B'), "active": false },
                ],
            }))
        }

        fn save(&self, credential: &Value) -> Result<(), String> {
            self.trace.lock().unwrap().push("save");
            let mut calls = self.save_calls.lock().unwrap();
            *calls += 1;
            if self
                .save_failure_from
                .lock()
                .unwrap()
                .is_some_and(|from| *calls >= from)
            {
                return Err("token_store_write_failed".to_owned());
            }
            self.saved.lock().unwrap().push(credential.clone());
            Ok(())
        }

        fn load(&self) -> Result<StoredCredential, String> {
            self.trace.lock().unwrap().push("load");
            if let Some(refusal) = *self.load_refusal.lock().unwrap() {
                return Err(refusal.to_owned());
            }
            Ok(StoredCredential {
                account_ref: account_ref('B'),
                refresh_token: "refresh-old".into(),
                id_token: Some("id-old".into()),
                identity_snapshot: json!({
                    "sub": "subject-Grace",
                    "userId": "user-Grace",
                    "tenantId": "tenant-1",
                    "displayName": "Grace",
                    "email": "grace@example.test",
                    "avatarUrl": Value::Null,
                    "roles": ["member"],
                    "issuer": "https://accounts.example.test/realms/codevalanche",
                    "created": false,
                }),
                last_online_auth_at: Some("2026-08-31T00:00:00Z".into()),
            })
        }

        fn clear(&self) -> Result<(), String> {
            self.trace.lock().unwrap().push("clear");
            Ok(())
        }

        fn select(&self, _account_ref: &str) -> Result<(), String> {
            self.trace.lock().unwrap().push("select");
            Ok(())
        }

        fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> {
            Ok(self.pending.lock().unwrap().clone())
        }

        fn save_sign_out_pending(&self, pending: &PendingSignOut) -> Result<(), String> {
            self.trace.lock().unwrap().push("stage-sign-out");
            *self.pending.lock().unwrap() = Some(pending.clone());
            Ok(())
        }

        fn clear_sign_out_pending(&self) -> Result<(), String> {
            self.trace.lock().unwrap().push("clear-pending");
            *self.pending.lock().unwrap() = None;
            Ok(())
        }
    }

    struct FakeCallback;

    impl CallbackSession for FakeCallback {
        fn redirect_uri(&self) -> &str {
            "http://127.0.0.1:43121/codevalanche/oidc/callback"
        }

        fn wait_for_code(
            &self,
            expected_state: &str,
            cancellation: &CancellationToken,
        ) -> Result<String, String> {
            assert_eq!(expected_state, "state-1");
            assert!(!cancellation.is_cancelled());
            Ok("code-1".into())
        }
    }

    struct FakeCallbackFactory;

    impl CallbackFactory for FakeCallbackFactory {
        fn bind(&self, _fixed_port: Option<u16>) -> Result<Box<dyn CallbackSession>, String> {
            Ok(Box::new(FakeCallback))
        }
    }

    type BackendFixture = (
        ProductionAccountAuthBackend,
        Arc<Mutex<Vec<&'static str>>>,
        Arc<Mutex<Vec<Value>>>,
    );

    struct MemoryVault {
        accounts: Mutex<std::collections::HashMap<String, StoredCredential>>,
        active: Mutex<Option<String>>,
        pending: Mutex<Option<PendingSignOut>>,
        clear_failures: std::sync::atomic::AtomicU32,
    }

    impl MemoryVault {
        fn seeded() -> Arc<Self> {
            let mut accounts = std::collections::HashMap::new();
            for (reference, name) in [(account_ref('A'), "Ada"), (account_ref('B'), "Grace")] {
                let user = admitted_user(name);
                let mut snapshot = user.clone();
                snapshot["sub"] = user["subject"].clone();
                accounts.insert(reference.clone(), StoredCredential {
                    account_ref: reference, refresh_token: "refresh-old".into(), id_token: Some("id-old".into()),
                    identity_snapshot: snapshot, last_online_auth_at: Some("2026-08-31T00:00:00Z".into()),
                });
            }
            Arc::new(Self { accounts: Mutex::new(accounts), active: Mutex::new(Some(account_ref('B'))), pending: Mutex::new(None), clear_failures: std::sync::atomic::AtomicU32::new(0) })
        }
    }

    impl CredentialVault for MemoryVault {
        fn list(&self) -> Result<Value, String> {
            Ok(json!({ "ok": true, "activeAccountRef": self.active.lock().unwrap().clone(),
                "accounts": self.accounts.lock().unwrap().keys().map(|reference| json!({ "accountRef": reference })).collect::<Vec<_>>() }))
        }
        fn save(&self, credential: &Value) -> Result<(), String> {
            let snapshot = credential["identitySnapshot"].clone();
            let reference = if snapshot["sub"] == json!("subject-Ada") { account_ref('A') } else { account_ref('B') };
            self.accounts.lock().unwrap().insert(reference.clone(), StoredCredential {
                account_ref: reference.clone(), refresh_token: credential["refreshToken"].as_str().unwrap().into(),
                id_token: credential["idToken"].as_str().map(str::to_owned), identity_snapshot: snapshot,
                last_online_auth_at: credential["lastOnlineAuthAt"].as_str().map(str::to_owned),
            });
            *self.active.lock().unwrap() = Some(reference);
            Ok(())
        }
        fn load(&self) -> Result<StoredCredential, String> {
            let reference = self.active.lock().unwrap().clone().ok_or(VAULT_NOTHING_STORED)?;
            self.accounts.lock().unwrap().get(&reference).cloned().ok_or(VAULT_NOTHING_STORED.to_owned())
        }
        fn clear(&self) -> Result<(), String> {
            if self.clear_failures.fetch_update(std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst, |count| count.checked_sub(1)).is_ok() {
                return Err("token_store_clear_failed".into());
            }
            if let Some(reference) = self.active.lock().unwrap().take() { self.accounts.lock().unwrap().remove(&reference); }
            Ok(())
        }
        fn select(&self, reference: &str) -> Result<(), String> {
            if !self.accounts.lock().unwrap().contains_key(reference) { return Err("account_not_found".into()); }
            *self.active.lock().unwrap() = Some(reference.into()); Ok(())
        }
        fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> { Ok(self.pending.lock().unwrap().clone()) }
        fn save_sign_out_pending(&self, pending: &PendingSignOut) -> Result<(), String> { *self.pending.lock().unwrap() = Some(pending.clone()); Ok(()) }
        fn clear_sign_out_pending(&self) -> Result<(), String> { *self.pending.lock().unwrap() = None; Ok(()) }
    }

    fn live_backend() -> (ProductionAccountAuthBackend, Arc<Mutex<Option<String>>>, Arc<MemoryVault>) {
        let (mut backend, trace, _) = backend();
        let session = Arc::new(Mutex::new(Some("grant-current".into())));
        backend.broker = Arc::new(FakeBroker { trace, reference_refresh: false, refresh_failure: None,
            offline_unlimited: false, admission_failure: None, refresh_gate: None, admission_gate: None, session: Some(session.clone()) });
        let vault = MemoryVault::seeded(); backend.vault = vault.clone();
        (backend, session, vault)
    }

    struct CleanupGateBackend {
        inner: Arc<ProductionAccountAuthBackend>,
        gate: Arc<Mutex<()>>,
        entered: Arc<std::sync::atomic::AtomicBool>,
        guest: bool,
        discard: bool,
    }

    struct EndSessionGateBroker {
        inner: Arc<dyn OidcBrokerClient>,
        gate: Arc<Mutex<()>>,
        entered: Arc<std::sync::atomic::AtomicBool>,
        calls: std::sync::atomic::AtomicU32,
        hold_every: bool,
    }

    impl OidcBrokerClient for EndSessionGateBroker {
        fn begin(&self, mode: &str, redirect: &str) -> Result<AuthorizationPlan, String> { self.inner.begin(mode, redirect) }
        fn exchange(&self, code: &str, verifier: &str, redirect: &str) -> Result<OidcTokens, String> { self.inner.exchange(code, verifier, redirect) }
        fn refresh(&self, token: &str) -> Result<OidcTokens, String> { self.inner.refresh(token) }
        fn admit_interactive(&self, token: &str, nonce: &str) -> Result<Admission, String> { self.inner.admit_interactive(token, nonce) }
        fn admit_refresh(&self, token: &str, subject: &str) -> Result<Admission, String> { self.inner.admit_refresh(token, subject) }
        fn establish_session(&self, grant: &str) -> Result<(), String> { self.inner.establish_session(grant) }
        fn destroy_session(&self) -> Result<(), String> { self.inner.destroy_session() }
        fn end_session_url(&self, token: &str) -> Result<Option<String>, String> {
            if self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 || self.hold_every {
                self.entered.store(true, std::sync::atomic::Ordering::SeqCst);
                drop(self.gate.lock().unwrap());
            }
            self.inner.end_session_url(token)
        }
    }

    impl CleanupGateBackend {
        fn pause(&self) { self.entered.store(true, std::sync::atomic::Ordering::SeqCst); drop(self.gate.lock().unwrap()); }
    }

    impl AccountAuthBackend for CleanupGateBackend {
        fn capabilities(&self) -> AccountAuthCapabilities { self.inner.capabilities() }
        fn list_accounts(&self) -> Value { self.inner.list_accounts() }
        fn sign_in(&self, mode: &str, token: &CancellationToken, progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { self.inner.sign_in(mode, token, progress) }
        fn sign_out(&self) -> Result<(), String> { if !self.guest { self.pause(); } self.inner.sign_out() }
        fn continue_as_guest(&self) -> Result<(), String> { if self.guest { self.pause(); } self.inner.continue_as_guest() }
        fn continue_as_guest_cancellable(&self, token: &CancellationToken) -> Result<(), String> { if self.guest { self.pause(); } self.inner.continue_as_guest_cancellable(token) }
        fn sign_out_cancellable(&self, token: &CancellationToken) -> Result<(), String> { if !self.guest { self.pause(); } self.inner.sign_out_cancellable(token) }
        // The gate delays the original logout, not a separately owned retry.
        fn resume_sign_out(&self, token: &CancellationToken) -> Result<(), String> { self.inner.resume_sign_out(token) }
        fn discard_session(&self) -> Result<(), String> { if self.discard { self.pause(); } self.inner.discard_session() }
        fn discard_session_cancellable(&self, token: &CancellationToken) -> Result<(), String> { if self.discard { self.pause(); } self.inner.discard_session_cancellable(token) }
        fn restore_session_cancellable(&self, token: &CancellationToken, on_offline: &mut dyn FnMut(RestoredOfflineSession)) -> Result<Option<Value>, String> { self.inner.restore_session_cancellable(token, on_offline) }
        fn switch_account(&self, reference: &str, progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { self.inner.switch_account(reference, progress) }
        fn switch_account_cancellable(&self, reference: &str, token: &CancellationToken, progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> { self.inner.switch_account_cancellable(reference, token, progress) }
    }
