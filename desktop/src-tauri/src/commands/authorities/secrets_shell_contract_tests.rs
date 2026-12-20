//! The shell's half of credential custody: what the renderer bridge and the
//! shell's security-state authority accept from the custody crate. The custody
//! crate's own tests run in that crate, with no shell in sight.
use super::connections_store::ConnectionStore;
use super::secrets_custody::{mint_local_state, OsCryptCustody};
use super::secrets_store::{local_state_path, SecretCustody};
use crate::commands::security_state::{validate_request, validate_response};
use serde_json::json;
use std::path::Path;
use tempfile::tempdir;

struct FixtureCustody;
impl SecretCustody for FixtureCustody {
    fn encrypt(&self, value: &str) -> Option<Vec<u8>> {
        Some(format!("v10{value}").into_bytes())
    }
    fn decrypt(&self, value: &[u8]) -> Option<String> {
        String::from_utf8(value.get(3..)?.to_vec()).ok()
    }
}

fn list_is_accepted(store: &ConnectionStore) -> bool {
    validate_response("secrets.connectionsList", &json!({}), &store.list()).is_ok()
}

#[test]
fn stage7_actual_pending_dto_crosses_strict_renderer_bridge() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"bridge","providerId":"openai","label":"Bridge"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap();
    store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-bridge"}}), &FixtureCustody).unwrap();
    assert!(list_is_accepted(&store), "actual native DTO rejected by its renderer bridge");
    let mut invalid = store.list();
    invalid["connections"][0]["pendingMutationId"] = json!("bad id");
    assert!(validate_response("secrets.connectionsList", &json!({}), &invalid).is_err());
}

#[test]
fn a_cloud_connection_and_a_saved_key_hint_cross_the_bridge_and_a_forged_hint_does_not() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"cloud","providerId":"openai-compatible-cloud","label":"Cloud"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    let request = json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"runConfig":{"baseUrl":"https://cloud.example:8443/v7/","protocol":"chat_completions"}},"secret":{"operation":"set","value":"sk-proj-SYNTHETICsecretMIDDLE4f2a"}});
    assert!(validate_request("secrets.connectionPrepare", &request).is_ok());
    let prepared = store.prepare(&request, &FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
    assert_eq!(store.connection(&id).unwrap()["keyHint"]["lastFour"], "4f2a");
    assert!(list_is_accepted(&store));
    let mut forged = store.list();
    for hint in [json!({"lastFour":"0000","savedAt":"2026-11-02T10:00:00Z","full":"x"}), json!({"lastFour":"00000","savedAt":"2026-11-02T10:00:00Z"}),
        json!({"lastFour":"00 0","savedAt":"2026-11-02T10:00:00Z"}), json!({"lastFour":"0000","savedAt":"yesterday"})] {
        forged["connections"][0]["keyHint"] = hint.clone();
        assert!(validate_response("secrets.connectionsList", &json!({}), &forged).is_err(), "{hint}");
    }
}

#[cfg(windows)]
fn inherited_compatibility_profile() -> tempfile::TempDir {
    use std::os::windows::process::CommandExt;
    let profile = tempfile::tempdir().expect("own synthetic profile");
    let status = std::process::Command::new("C:/Windows/System32/icacls.exe")
        .arg(profile.path())
        .args(["/grant", "*S-1-5-11:(OI)(CI)(RX)"])
        .creation_flags(0x08000000)
        .output()
        .expect("fixture parent ACL");
    assert!(status.status.success());
    assert!(mint_local_state(profile.path()).expect("fixture mint"));
    profile
}
#[cfg(windows)]
fn restore_fixture_inheritance(profile: &Path) {
    use std::os::windows::process::CommandExt;
    let key = local_state_path(profile);
    let status = std::process::Command::new("C:/Windows/System32/icacls.exe")
        .arg(&key)
        .arg("/reset")
        .creation_flags(0x08000000)
        .output()
        .expect("fixture key inheritance");
    assert!(status.status.success());
    let observed = super::private_acl::inspect_path(&key).unwrap();
    assert!(!observed.dacl_protected);
}
#[cfg(windows)]
#[test]
fn legacy_inherited_key_actual_secrets_set_and_boot_environment_stay_compatible() {
    use super::safe_reset::{SafeResetAuthorityImpl, SafeResetConfig, SafeResetRoots};
    use super::security_state::{
        restart_required_reloader, unknown_sidecar_state, SecurityStateAuthorityImpl,
        SecurityStateConfig,
    };
    use std::sync::Arc;
    let profile = inherited_compatibility_profile();
    restore_fixture_inheritance(profile.path());
    let authority = SecurityStateAuthorityImpl::new(SecurityStateConfig {
        user_data_path: profile.path().into(),
        safe_reset: Arc::new(SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(
            SafeResetRoots {
                state_root: profile.path().into(),
                workspace_storage_root: profile.path().join("fixture-workspaces"),
                allowed_external_roots: vec![profile.path().into()],
                legacy_settings: None,
            },
        ))),
        sidecar_state: unknown_sidecar_state(),
        reload_secrets: restart_required_reloader(),
    });
    let response = authority.invoke(
        "secrets.set",
        &serde_json::json!({"providerId":"openai","value":"synthetic-provider-handler"}),
    );
    assert_eq!(
        response["ok"], true,
        "actual secrets.set refused legacy custody"
    );
    assert!(!response.to_string().contains("synthetic-provider-handler"));
    let stored = super::secrets_store::read_store(profile.path()).unwrap();
    let custody = OsCryptCustody::open(profile.path()).unwrap();
    let environment = super::secrets_store::resolve_secret_environment(&stored, &custody);
    assert_eq!(
        environment.env.get("OPENAI_API_KEY").map(String::as_str),
        Some("synthetic-provider-handler")
    );
    assert!(environment.errors.is_empty());
}

