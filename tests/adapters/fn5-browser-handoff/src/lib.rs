#![allow(dead_code)]
use codevalanche_browser_runtime::{
    BrowserAnswer, BrowserAuthority, BrowserRequest, BrowserSubject,
};
use std::sync::{
    atomic::{AtomicU64, AtomicUsize, Ordering},
    Arc,
};
pub mod proxy {
    use super::*;
    #[cfg(test)]
    #[derive(Default)]
    struct AdmissionGate {
        entered: std::sync::atomic::AtomicBool,
        release: std::sync::Mutex<bool>,
        changed: std::sync::Condvar,
    }
    #[cfg(test)]
    static ADMISSION_GATES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Arc<AdmissionGate>>>,
    > = std::sync::OnceLock::new();
    #[cfg(test)]
    static REPLAY_REPLACEMENTS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<usize, usize>>,
    > = std::sync::OnceLock::new();
    pub mod cookies {
        use super::*;
        #[derive(Clone, Copy, PartialEq, Eq)]
        pub(crate) struct SessionCookieContext(u64, u64);
        impl SessionCookieContext {
            pub(crate) fn mutation_id(self) -> uuid::Uuid {
                uuid::Uuid::from_u128(self.1 as u128)
            }
        }
        pub struct SessionCookieJar(pub AtomicU64, pub AtomicU64);
        impl SessionCookieJar {
            pub(crate) fn current_bound(
                &self,
                _now: i64,
            ) -> Option<(String, SessionCookieContext)> {
                let epoch = self.0.load(Ordering::SeqCst);
                #[cfg(test)]
                if let Some(hooks) = REPLAY_REPLACEMENTS.get() {
                    let mut hooks = hooks.lock().unwrap();
                    let key = self as *const Self as usize;
                    if let Some(remaining) = hooks.get_mut(&key) {
                        *remaining -= 1;
                        if *remaining == 0 {
                            hooks.remove(&key);
                            self.0.store(epoch + 1, Ordering::SeqCst);
                        }
                    }
                }
                if epoch == 0 {
                    None
                } else {
                    Some((
                        "fixture".into(),
                        SessionCookieContext(epoch + self.1.load(Ordering::SeqCst), epoch),
                    ))
                }
            }
        }
        pub fn now_ms() -> i64 {
            0
        }
    }
    pub struct BrowserIngress {
        pub calls: AtomicUsize,
        pub admissions: AtomicUsize,
        pub authority: Arc<BrowserAuthority>,
    }
    pub mod browser {
        use super::*;
        pub struct AdmittedProducer {
            pub(super) subject: BrowserSubject,
            pub(super) mutation_id: uuid::Uuid,
        }
        impl AdmittedProducer {
            pub fn subject(&self) -> &BrowserSubject {
                &self.subject
            }
        }
    }
    impl BrowserIngress {
        pub fn authority(&self) -> Arc<BrowserAuthority> {
            self.authority.clone()
        }
        pub fn authorize_published_launch(
            &self,
            admitted: &browser::AdmittedProducer,
            workspace_id: &str,
        ) -> Result<(), BrowserAnswer> {
            assert_eq!(admitted.subject().tenant_id, "fixture_tenant");
            assert_eq!(workspace_id, "cws_fixture");
            Ok(())
        }
        pub fn admit_producer(
            &self,
            jar: &cookies::SessionCookieJar,
            _origin: &str,
        ) -> Result<browser::AdmittedProducer, BrowserAnswer> {
            self.admissions.fetch_add(1, Ordering::SeqCst);
            let Some((_, context)) = jar.current_bound(0) else {
                return Err(BrowserAnswer::json(
                    401,
                    serde_json::json!({"ok":false,"error":"identity-session-missing"}),
                ));
            };
            Ok(browser::AdmittedProducer {
                mutation_id: context.mutation_id(),
                subject: BrowserSubject {
                    tenant_id: "fixture_tenant".into(),
                    user_id: "fixture_user".into(),
                    roles: vec!["owner".into()],
                    disabled_actions: vec![],
                },
            })
        }
        pub fn producer_answer_admitted(
            &self,
            jar: Arc<cookies::SessionCookieJar>,
            _origin: &str,
            admitted: browser::AdmittedProducer,
            mut request: BrowserRequest,
        ) -> BrowserAnswer {
            if jar
                .current_bound(0)
                .is_none_or(|(_, context)| context.mutation_id() != admitted.mutation_id)
            {
                return BrowserAnswer::json(
                    401,
                    serde_json::json!({"ok":false,"error":"browser_session_changed"}),
                );
            }
            request.subject = admitted.subject;
            assert_eq!(request.path, "/api/codevalanche-desktop/browser/preview");
            assert_eq!(request.app_origin, "http://127.0.0.1:41001");
            assert_eq!(request.subject.tenant_id, "fixture_tenant");
            let generation = request
                .headers
                .iter()
                .find(|(name, _)| name == "x-codevalanche-browser-producer-generation")
                .map(|(_, value)| value.clone())
                .expect("verified generation reaches native authority");
            assert!(uuid::Uuid::parse_str(&generation).is_ok());
            let fields = codevalanche_browser_runtime::parse_fields(
                std::str::from_utf8(&request.body).unwrap(),
            )
            .unwrap();
            if fields.contains_key("fixtureExpectTextSurrogate") {
                assert_eq!(
                    codevalanche_browser_runtime::field_utf(&fields, "text")
                        .unwrap()
                        .as_units(),
                    &[0x61, 0xd800, 0x62]
                );
            }
            let input: serde_json::Value = serde_json::Value::Object(
                fields
                    .iter()
                    .filter_map(|(key, raw)| {
                        serde_json::from_str(raw.get())
                            .ok()
                            .map(|value| (key.clone(), value))
                    })
                    .collect(),
            );
            if let Some(raw) = input["fixtureRawJson"].as_str() {
                self.calls.fetch_add(1, Ordering::SeqCst);
                return BrowserAnswer {
                    status: 200,
                    headers: vec![],
                    body: raw.as_bytes().to_vec(),
                };
            }
            if input["fixtureEscapedResponse"] == true {
                self.calls.fetch_add(1, Ordering::SeqCst);
                let raw = format!(
                    r#"{{"ok":true,"result":{{"text":"{}","lone":"\ud800"}}}}"#,
                    r#"\""#.repeat(9 * 1024 * 1024)
                );
                assert!(raw.len() < 32 * 1024 * 1024);
                return BrowserAnswer {
                    status: 200,
                    headers: vec![],
                    body: raw.into_bytes(),
                };
            }
            if input["action"] == "consent_open" {
                self.calls.fetch_add(1, Ordering::SeqCst);
                #[cfg(test)]
                {
                    let gate = ADMISSION_GATES
                        .get_or_init(Default::default)
                        .lock()
                        .unwrap()
                        .get(&generation)
                        .cloned();
                    if let Some(gate) = gate {
                        let mut released = gate.release.lock().unwrap();
                        gate.entered.store(true, Ordering::SeqCst);
                        gate.changed.notify_all();
                        while !*released {
                            released = gate.changed.wait(released).unwrap();
                        }
                    }
                }
                return self.authority.answer(request);
            }
            if input["fixtureResponseSize"]
                .as_u64()
                .is_some_and(|n| n > 32 * 1024 * 1024)
            {
                return BrowserAnswer::json(
                    200,
                    serde_json::json!({"ok":true,"result":{"text":"x".repeat(33*1024*1024)}}),
                );
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(20));
            BrowserAnswer::json(
                200,
                serde_json::json!({"ok":true,"result":{"title":"Fixture native","producerGeneration":generation}}),
            )
        }
    }
    pub struct ProxyContext {
        pub browser: Option<Arc<BrowserIngress>>,
        pub jar: Arc<cookies::SessionCookieJar>,
        pub proxy_origin: String,
    }
    #[path = "../../../../../desktop/src-tauri/src/proxy/browser_handoff.rs"]
    pub mod browser_handoff;
    #[cfg(test)]
    mod tests {
        use super::*;
        fn setup() -> (Arc<ProxyContext>, Arc<BrowserIngress>) {
            let browser = Arc::new(BrowserIngress {
                calls: AtomicUsize::new(0),
                admissions: AtomicUsize::new(0),
                authority: BrowserAuthority::from_values(&Default::default()).unwrap(),
            });
            let c = Arc::new(ProxyContext {
                browser: Some(browser.clone()),
                jar: Arc::new(cookies::SessionCookieJar(
                    AtomicU64::new(1),
                    AtomicU64::new(0),
                )),
                proxy_origin: "http://127.0.0.1:41001".into(),
            });
            browser_handoff::register(&c);
            (c, browser)
        }
        fn message() -> serde_json::Value {
            serde_json::json!({"generation":uuid::Uuid::new_v4(),"operationId":uuid::Uuid::new_v4(),"kind":"previewCommand","payload":{"workspaceId":"cws_fixture","action":"click","selector":"#fixture","expectedSubject":{"tenantId":"fixture_tenant","userId":"fixture_user"}}})
        }
        #[test]
        fn producer_generation_header_comes_from_signed_envelope() {
            let (context, browser) = setup();
            let mut request = message();
            request["payload"]["producerGeneration"] = serde_json::json!("untrusted");
            let answer = browser_handoff::dispatch(context.jar.clone(), &request);
            assert_eq!(
                answer.1["result"]["producerGeneration"],
                request["generation"]
            );
            assert_eq!(browser.admissions.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn raw_page_json_survives_the_signed_carrier_and_retry_cache() {
            let (context, browser) = setup();
            let mut request = message();
            let raw = r#"{"ok":true,"result":{"title":"\ud800","nested":{"\udfff":"\udc00"}}}"#;
            request["payload"]["fixtureRawJson"] = serde_json::json!(raw);
            let answer = browser_handoff::dispatch(context.jar.clone(), &request);
            assert_eq!(answer.0, 200);
            assert_eq!(answer.1["browserRawJson"], raw);
            assert_eq!(answer.1["operationId"], request["operationId"]);
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &request).1,
                answer.1
            );
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn invalid_native_json_never_enters_the_raw_carrier() {
            let (context, _) = setup();
            for raw in [r#"{"title":"\ud800""#, "[]", "null", "12"] {
                let mut request = message();
                request["payload"]["fixtureRawJson"] = serde_json::json!(raw);
                let answer = browser_handoff::dispatch(context.jar.clone(), &request);
                assert_eq!(answer.0, 502);
                assert_eq!(answer.1["error"], "browser_handoff_response_unknown");
                assert!(answer.1.get("browserRawJson").is_none());
            }
        }
        #[test]
        fn raw_input_carrier_preserves_page_text_and_correlates_its_structural_fields() {
            let (context, browser) = setup();
            let mut request = message();
            request["payload"]
                .as_object_mut()
                .unwrap()
                .remove("selector");
            let raw = r#"{"workspaceId":"cws_fixture","action":"type","expectedSubject":{"tenantId":"fixture_tenant","userId":"fixture_user"},"text":"a\ud800b","fixtureExpectTextSurrogate":true,"\udfff":{"unknown":"\udc00"}}"#;
            request["payload"]["action"] = serde_json::json!("type");
            request["payloadJson"] = serde_json::json!(raw);
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &request).0,
                200
            );
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
            request["operationId"] = serde_json::json!(uuid::Uuid::new_v4());
            request["payload"]["action"] = serde_json::json!("cancel");
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &request).0,
                400
            );
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
        }
        fn consent_setup() -> (Arc<ProxyContext>, Arc<BrowserAuthority>) {
            use std::{collections::HashMap, fs, path::Path};
            let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5/temp");
            let root = base.join(format!("handoff-consent-retire-{}", uuid::Uuid::new_v4()));
            let storage = root.join("registry");
            let profile = root.join("profile");
            let slot = storage.join("fixture_tenant/cws_fixture");
            fs::create_dir_all(slot.join(".creator")).unwrap();
            fs::create_dir_all(&profile).unwrap();
            fs::write(slot.join(".creator/workspace.json"), serde_json::json!({"id":"cws_fixture","tenantId":"fixture_tenant","ownerId":"fixture_user","name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":slot,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
            fs::write(profile.join("settings.json"), serde_json::json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask","downloads":"block","siteOverrides":[]}}).to_string()).unwrap();
            let authority = BrowserAuthority::from_values(&HashMap::from([
                (
                    "CODEVALANCHE_WORKSPACE_ROOT".into(),
                    storage.to_string_lossy().into_owned(),
                ),
                (
                    "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                    profile.to_string_lossy().into_owned(),
                ),
            ]))
            .unwrap();
            let browser = Arc::new(BrowserIngress {
                calls: AtomicUsize::new(0),
                admissions: AtomicUsize::new(0),
                authority: authority.clone(),
            });
            let context = Arc::new(ProxyContext {
                browser: Some(browser),
                jar: Arc::new(cookies::SessionCookieJar(
                    AtomicU64::new(1),
                    AtomicU64::new(0),
                )),
                proxy_origin: "http://127.0.0.1:41001".into(),
            });
            browser_handoff::register(&context);
            (context, authority)
        }
        fn consent_command(generation: &str) -> serde_json::Value {
            serde_json::json!({"generation":generation,"operationId":uuid::Uuid::new_v4(),"kind":"previewCommand","payload":{"workspaceId":"cws_fixture","action":"consent_open","url":"https://example.test","runKey":"fixture-run","sessionKey":"fixture-session","runBoundLifetime":true,"prepareOnly":true,"expectedSubject":{"tenantId":"fixture_tenant","userId":"fixture_user"}}})
        }
        fn consent_requests(
            context: &ProxyContext,
            authority: &BrowserAuthority,
        ) -> serde_json::Value {
            let listed = authority.answer(BrowserRequest {
                method: "GET".into(),
                path: "/api/codevalanche-desktop/browser/consent".into(),
                query: vec![],
                headers: vec![],
                body: vec![],
                subject: BrowserSubject {
                    tenant_id: "fixture_tenant".into(),
                    user_id: "fixture_user".into(),
                    roles: vec!["owner".into()],
                    disabled_actions: vec![],
                },
                app_origin: context.proxy_origin.clone(),
            });
            serde_json::from_slice(&listed.body).unwrap()
        }
        #[test]
        fn launch_free_consent_is_withdrawn_and_retired_admission_cannot_recreate_it() {
            let (context, authority) = consent_setup();
            let generation = uuid::Uuid::new_v4().to_string();
            let prepared =
                browser_handoff::dispatch(context.jar.clone(), &consent_command(&generation));
            assert_eq!(prepared.0, 200);
            assert_eq!(prepared.1["result"]["pending"], true);
            let request_id = prepared.1["result"]["requestId"].clone();
            let other = uuid::Uuid::new_v4().to_string();
            let other_pending =
                browser_handoff::dispatch(context.jar.clone(), &consent_command(&other));
            assert_eq!(other_pending.1["result"]["pending"], true);
            let native = consent_command(&uuid::Uuid::new_v4().to_string());
            let native = authority.answer(BrowserRequest {
                method: "POST".into(),
                path: "/api/codevalanche-desktop/browser/preview".into(),
                query: vec![],
                headers: vec![],
                body: serde_json::to_vec(&native["payload"]).unwrap(),
                subject: BrowserSubject {
                    tenant_id: "fixture_tenant".into(),
                    user_id: "fixture_user".into(),
                    roles: vec!["owner".into()],
                    disabled_actions: vec![],
                },
                app_origin: context.proxy_origin.clone(),
            });
            let native: serde_json::Value = serde_json::from_slice(&native.body).unwrap();
            assert_eq!(native["result"]["pending"], true);
            let mut resume = consent_command(&generation);
            resume["payload"]["prepareOnly"] = serde_json::json!(false);
            resume["payload"]["requestId"] = request_id.clone();
            let jar = context.jar.clone();
            let calls = context
                .browser
                .as_ref()
                .unwrap()
                .calls
                .load(Ordering::SeqCst);
            let (finished, received) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _ = finished.send(browser_handoff::dispatch(jar, &resume));
            });
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while context
                .browser
                .as_ref()
                .unwrap()
                .calls
                .load(Ordering::SeqCst)
                == calls
                && std::time::Instant::now() < deadline
            {
                std::thread::yield_now();
            }
            assert!(
                context
                    .browser
                    .as_ref()
                    .unwrap()
                    .calls
                    .load(Ordering::SeqCst)
                    > calls
            );
            browser_handoff::retire_generation(&generation);
            assert_eq!(
                received
                    .recv_timeout(std::time::Duration::from_secs(3))
                    .expect("retired consent resume must complete")
                    .0,
                403
            );
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &consent_command(&generation)).0,
                403
            );
            let listed = consent_requests(&context, &authority);
            assert!(!listed.to_string().contains(request_id.as_str().unwrap()));
            assert!(listed
                .to_string()
                .contains(other_pending.1["result"]["requestId"].as_str().unwrap()));
            assert!(listed
                .to_string()
                .contains(native["result"]["requestId"].as_str().unwrap()));
            browser_handoff::retire_generation(&other);
            // Fixture retained inside the worktree; no cleanup during the disk pause.
        }
        #[test]
        fn retirement_between_adapter_admission_and_native_admission_leaves_no_question() {
            let (context, authority) = consent_setup();
            let generation = uuid::Uuid::new_v4().to_string();
            let gate = Arc::new(AdmissionGate::default());
            ADMISSION_GATES
                .get_or_init(Default::default)
                .lock()
                .unwrap()
                .insert(generation.clone(), gate.clone());
            let request = consent_command(&generation);
            let jar = context.jar.clone();
            let worker = std::thread::spawn(move || browser_handoff::dispatch(jar, &request));
            let released = gate.release.lock().unwrap();
            let (released, _) = gate
                .changed
                .wait_timeout_while(released, std::time::Duration::from_secs(3), |_| {
                    !gate.entered.load(Ordering::SeqCst)
                })
                .unwrap();
            assert!(gate.entered.load(Ordering::SeqCst));
            browser_handoff::retire_generation(&generation);
            drop(released);
            *gate.release.lock().unwrap() = true;
            gate.changed.notify_all();
            assert_eq!(worker.join().unwrap().0, 403);
            let listed = consent_requests(&context, &authority);
            assert!(!listed.to_string().contains("example.test"));
        }
        #[test]
        fn duplicate_operation_is_executed_once_and_payload_conflicts_are_refused() {
            let (c, b) = setup();
            let input = message();
            let a = browser_handoff::dispatch(c.jar.clone(), &input);
            assert_eq!(a.0, 200);
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).1, a.1);
            assert_eq!(b.calls.load(Ordering::SeqCst), 1);
            let mut altered = input;
            altered["payload"]["selector"] = serde_json::json!("#other");
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &altered).0, 409);
        }
        #[test]
        fn session_change_or_missing_identity_never_replays_cached_result() {
            let (c, b) = setup();
            let input = message();
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).0, 200);
            c.jar.0.store(2, Ordering::SeqCst);
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).0, 401);
            c.jar.0.store(0, Ordering::SeqCst);
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &message()).0, 401);
            assert_eq!(b.calls.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn a_ready_cached_receipt_rechecks_the_session_after_admission() {
            let (context, browser) = setup();
            let input = message();
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &input).0,
                200
            );
            // Replace the identity immediately after the adapter's last
            // admission read has captured A, before the ready cache is read.
            REPLAY_REPLACEMENTS
                .get_or_init(Default::default)
                .lock()
                .unwrap()
                .insert(Arc::as_ptr(&context.jar) as usize, 3);
            let answer = browser_handoff::dispatch(context.jar.clone(), &input);
            assert_eq!(answer.0, 401);
            assert_eq!(answer.1["error"], "browser_session_changed");
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn raw_response_escaping_uses_the_wire_budget_not_the_logical_budget() {
            let (context, browser) = setup();
            let mut input = message();
            input["payload"]["fixtureEscapedResponse"] = serde_json::json!(true);
            let answer = browser_handoff::dispatch(context.jar.clone(), &input);
            assert_eq!(answer.0, 200);
            assert!(answer.1["browserRawJson"].as_str().unwrap().len() < 32 * 1024 * 1024);
            assert!(serde_json::to_vec(&answer.1).unwrap().len() > 32 * 1024 * 1024);
            let wire = browser_handoff::response_body(&answer.1);
            assert!(
                wire.len() < 32 * 1024 * 1024,
                "HTTP carries raw JSON, without double escaping"
            );
            let fields = codevalanche_browser_runtime::parse_fields(&wire).unwrap();
            assert_eq!(
                codevalanche_browser_runtime::field_utf(&fields, "operationId")
                    .unwrap()
                    .to_unicode()
                    .as_deref(),
                input["operationId"].as_str()
            );
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn verified_credential_renewal_preserves_mutation_bound_retry_receipts() {
            let (context, browser) = setup();
            let input = message();
            let first = browser_handoff::dispatch(context.jar.clone(), &input);
            assert_eq!(first.0, 200);
            let before = context.jar.current_bound(0).unwrap().1;
            context.jar.1.store(5, Ordering::SeqCst);
            let after = context.jar.current_bound(0).unwrap().1;
            assert!(before != after);
            assert_eq!(before.mutation_id(), after.mutation_id());
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &input).1,
                first.1
            );
            assert_eq!(browser.calls.load(Ordering::SeqCst), 1);
            context.jar.0.store(2, Ordering::SeqCst);
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &input).0,
                401
            );
        }
        #[test]
        fn expected_subject_and_payload_origin_cannot_supply_native_identity() {
            let (c, b) = setup();
            let mut input = message();
            input["payload"]["expectedSubject"]["tenantId"] = serde_json::json!("spoof");
            input["payload"]["appOrigin"] = serde_json::json!("http://attacker.test");
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).0, 403);
            assert_eq!(b.calls.load(Ordering::SeqCst), 0);
        }
        #[test]
        fn concurrent_retry_waits_for_one_execution() {
            let (c, b) = setup();
            let input = message();
            let jar = c.jar.clone();
            let request = input.clone();
            let first = std::thread::spawn(move || browser_handoff::dispatch(jar, &request));
            let second = browser_handoff::dispatch(c.jar.clone(), &input);
            assert_eq!(first.join().unwrap().1, second.1);
            assert_eq!(b.calls.load(Ordering::SeqCst), 1);
        }
        #[test]
        fn launch_revision_cannot_reactivate_a_stopped_preview() {
            let (c, _) = setup();
            let generation = uuid::Uuid::new_v4();
            let launch = |revision, status| serde_json::json!({"generation":generation,"operationId":uuid::Uuid::new_v4(),"kind":"launch","payload":{"workspaceId":"cws_fixture","launchId":"12345678-1234-4123-8123-123456789abc","launchRevision":revision,"status":status,"url":if status=="running"{serde_json::json!("http://127.0.0.1:42001")}else{serde_json::Value::Null},"expectedSubject":{"tenantId":"fixture_tenant","userId":"fixture_user"}}});
            assert_eq!(
                browser_handoff::dispatch(c.jar.clone(), &launch(1, "running")).0,
                200
            );
            assert_eq!(
                browser_handoff::dispatch(c.jar.clone(), &launch(2, "stopped")).0,
                200
            );
            let stale = browser_handoff::dispatch(c.jar.clone(), &launch(1, "running"));
            assert_eq!(stale.0, 409);
            assert_eq!(stale.1["code"], "BrowserNavigationChanged");
            c.jar.0.store(2, Ordering::SeqCst);
            assert_eq!(
                browser_handoff::dispatch(c.jar.clone(), &launch(1, "running")).0,
                409
            );
        }
        #[test]
        fn bounds_and_invalid_launch_fail_before_native_action() {
            let (c, b) = setup();
            let mut input = message();
            input["payload"]["tooLarge"] = serde_json::json!("x".repeat(262144));
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).0, 413);
            let mut input = message();
            input["payload"]["fixtureResponseSize"] = serde_json::json!(33 * 1024 * 1024);
            assert_eq!(browser_handoff::dispatch(c.jar.clone(), &input).0, 502);
            assert_eq!(b.calls.load(Ordering::SeqCst), 0);
        }
        #[test]
        fn retirement_stops_owned_launch_and_preserves_new_native_or_other_generation_launches() {
            use codevalanche_browser_runtime::PreviewLaunch;
            use std::{fs, path::Path};
            let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5");
            fs::create_dir_all(&base).unwrap();
            let root = base.join(format!("handoff-retire-{}", uuid::Uuid::new_v4()));
            let storage = root.join("registry");
            let profile = root.join("profile");
            let slot = storage.join("fixture_tenant/cws_fixture");
            fs::create_dir_all(slot.join(".creator")).unwrap();
            fs::create_dir_all(&profile).unwrap();
            fs::write(slot.join(".creator/workspace.json"),serde_json::json!({"id":"cws_fixture","tenantId":"fixture_tenant","ownerId":"fixture_user","name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":slot,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
            fs::write(profile.join("settings.json"),serde_json::json!({"browser":{"openWebsites":"allow","downloads":"block","siteOverrides":[]}}).to_string()).unwrap();
            let environment = std::collections::HashMap::from([
                (
                    "CODEVALANCHE_WORKSPACE_ROOT".into(),
                    storage.to_string_lossy().into_owned(),
                ),
                (
                    "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                    profile.to_string_lossy().into_owned(),
                ),
                (
                    "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
                    root.join("missing.exe").to_string_lossy().into_owned(),
                ),
                (
                    "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
                    root.join("browser-temp").to_string_lossy().into_owned(),
                ),
            ]);
            let authority = BrowserAuthority::from_values(&environment).unwrap();
            let browser = Arc::new(BrowserIngress {
                calls: AtomicUsize::new(0),
                admissions: AtomicUsize::new(0),
                authority: authority.clone(),
            });
            let context = Arc::new(ProxyContext {
                browser: Some(browser.clone()),
                jar: Arc::new(cookies::SessionCookieJar(
                    AtomicU64::new(1),
                    AtomicU64::new(0),
                )),
                proxy_origin: "http://127.0.0.1:41001".into(),
            });
            browser_handoff::register(&context);
            let launch = |generation: &str, id: &str| serde_json::json!({"generation":generation,"operationId":uuid::Uuid::new_v4(),"kind":"launch","payload":{"workspaceId":"cws_fixture","launchId":id,"launchRevision":1,"status":"running","url":"http://127.0.0.1:42001","expectedSubject":{"tenantId":"fixture_tenant","userId":"fixture_user"}}});
            let state = || {
                authority.answer(BrowserRequest{method:"POST".into(),path:"/api/codevalanche-desktop/browser/preview".into(),query:vec![],headers:vec![],body:serde_json::to_vec(&serde_json::json!({"workspaceId":"cws_fixture","runKey":"fixture-retirement","action":"observe"})).unwrap(),subject:BrowserSubject{tenant_id:"fixture_tenant".into(),user_id:"fixture_user".into(),roles:vec!["owner".into()],disabled_actions:vec![]},app_origin:context.proxy_origin.clone()})
            };
            let old = uuid::Uuid::new_v4().to_string();
            let old_id = uuid::Uuid::new_v4().to_string();
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &launch(&old, &old_id)).0,
                200
            );
            browser_handoff::retire_generation(&old);
            assert_eq!(state().status, 409);
            let mut old_command = message();
            old_command["generation"] = serde_json::json!(old);
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &old_command).0,
                403
            );
            let second = uuid::Uuid::new_v4().to_string();
            let second_id = uuid::Uuid::new_v4().to_string();
            assert_eq!(
                browser_handoff::dispatch(context.jar.clone(), &launch(&second, &second_id)).0,
                200
            );
            authority.publish_launch(PreviewLaunch {
                tenant_id: "fixture_tenant".into(),
                workspace_id: "cws_fixture".into(),
                launch_id: uuid::Uuid::new_v4().to_string(),
                url: "http://127.0.0.1:42001".into(),
                status: "running".into(),
            });
            browser_handoff::retire_generation(&second);
            assert_ne!(state().status, 409);
            let third = uuid::Uuid::new_v4().to_string();
            let fourth = uuid::Uuid::new_v4().to_string();
            assert_eq!(
                browser_handoff::dispatch(
                    context.jar.clone(),
                    &launch(&third, &uuid::Uuid::new_v4().to_string())
                )
                .0,
                200
            );
            assert_eq!(
                browser_handoff::dispatch(
                    context.jar.clone(),
                    &launch(&fourth, &uuid::Uuid::new_v4().to_string())
                )
                .0,
                200
            );
            browser_handoff::retire_generation(&third);
            assert_ne!(state().status, 409);
            drop(context);
            drop(browser);
            drop(authority);
            let absolute = fs::canonicalize(&root).unwrap();
            assert!(absolute.starts_with(fs::canonicalize(&base).unwrap()));
            fs::remove_dir_all(absolute).unwrap();
        }
    }
}
