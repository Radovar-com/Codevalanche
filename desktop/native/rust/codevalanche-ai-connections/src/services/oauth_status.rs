//! Public connector status only. The caller owns session state and store access.
use serde_json::Value;
use std::collections::BTreeMap;

fn public_record(record: &Value) -> Value {
    // Whitelist the projection. A private field added to storage must stay private.
    [
        "connectorId",
        "entryId",
        "state",
        "accountLabel",
        "connectedAt",
    ]
    .into_iter()
    .map(|field| (field, record[field].clone()))
    .collect()
}

/// A service the person can connect. The definition's private members stay private.
#[derive(serde::Serialize)]
struct ConnectorChoice<'a> {
    id: &'a str,
    name: &'a str,
}

pub(super) fn choice(id: &str, name: &str) -> Value {
    serde_json::json!(ConnectorChoice { id, name })
}

pub(super) fn project(records: &BTreeMap<String, Value>, pending: Vec<String>) -> Value {
    Value::from_iter([
        ("storeAvailable", Value::Bool(true)),
        (
            "connectors",
            Value::Array(records.values().map(public_record).collect()),
        ),
        ("pendingConnectorIds", pending.into()),
    ])
}

/// The refusals of RFC 6749 section 5.2 and RFC 8707, and Google's own two
/// for an OAuth client that was deleted or disabled: the sign-in is dead in
/// every case and only a new one helps.
pub(super) const OAUTH_REFUSALS: [&str; 9] = [
    "invalid_grant",
    "invalid_client",
    "unauthorized_client",
    "invalid_request",
    "invalid_scope",
    "unsupported_grant_type",
    "invalid_target",
    "deleted_client",
    "disabled_client",
];

