include!("../src/configured/verification_deadline_tests.rs");

mod late_producers {
    use codevalanche_ai_connections::configured::observation::*;
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc,
        },
        time::{Duration, Instant},
    };
    #[derive(Clone)]
    struct Model {
        name: &'static str,
        dropped: Arc<AtomicBool>,
    }
    impl Drop for Model {
        fn drop(&mut self) {
            if self.name == "late" {
                self.dropped.store(true, Ordering::Release);
            }
        }
    }
    fn binding() -> Binding {
        Binding {
            provider_id: "fixture".into(),
            authority_generation: "fixture-generation".into(),
            explicit_scope: ExplicitScope {
                connection_id: "fixture-connection".into(),
                config_revision: Some(1),
                credential_ref: None,
                activation_id: Some("fixture-activation".into()),
                store_epoch: "fixture-epoch".into(),
                runtime_revision: "fixture-runtime".into(),
                policy_id: "fixture-policy".into(),
                policy_revision: 1,
                context: ScopeContext {
                    route_id: "fixture".into(),
                    method_id: "api_key".into(),
                    environment_id: "fixture".into(),
                    account_id: None,
                    selection_id: None,
                    scope_id: "fixture".into(),
                },
            },
        }
    }
    fn request(binding: &Binding, ticket: u64) -> Resolution {
        Resolution {
            binding: binding.clone(),
            ticket,
            budget_ms: Some(0),
            refresh: true,
            facet_only: false,
            verification: Some(VerificationRequest {
                intent: Intent::Verify,
                facet: "catalog",
                potentially_billable: false,
                effects: vec![Effect::Network],
            }),
        }
    }
    #[test]
    fn timed_out_producer_cannot_replace_its_terminal_receipt() {
        let catalog = Observations::new(60_000, 0, Arc::new(|| 1));
        let binding = binding();
        let dropped = Arc::new(AtomicBool::new(false));
        let (release, wait) = mpsc::sync_channel(1);
        let flag = dropped.clone();
        let initial = catalog.resolve(request(&binding, 1), move || {
            wait.recv().unwrap();
            Ok(Produced {
                probed: Probed::Complete(Model {
                    name: "late",
                    dropped: flag,
                }),
                outcome: Some(Outcome::Verified),
            })
        });
        assert_eq!(initial.verification.state, "checking");
        let expired = catalog.finish_timed_out(&binding, 1);
        assert_eq!(expired.verification.state, "failed");
        release.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert!(
            dropped.load(Ordering::Acquire),
            "late result must be discarded by its invalidated private token"
        );
        let current = catalog.read(&binding);
        assert_eq!(current.verification.state, "failed");
        assert!(current.value.is_none());
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let produced = calls.clone();
        let mut retry = request(&binding, 2);
        retry.budget_ms = Some(1000);
        let next = catalog.resolve(retry, move || {
            produced.fetch_add(1, Ordering::SeqCst);
            Ok(Produced {
                probed: Probed::Complete(Model {
                    name: "current",
                    dropped: Arc::new(AtomicBool::new(false)),
                }),
                outcome: Some(Outcome::Verified),
            })
        });
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "retry must execute a new observation"
        );
        assert_eq!(next.verification.state, "verified");
        assert!(next.value.is_some_and(|model| model.name == "current"));
    }
    #[test]
    fn stale_timeout_cannot_clear_a_newer_verification_or_activation() {
        let catalog = Observations::new(60_000, 1000, Arc::new(|| 1));
        let old = binding();
        let mut current = old.clone();
        current.authority_generation = "new-generation".into();
        current.explicit_scope.activation_id = Some("new-activation".into());
        let mut resolution = request(&current, 2);
        resolution.budget_ms = Some(1000);
        catalog.resolve(resolution, || {
            Ok(Produced {
                probed: Probed::Complete("current".to_owned()),
                outcome: Some(Outcome::Verified),
            })
        });
        catalog.finish_timed_out(&old, 1);
        let entry = catalog.read(&current);
        assert_eq!(entry.verification.state, "verified");
        assert_eq!(entry.observation_generation, 2);
        assert!(entry.value.as_deref() == Some("current"));
    }
}

// Run the existing protocol oracle on Windows too, without the unrelated
// Unix-only lib-test adapter compilation boundary.
use codevalanche_ai_connections::{configured, connections_runtime};
#[cfg(windows)]
mod oracle {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/l7c-connections-verification.rs"
    ));
}
