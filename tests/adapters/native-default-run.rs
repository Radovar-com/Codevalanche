//! L5e: the model-omitted native run replayed against Node's real
//! `captureCodevalancheDesktopNativeDefaultRun` (scripts/fn3/native-default-run-oracle.mts).
//! Each case is a list of steps over one profile folder: filesystem changes and calls (observe
//! the choice, capture a run, check a held lease again). The folder is built at the very path
//! Node used (the source reference hashes the home), and every call must answer the same lease
//! or the same refusal. Unix only: the folder modes and ownership are the ones the stores demand.
#![cfg(unix)]
use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::HashMap;
use std::sync::Arc;
use std::os::unix::fs::PermissionsExt;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/native-default-run-node.json"));

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}

fn apply(root: &Path, op: &[Value]) {
    let user = root.join("user");
    let sub = |p: &str| p.replace("$ROOT", &root.to_string_lossy()).replace("$U", &user.to_string_lossy());
    let abs = |p: &str| {
        let p = sub(p);
        if p.starts_with('/') { PathBuf::from(p) } else { user.join(p) }
    };
    let chmod = |p: &Path, mode: u32| std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    let text = |i: usize| op[i].as_str().unwrap();
    match text(0) {
        "mkdir" => {
            std::fs::create_dir_all(abs(text(1))).unwrap();
            chmod(&abs(text(1)), op.get(2).and_then(Value::as_u64).unwrap_or(0o700) as u32);
        }
        "write" => {
            let path = abs(text(1));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            // The same file is rewritten in place, as Node's `writeFileSync` does.
            std::fs::write(&path, text(2)).unwrap();
            chmod(&path, op.get(3).and_then(Value::as_u64).unwrap_or(0o600) as u32);
        }
        "rm" => {
            let path = abs(text(1));
            if path.is_dir() {
                std::fs::remove_dir_all(&path).unwrap()
            } else if path.symlink_metadata().is_ok() {
                std::fs::remove_file(&path).unwrap()
            }
        }
        "identity" => {
            let folder = user.join("configured-connection-identities");
            std::fs::create_dir_all(&folder).unwrap();
            chmod(&folder, 0o700);
            let file = folder.join(format!("{}.json", text(1)));
            std::fs::write(&file, format!("{{\"schemaVersion\":1,\"slot\":\"{}\",\"configuredConnectionId\":\"{}\"}}\n", text(1), text(2))).unwrap();
            chmod(&file, 0o600);
        }
        "account" => {
            let folder = user.join(if text(1) == "codex" { "codex-account-profiles" } else { "claude-account-profiles" });
            let account = folder.join(text(2));
            std::fs::create_dir_all(&account).unwrap();
            chmod(&folder, 0o700);
            chmod(&account, 0o700);
            let file = account.join("codevalanche-connection.json");
            std::fs::write(&file, format!("{{\"schemaVersion\":1,\"harnessId\":\"{}\",\"profileId\":\"{}\",\"configuredConnectionId\":\"{}\"}}\n", text(1), text(2), text(3))).unwrap();
            chmod(&file, 0o600);
        }
        other => panic!("unknown op {other}"),
    }
}

fn substitute(value: &Value, root: &Path) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace("$ROOT", &root.to_string_lossy()).replace("$U", &root.join("user").to_string_lossy())),
        Value::Array(items) => Value::Array(items.iter().map(|item| substitute(item, root)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), substitute(item, root))).collect()),
        other => other.clone(),
    }
}
fn scrub(value: Value, root: &Path) -> Value {
    serde_json::from_str(&value.to_string().replace(&root.to_string_lossy().into_owned(), "$ROOT")).unwrap()
}

fn context(root: &Path, extra: &Value) -> Context {
    let mut env = BTreeMap::new();
    env.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user").to_string_lossy().into_owned());
    for (name, value) in extra.as_object().into_iter().flatten() {
        env.insert(name.clone(), value.as_str().unwrap().to_owned());
    }
    Context::new(root.join("user"), env, 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(Offline)).unwrap()
}
