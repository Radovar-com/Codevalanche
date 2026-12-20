use crate::SecretCustody;
use std::collections::BTreeMap;
#[test]
fn windows_uses_the_existing_dpapi_oscrypt_format_in_an_isolated_profile() {
    let root=tempfile::tempdir().unwrap();
    let custody=super::NativeCustody::open(root.path(),true).unwrap();
    let encrypted=custody.encrypt("synthetic-provider-test-secret").unwrap();
    assert!(encrypted.starts_with(b"v10"));
    assert!(!encrypted.windows(b"synthetic-provider-test-secret".len()).any(|window|window==b"synthetic-provider-test-secret"));
    let reopened=super::NativeCustody::open(root.path(),false).unwrap();
    assert_eq!(reopened.decrypt(&encrypted).unwrap(),"synthetic-provider-test-secret");
    let mut changed=encrypted.clone();*changed.last_mut().unwrap()^=1;
    assert!(reopened.decrypt(&changed).is_err());
    assert!(!format!("{custody:?}").contains("synthetic-provider-test-secret"));
}
#[test]
fn native_provider_store_keeps_the_original_disk_schema_and_exposes_metadata_only() {
    let root=tempfile::tempdir().unwrap();
    let custody=super::NativeCustody::open(root.path(),true).unwrap();
    let entry=super::secrets_store::StoredSecret::new("openai".into(),custody.encrypt("test-value-only").unwrap(),Some("2026-10-28T00:00:00.000Z".into()));
    let path=super::secrets_store::write_store(root.path(),&[entry]).unwrap();
    assert!(path.ends_with("auth/creator-desktop-secrets.json"));
    let document=std::fs::read_to_string(path).unwrap();
    assert!(!document.contains("test-value-only"));
    let environment=super::read_provider_environment(root.path()).unwrap();
    assert_eq!(environment.get("OPENAI_API_KEY").map(String::as_str),Some("test-value-only"));
    let metadata=super::provider_metadata(root.path()).unwrap().to_string();
    assert!(!metadata.contains("test-value-only"));
    assert!(metadata.contains("encrypted_local"));
}
#[test]
fn one_invalid_or_empty_blob_does_not_hide_another_valid_provider(){
 let root=tempfile::tempdir().unwrap();let custody=super::NativeCustody::open(root.path(),true).unwrap();
 let entries=[super::secrets_store::StoredSecret::new("openai".into(),custody.encrypt("synthetic-valid").unwrap(),None),super::secrets_store::StoredSecret::new("anthropic".into(),b"invalid-ciphertext".to_vec(),None),super::secrets_store::StoredSecret::new("gemini".into(),custody.encrypt("").unwrap(),None)];
 super::secrets_store::write_store(root.path(),&entries).unwrap();let environment=super::read_provider_environment(root.path()).unwrap();
 assert_eq!(environment,BTreeMap::from([("OPENAI_API_KEY".into(),"synthetic-valid".into())]));
}
