//! The `ai` and `quota` owners are FN-2's live owner behind FN-3's port:
//! present only while FN-2's native routes own AI connections, over the same
//! instance those routes serve, with every home explicit.
use super::*;
use std::sync::Arc;

struct Transport;
impl codevalanche_ai_connections::HttpTransport for Transport {
    fn execute(
        &self,
        _: codevalanche_ai_connections::HttpRequest,
    ) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        Err(codevalanche_ai_connections::TransportError::Upstream)
    }
}
struct Custody;
impl codevalanche_ai_connections::SecretCustody for Custody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}
pub(crate) fn synthetic(profile: &Path, env: BTreeMap<String, String>) -> (Arc<AiConnections>, Context) {
    let context = Context::new(profile.into(), env, 0, Arc::new(Transport), Arc::new(Custody)).unwrap();
    (Arc::new(AiConnections::new(&context)), context)
}
fn home_env(home: &Path) -> BTreeMap<String, String> {
    BTreeMap::from([("HOME".to_owned(), home.to_string_lossy().into_owned())])
}

#[test]
fn every_home_is_explicit_and_a_named_one_is_kept() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let codex = temp.path().join("codex-test-home");
    let mut env = home_env(&home);
    env.insert("CODEX_HOME".into(), codex.to_string_lossy().into_owned());
    let (_, context) = synthetic(&temp.path().join("profile"), env);
    let context = explicit_homes(context).unwrap();
    assert_eq!(context.env("HOME"), home.to_str());
    assert_eq!(context.env("USERPROFILE"), home.to_str());
    assert_eq!(context.env("CODEX_HOME"), codex.to_str());
    assert_eq!(context.env("CLAUDE_CONFIG_DIR"), home.join(".claude").to_str());
    // An unnamed CODEX_HOME stays unnamed: each Codex program chooses it (separate history).
    let (_, unnamed) = synthetic(&temp.path().join("profile"), home_env(&home));
    assert_eq!(explicit_homes(unnamed).unwrap().env("CODEX_HOME"), None);
    // No home at all: no port, never the process's.
    let (_, bare) = synthetic(&temp.path().join("profile"), BTreeMap::new());
    assert!(explicit_homes(bare).is_none());
    let relative = BTreeMap::from([("HOME".to_owned(), "home".to_owned())]);
    let (_, relative) = synthetic(&temp.path().join("profile"), relative);
    assert!(explicit_homes(relative).is_none());
}

#[test]
fn the_port_is_built_over_fn2s_owner_with_explicit_homes() {
    let temp = tempfile::tempdir().unwrap();
    let (owner, context) = synthetic(&temp.path().join("profile"), home_env(&temp.path().join("home")));
    assert!(port(owner, context).is_some());
    // A context for another profile than the owner's is refused by FN-2.
    let (owner, _) = synthetic(&temp.path().join("profile"), home_env(&temp.path().join("home")));
    let (_, other) = synthetic(&temp.path().join("other"), home_env(&temp.path().join("home")));
    assert!(port(owner, other).is_none());
}

#[test]
fn without_fn2s_native_owner_there_is_no_ai_or_quota_owner() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let mut values = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".to_owned(), "fn3-ai-owner-test".to_owned()),
        ("HOME".to_owned(), temp.path().join("home").to_string_lossy().into_owned()),
    ]);
    assert!(ai_owner(&values).is_none());
    assert!(super::super::agents_owners_quota::quota_owner(&values).is_none());
    values.insert(crate::native_route_extensions::ai_connections::FLAG.into(), "1".into());
    assert!(ai_owner(&values).is_some());
    assert!(super::super::agents_owners_quota::quota_owner(&values).is_some());
    // The routes' owner is the one the port was built over.
    let borrowed: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let routes = crate::native_route_extensions::ai_connections::prepare(&borrowed).unwrap();
    let held = CONNECTIONS.lock().unwrap().clone().unwrap();
    assert!(Arc::ptr_eq(&routes, &held));
}
