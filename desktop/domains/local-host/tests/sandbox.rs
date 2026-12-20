use codevalanche_local_host_domain::sandbox::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A scripted native protocol collaborator. It validates every boundary frame,
/// including params, handshake state, whole-session/request deadlines, and
/// disposal. It never opens a real Codex home or starts a UAC helper.
struct Script {
    requests: VecDeque<(&'static str, Option<Value>, Result<Value, String>)>,
    notifications: VecDeque<Notification>,
    log: Arc<Mutex<Vec<String>>>,
}
impl MetadataSession for Script {
    fn request(
        &mut self,
        method: &str,
        params: Option<Value>,
        deadline: Instant,
    ) -> Result<Value, String> {
        assert!(deadline > Instant::now());
        assert!(deadline.duration_since(Instant::now()) <= READ_TIMEOUT);
        let (expected, wanted, result) = self.requests.pop_front().expect("unexpected request");
        assert_eq!(method, expected);
        assert_eq!(params, wanted);
        self.log.lock().unwrap().push(method.into());
        result
    }
    fn notify(&mut self, method: &str, params: Option<Value>) -> Result<(), String> {
        assert_eq!(method, "initialized");
        assert_eq!(params, None);
        self.log.lock().unwrap().push(method.into());
        Ok(())
    }
    fn next_notification(&mut self, deadline: Instant) -> Result<Notification, String> {
        assert!(deadline > Instant::now());
        assert!(deadline.duration_since(Instant::now()) <= SETUP_TIMEOUT);
        self.notifications
            .pop_front()
            .ok_or("fixture_deadline".into())
    }
    fn dispose(&mut self) {
        self.log.lock().unwrap().push("disposed".into());
    }
}
struct Factory {
    script: Mutex<Option<Script>>,
    log: Arc<Mutex<Vec<String>>>,
    setup: bool,
}
impl MetadataSessionFactory for Factory {
    fn open(&self, options: SessionOptions) -> Result<Box<dyn MetadataSession>, String> {
        assert_eq!(options.purpose, SessionPurpose::Metadata);
        assert!(!options.install_apply_patch_shim);
        assert_eq!(
            options.binding.env.get("CODEX_HOME").unwrap(),
            "test-owned-home"
        );
        let left = options.deadline.duration_since(Instant::now());
        assert!(
            left <= if self.setup {
                SETUP_TIMEOUT
            } else {
                READ_TIMEOUT
            }
        );
        self.log.lock().unwrap().push("opened".into());
        Ok(Box::new(self.script.lock().unwrap().take().unwrap()))
    }
}
struct Binding(bool);
impl PersonalCodexBinding for Binding {
    fn bind(&self) -> Result<Option<MetadataBinding>, String> {
        Ok(self.0.then(|| MetadataBinding {
            executable: PathBuf::from("fixture-codex.exe"),
            cwd: PathBuf::from("test-owned-home"),
            env: BTreeMap::from([("CODEX_HOME".into(), "test-owned-home".into())]),
        }))
    }
}
struct Invalidation(Arc<Mutex<Vec<String>>>);
impl SandboxCacheInvalidator for Invalidation {
    fn invalidate(&self) {
        self.0.lock().unwrap().push("invalidated".into());
    }
}
fn initialize() -> Value {
    json!({"clientInfo":{"name":"codevalanche","title":"Codevalanche","version":"1.0.1"},"capabilities":{"experimentalApi":true,"requestAttestation":false}})
}
fn factory(
    requests: Vec<(&'static str, Option<Value>, Result<Value, String>)>,
    notifications: Vec<Notification>,
    setup: bool,
) -> (Factory, Arc<Mutex<Vec<String>>>) {
    let log = Arc::new(Mutex::new(vec![]));
    let mut all = VecDeque::from([("initialize", Some(initialize()), Ok(json!({})))]);
    all.extend(requests);
    (
        Factory {
            script: Mutex::new(Some(Script {
                requests: all,
                notifications: notifications.into(),
                log: log.clone(),
            })),
            log: log.clone(),
            setup,
        },
        log,
    )
}
fn status_requests() -> Vec<(&'static str, Option<Value>, Result<Value, String>)> {
    vec![
        (
            "config/read",
            Some(json!({})),
            Ok(json!({"config":{"windows":{"sandbox":"\u{feff} elevated \u{feff}"}}})),
        ),
        (
            "windowsSandbox/readiness",
            None,
            Ok(json!({"status":"ready"})),
        ),
    ]
}

#[test]
fn status_projection_uses_current_home_config_and_native_readiness_only() {
    let cases = [
        (Some("elevated"), Some(Readiness::Ready), "ready"),
        (
            Some("elevated"),
            Some(Readiness::UpdateRequired),
            "updateNeeded",
        ),
        (Some("unelevated"), Some(Readiness::Ready), "setupNeeded"),
        (None, None, "setupNeeded"),
    ];
    for (mode, readiness, state) in cases {
        assert_eq!(
            serde_json::to_value(project_status(mode.map(str::to_owned), readiness)).unwrap()["state"],
            state
        );
    }
    let (factory, log) = factory(status_requests(), vec![], false);
    let invalidation = Invalidation(log.clone());
    let domain = SandboxDomain {
        binding: &Binding(true),
        factory: &factory,
        cache: &invalidation,
        client_version: "1.0.1",
    };
    let answer = domain.get();
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.body,
        json!({"ok":true,"supported":true,"status":{"mode":"elevated","readiness":"ready","state":"ready"}})
    );
    assert_eq!(
        *log.lock().unwrap(),
        vec![
            "opened",
            "initialize",
            "initialized",
            "config/read",
            "windowsSandbox/readiness",
            "disposed"
        ]
    );
}

#[test]
fn setup_waits_for_completed_notification_before_rereading_and_invalidating() {
    let mut requests = vec![(
        "windowsSandbox/setupStart",
        Some(json!({"mode":"elevated"})),
        Ok(json!({"started":true})),
    )];
    requests.extend(status_requests());
    let (factory, log) = factory(
        requests,
        vec![
            Notification {
                method: "unrelated".into(),
                params: json!({}),
            },
            Notification {
                method: "windowsSandbox/setupCompleted".into(),
                params: json!({"mode":"elevated","success":true,"error":null}),
            },
        ],
        true,
    );
    let invalidation = Invalidation(log.clone());
    let domain = SandboxDomain {
        binding: &Binding(true),
        factory: &factory,
        cache: &invalidation,
        client_version: "1.0.1",
    };
    assert_eq!(
        domain.post(br#"{"action":"setup"}"#).body,
        json!({"ok":true,"status":{"mode":"elevated","readiness":"ready","state":"ready"}})
    );
    assert_eq!(
        *log.lock().unwrap(),
        vec![
            "opened",
            "initialize",
            "initialized",
            "windowsSandbox/setupStart",
            "config/read",
            "windowsSandbox/readiness",
            "disposed",
            "invalidated"
        ]
    );
}

#[test]
fn setup_rejection_and_completion_failure_keep_source_error_contract() {
    for (started, completion, want) in [
        (json!({"started":false}), None, "setup_not_started"),
        (
            json!({"started":true}),
            Some(json!({"success":false,"error":"  user declined  "})),
            "user declined",
        ),
        (
            json!({"started":true}),
            Some(json!({"success":false,"error":" "})),
            "setup_failed",
        ),
    ] {
        let notifications = completion
            .map(|params| {
                vec![Notification {
                    method: "windowsSandbox/setupCompleted".into(),
                    params,
                }]
            })
            .unwrap_or_default();
        let (factory, log) = factory(
            vec![(
                "windowsSandbox/setupStart",
                Some(json!({"mode":"elevated"})),
                Ok(started),
            )],
            notifications,
            true,
        );
        let invalidation = Invalidation(log.clone());
        let domain = SandboxDomain {
            binding: &Binding(true),
            factory: &factory,
            cache: &invalidation,
            client_version: "1.0.1",
        };
        assert_eq!(
            domain.post(br#"{"action":"setup"}"#).body,
            json!({"ok":false,"error":want})
        );
        assert!(
            log.lock()
                .unwrap()
                .ends_with(&["disposed".into(), "invalidated".into()])
        );
    }
}

#[test]
fn unsupported_or_invalid_actions_never_open_a_metadata_session() {
    let (factory, log) = factory(vec![], vec![], false);
    let invalidation = Invalidation(log.clone());
    let domain = SandboxDomain {
        binding: &Binding(false),
        factory: &factory,
        cache: &invalidation,
        client_version: "1.0.1",
    };
    assert_eq!(domain.get().body, json!({"ok":true,"supported":false}));
    for body in [br#"{"action":"wrong"}"#.as_slice(), b"malformed", b"null"] {
        let response = domain.post(body);
        assert_eq!(response.status, 400);
        assert_eq!(
            response.body,
            json!({"ok":false,"error":"unsupported_action"})
        );
    }
    let response = domain.post(br#"{"action":"setup"}"#);
    assert_eq!(response.status, 409);
    assert_eq!(
        response.body,
        json!({"ok":false,"error":"unsupported_platform"})
    );
    assert!(log.lock().unwrap().is_empty());
}

#[test]
fn request_or_completion_timeout_disposes_session_and_does_not_invalidate_cache() {
    let (factory, log) = factory(
        vec![(
            "config/read",
            Some(json!({})),
            Err("private failure".into()),
        )],
        vec![],
        false,
    );
    let invalidation = Invalidation(log.clone());
    let domain = SandboxDomain {
        binding: &Binding(true),
        factory: &factory,
        cache: &invalidation,
        client_version: "1.0.1",
    };
    assert_eq!(
        domain.get().body,
        json!({"ok":false,"supported":true,"error":"status_unavailable"})
    );
    assert_eq!(log.lock().unwrap().last().unwrap(), "disposed");
    let (factory, log) = self::factory(
        vec![(
            "windowsSandbox/setupStart",
            Some(json!({"mode":"elevated"})),
            Ok(json!({"started":true})),
        )],
        vec![],
        true,
    );
    let invalidation = Invalidation(log.clone());
    let domain = SandboxDomain {
        binding: &Binding(true),
        factory: &factory,
        cache: &invalidation,
        client_version: "1.0.1",
    };
    assert_eq!(
        domain.post(br#"{"action":"setup"}"#).body,
        json!({"ok":false,"error":"setup_failed"})
    );
    assert_eq!(log.lock().unwrap().last().unwrap(), "disposed");
    assert_eq!(READ_TIMEOUT, Duration::from_secs(30));
    assert_eq!(SETUP_TIMEOUT, Duration::from_secs(900));
}
