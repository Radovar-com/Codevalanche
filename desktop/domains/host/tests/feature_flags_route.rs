use codevalanche_desktop_host_domain::feature_flags::{FeatureFlagSignals, FeatureFlagsOwner};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Default)]
struct Remote(AtomicBool);
impl FeatureFlagSignals for Remote {
    fn remotely_disabled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[test]
fn route_uses_current_remote_authority_and_the_existing_file_format() {
    let worktree =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&worktree).unwrap();
    let profile = tempfile::tempdir_in(worktree).unwrap();
    let remote = Arc::new(Remote::default());
    let owner = FeatureFlagsOwner::new(
        Some(profile.path().join("feature-flags.json")),
        None,
        remote.clone(),
    );
    let response = owner.handle("PUT", r#"{"phoneCompanion":true}"#).unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.headers["Cache-Control"], "no-store, max-age=0");
    assert_eq!(
        response.body["flags"]["phoneCompanion"]["localChoice"],
        true
    );
    remote.0.store(true, Ordering::SeqCst);
    let response = owner.handle("GET", "").unwrap();
    assert_eq!(response.body["flags"]["phoneCompanion"]["source"], "remote");
    assert_eq!(response.body["flags"]["phoneCompanion"]["enabled"], false);
    assert_eq!(
        response.body["flags"]["phoneCompanion"]["localChoice"],
        true
    );
    assert!(owner.handle("POST", "{}").is_none());
}

#[test]
fn unavailable_profile_and_invalid_body_keep_distinct_public_errors() {
    let owner = FeatureFlagsOwner::new(None, None, Arc::new(Remote::default()));
    let invalid = owner.handle("PUT", "null").unwrap();
    assert_eq!(
        (invalid.status, invalid.body),
        (
            400,
            json!({"ok":false,"error":"feature_flags_request_invalid"})
        )
    );
    let unavailable = owner.handle("PUT", r#"{"phoneCompanion":false}"#).unwrap();
    assert_eq!(
        (unavailable.status, unavailable.body),
        (409, json!({"ok":false,"error":"feature_flags_unavailable"}))
    );
}
