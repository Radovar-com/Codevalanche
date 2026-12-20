use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::sync::Arc;

struct Offline;

impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("no network")
    }
}

impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }

    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("no credential storage")
    }

    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("no credential reads")
    }
}

#[test]
fn s4_codex_home_resolves_qa_without_reading_fallback() {
    use crate::usage::history::codex_homes;
    let root = tempfile::tempdir().unwrap();
    let host = root.path().join("synthetic-external");
    let qa = root.path().join("creator-desktop-test");
    let isolated = qa.join("agent-home").join(".codex");
    fs::create_dir_all(&isolated).unwrap();
    fs::create_dir_all(&host).unwrap();
    let external_marker = host.join("sentinel");
    fs::write(&external_marker, b"synthetic fixture").unwrap();

    let mut ctx = Context::new(
        qa.join("live"),
        BTreeMap::from([
            ("USERPROFILE".to_owned(), host.display().to_string()),
            ("HOME".to_owned(), host.display().to_string()),
        ]),
        0,
        Arc::new(Offline),
        Arc::new(Offline),
    ).unwrap();
    for invalid in [None, Some(""), Some("relative"), host.to_str()] {
        if let Some(value) = invalid {
            ctx.env.insert("CODEX_HOME".into(), value.into());
        } else {
            ctx.env.remove("CODEX_HOME");
        }
        assert_eq!(shared_home(&ctx), None);
        assert_eq!(resolve(&ctx), None);
        assert!(codex_homes(&ctx).is_empty());
    }
    ctx.env.insert("CODEX_HOME".into(), isolated.display().to_string());
    assert_eq!(shared_home(&ctx), Some(isolated.clone()));
    assert_eq!(resolve(&ctx), Some(isolated.clone()));
    assert_eq!(codex_homes(&ctx), [isolated]);
    for alias in ["CODEVALANCHE_DESKTOP_CODEX_HOME", RUN_AUTH_SOURCE_HOME] {
        ctx.env.insert(alias.into(), host.display().to_string());
        assert_eq!(resolve(&ctx), None);
        assert!(codex_homes(&ctx).is_empty());
        ctx.env.remove(alias);
    }
    assert_eq!(fs::read(&external_marker).unwrap(), b"synthetic fixture");
}

#[test]
fn s4_codex_home_subscription_environment_drops_inherited_credentials_only_in_qa() {
    let root = tempfile::tempdir().unwrap();
    let env = BTreeMap::from([
        ("PATH".to_owned(), "synthetic-tools".to_owned()),
        ("OPENAI_API_KEY".to_owned(), "fixture-denied".to_owned()),
        ("codex_api_key".to_owned(), "fixture-denied".to_owned()),
        (RUN_AUTH_SOURCE_HOME.to_owned(), "fixture-denied".to_owned()),
    ]);
    let path = root.path().join("synthetic-codex");
    let qa = Context::new(
        root.path().join("creator-desktop-test-2").join("live"),
        env.clone(), 0, Arc::new(Offline), Arc::new(Offline),
    ).unwrap();
    let scrubbed = super::super::environment::codex_command_environment(&qa, &path);
    assert_eq!(scrubbed["PATH"], "synthetic-tools");
    for name in ["OPENAI_API_KEY", "codex_api_key", RUN_AUTH_SOURCE_HOME] {
        assert!(!scrubbed.contains_key(name));
    }
    let production = Context::new(
        root.path().join("production"),
        env, 0, Arc::new(Offline), Arc::new(Offline),
    ).unwrap();
    let ordinary = super::super::environment::codex_command_environment(&production, &path);
    assert_eq!(ordinary["OPENAI_API_KEY"], "fixture-denied");
}