#[cfg(test)]
mod tests {
    use super::super::{store_path, wait_tests::poison, Pending, Services, Shared};
    use super::*;
    use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use serde_json::json;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn only_public_fields_reach_the_snapshot_in_store_order() {
        let records = BTreeMap::from([
            (
                "z".into(),
                json!({"connectorId":"z","entryId":"last","state":"needs_sign_in",
                "accountLabel":null,"connectedAt":"then","refreshToken":"fixture"}),
            ),
            (
                "a".into(),
                json!({"connectorId":"a","entryId":"first","state":"connected",
                "accountLabel":"Ș","connectedAt":"now","accessToken":"fixture","clientSecret":"fixture",
                "futurePrivateField":{"value":true}}),
            ),
        ]);
        let expected = json!({
            "storeAvailable":true,
            "connectors":[
                {"connectorId":"a","entryId":"first","state":"connected","accountLabel":"Ș","connectedAt":"now"},
                {"connectorId":"z","entryId":"last","state":"needs_sign_in","accountLabel":null,"connectedAt":"then"}
            ],
            "pendingConnectorIds":["z","a"]
        });
        let result = project(&records, vec!["z".into(), "a".into()]);
        assert_eq!(result, expected);
        assert_eq!(result.to_string(), expected.to_string());
        assert_eq!(
            project(&BTreeMap::new(), vec![]),
            json!({"storeAvailable":true,"connectors":[],"pendingConnectorIds":[]})
        );
    }

    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            unreachable!("retiring pending sessions must not send HTTP requests")
        }
    }
    impl SecretCustody for Offline {
        fn available(&self) -> bool {
            unreachable!("retiring pending sessions must not query secret custody")
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            unreachable!("retiring pending sessions must not encrypt secrets")
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            unreachable!("retiring pending sessions must not decrypt secrets")
        }
    }

    fn session(profile: impl Into<std::path::PathBuf>, connector: &str) -> Arc<Pending> {
        Arc::new(Pending {
            profile: profile.into(),
            connector: connector.into(),
            expires: 100,
            retired: false.into(),
            retirement: Default::default(),
            result: Default::default(),
            changed: Default::default(),
            waiting: Default::default(),
        })
    }

    #[test]
    fn retirement_only_affects_unfinished_matches_and_keeps_the_first_reply() -> Result<(), String>
    {
        let ctx = Context {
            user_data: "first".into(),
            env: BTreeMap::new(),
            now_ms: 20,
            transport: Arc::new(Offline),
            custody: Arc::new(Offline),
            on_plan_reading: None,
            #[cfg(feature = "local-ai")]
            on_codex_trial_failed: None,
        };
        for reason in ["disconnect", "replace"] {
            let sessions = [
                session("first", "a"),
                session("first", "a"),
                session("first", "b"),
                session("other", "a"),
                session("first", "a"),
            ];
            let completed = &sessions[4];
            completed.finish(json!({"state":"connected"}), 10);
            let pending = sessions
                .iter()
                .enumerate()
                .map(|(i, p)| (i.to_string(), p.clone()))
                .collect();
            let services = Services {
                shared: Arc::new(Shared {
                    pending: std::sync::Mutex::new(pending),
                    epochs: Default::default(),
                    results: Default::default(),
                }),
                authority: None,
                definitions: None,
                sign_in_ms: 600_000,
            };
            services.retire_pending(&ctx, "a", reason)?;
            for p in &sessions[..2] {
                assert!(p.retired.load(Ordering::Acquire));
                assert_eq!(
                    *p.retirement
                        .lock()
                        .map_err(|_| format!("{reason}: poisoned retirement lock on a match"))?,
                    reason
                );
                p.finish(json!({"state":"connected"}), 30);
                assert_eq!(
                    *p.locked_result(),
                    Some((
                        json!({"ok":true,"state":"failed","connectorId":"a","error":"cancelled"}),
                        20
                    ))
                );
            }
            for p in &sessions[2..] {
                assert!(!p.retired.load(Ordering::Acquire));
                assert!(p
                    .retirement
                    .lock()
                    .map_err(|_| format!(
                        "{reason}: poisoned retirement lock on a preserved session"
                    ))?
                    .is_empty());
            }
            assert!(sessions[2].locked_result().is_none());
            assert!(sessions[3].locked_result().is_none());
            assert_eq!(
                *completed.locked_result(),
                Some((json!({"state":"connected"}), 10))
            );
        }
        Ok(())
    }

    #[derive(Default)]
    struct RouteProbe {
        fail_after_purge: Option<Arc<Shared>>,
        custody_checks: AtomicUsize,
        requests: AtomicUsize,
    }

    impl SecretCustody for RouteProbe {
        fn available(&self) -> bool {
            self.custody_checks.fetch_add(1, Ordering::SeqCst);
            // The default definitions query custody between purge and replacement.
            if let Some(shared) = &self.fail_after_purge {
                poison(
                    &shared.pending,
                    "simulate a concurrent pending writer unwinding",
                );
            }
            false
        }
        fn encrypt(&self, value: &str) -> Result<Vec<u8>, String> {
            Offline.encrypt(value)
        }
        fn decrypt(&self, value: &[u8]) -> Result<String, String> {
            Offline.decrypt(value)
        }
    }

    impl HttpTransport for RouteProbe {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.requests.fetch_add(1, Ordering::SeqCst);
            // Stop a healthy replacement at discovery, before any listener starts.
            Err(TransportError::Cancelled)
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Failure {
        None,
        BeforeRequest,
        AfterPurge,
    }

    fn check_route(
        action: &str,
        id: &str,
        failure: Failure,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let current = session(dir.path(), id);
        let expired = session(dir.path(), id);
        expired.finish(json!({"state":"connected"}), -300_000);
        let service = Services {
            shared: Arc::new(Shared {
                pending: std::sync::Mutex::new(BTreeMap::from([
                    ("active".into(), current.clone()),
                    ("old".into(), expired.clone()),
                ])),
                epochs: Default::default(),
                results: Default::default(),
            }),
            authority: None,
            definitions: None,
            sign_in_ms: 600_000,
        };
        let probe = Arc::new(RouteProbe {
            fail_after_purge: (failure == Failure::AfterPurge).then(|| service.shared.clone()),
            ..Default::default()
        });
        let ctx = Context::new(
            dir.path().into(),
            BTreeMap::new(),
            20,
            probe.clone(),
            probe.clone(),
        )?;
        let store = store_path(&ctx);
        std::fs::create_dir(store.parent().ok_or("missing fixture parent")?)?;
        // A read past a failed disconnect would call custody for this empty envelope.
        let connectors = if action == "disconnect" && failure != Failure::None {
            json!({"fixture":{"accessToken":{}}})
        } else {
            json!({})
        };
        let original =
            json!({"format":"codevalanche.connector-tokens/1","connectors":connectors}).to_string();
        std::fs::write(&store, &original)?;
        let folders = dir.path().join("supabase-folders.json");
        std::fs::write(&folders, b"{}")?;
        if failure == Failure::BeforeRequest {
            poison(
                &service.shared.pending,
                "simulate a pending writer unwinding",
            );
        }
        let request = crate::Request::new(
            "POST",
            "/api/codevalanche-desktop/connectors",
            json!({"action":action,"connectorId":id}),
        );
        let response = service
            .handle(&ctx, &request)
            .ok_or("missing connector route")?;
        let body: Value = serde_json::from_slice(&response.body)?;
        let connect = action == "connect";
        let failed = failure != Failure::None;
        let purged = connect && failure != Failure::BeforeRequest;
        let disconnected = !connect && !failed;
        assert_eq!(service.shared.pending.is_poisoned(), failed);
        assert_eq!(Arc::strong_count(&expired), if purged { 1 } else { 2 });
        assert_eq!(
            probe.custody_checks.load(Ordering::SeqCst),
            usize::from(purged || disconnected)
        );
        assert_eq!(
            probe.requests.load(Ordering::SeqCst),
            usize::from(connect && !failed)
        );
        assert_eq!(folders.try_exists()?, id != "supabase");
        let epoch = service
            .shared
            .epochs
            .lock()
            .map_err(|_| "poisoned epochs")?
            .get(&folders)
            .copied();
        assert_eq!(epoch, (id == "supabase").then_some(1));
        assert!(!super::super::registry::path(&ctx).try_exists()?);
        assert_eq!(
            dir.path().join("logs/connectors.log").try_exists()?,
            !failed
        );
        if disconnected {
            assert!(!store.try_exists()?);
        } else {
            assert_eq!(std::fs::read_to_string(&store)?, original);
        }
        let reason = current
            .retirement
            .lock()
            .map_err(|_| "poisoned retirement")?;
        if failed {
            assert_eq!(response.status, if connect { 502 } else { 500 });
            assert_eq!(body, json!({"ok":false,"error":"store_unavailable"}));
            assert!(!current.retired.load(Ordering::Acquire));
            assert!(reason.is_empty());
            assert!(current.locked_result().is_none());
        } else {
            assert!(current.retired.load(Ordering::Acquire));
            assert_eq!(*reason, if connect { "replace" } else { "disconnect" });
            assert_eq!(
                *current.locked_result(),
                Some((
                    json!({"ok":true,"state":"failed","connectorId":id,"error":"cancelled"}),
                    ctx.now_ms
                ))
            );
            if connect {
                assert_eq!(response.status, 502);
                assert_eq!(body, json!({"ok":false,"error":"discovery_failed"}));
            } else {
                assert_eq!(response.status, 200);
                assert_eq!(body, json!({"ok":true,"revoked":"nothing"}));
            }
        }
        Ok(())
    }

    #[test]
    fn disconnect_stops_before_store_changes_on_pending_failure(
    ) -> Result<(), Box<dyn std::error::Error>> {
        check_route("disconnect", "lovable", Failure::BeforeRequest)
    }

    #[test]
    fn supabase_cleanup_precedes_the_pending_failure() -> Result<(), Box<dyn std::error::Error>> {
        check_route("disconnect", "supabase", Failure::BeforeRequest)
    }

    #[test]
    fn replacement_fails_before_purge_if_pending_is_unavailable(
    ) -> Result<(), Box<dyn std::error::Error>> {
        check_route("connect", "lovable", Failure::BeforeRequest)
    }

    #[test]
    fn replacement_fails_after_purge_if_pending_becomes_unavailable(
    ) -> Result<(), Box<dyn std::error::Error>> {
        check_route("connect", "lovable", Failure::AfterPurge)
    }

    #[test]
    fn healthy_routes_retire_before_store_update_or_discovery(
    ) -> Result<(), Box<dyn std::error::Error>> {
        check_route("disconnect", "lovable", Failure::None)?;
        check_route("connect", "lovable", Failure::None)
    }
}
