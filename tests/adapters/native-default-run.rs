//! L5e: the model-omitted native run replayed against Node's real
//! `captureCodevalancheDesktopNativeDefaultRun` (the retired native-default-run oracle).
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

/// The folder Node used is one for the whole machine: it is made anew for each case and taken away at the end.
struct Folder(PathBuf);
impl Folder {
    fn new(root: &str) -> Self {
        let root = PathBuf::from(root);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("user")).unwrap();
        std::fs::set_permissions(root.join("user"), std::fs::Permissions::from_mode(0o700)).unwrap();
        Self(root)
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn every_frozen_default_run_is_captured_and_checked_the_same() {
    const ACCOUNT: &str = "cvconn_00000105-0000-4000-8000-000000000105";
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut wrong = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let folder = Folder::new(fixture["root"].as_str().unwrap());
        let root = folder.0.as_path();
        // Node put the folder's own number on the disk into a source reference, so its value
        // was new on every run. What counts is whether two runs name the same source.
        let mut sources: [Vec<Value>; 2] = Default::default();
        let mut leases: HashMap<String, NativeDefaultRun> = HashMap::new();
        for (step, results) in case["steps"].as_array().unwrap().iter().zip(case["results"].as_array().unwrap()) {
            for op in step["fs"].as_array().into_iter().flatten() {
                apply(root, op.as_array().unwrap());
            }
            for (at, (call, frozen)) in step["calls"].as_array().unwrap().iter().zip(results.as_array().unwrap()).enumerate() {
                let given = substitute(&call["input"], root);
                let ctx = context(root, &given["env"]);
                let text = |name: &str| given[name].as_str().map(str::to_owned);
                let input = match call["raw"].as_str() {
                    Some(raw) => Input {
                        choice: serde_json::from_str(&raw.replace("%A", ACCOUNT)).unwrap(),
                        driver_id: "anthropic-cli".into(),
                        harness_id: "claude-code".into(),
                        workspace_root: None,
                        command: Some(root.join("official-cli-fixture.exe").to_string_lossy().into_owned()),
                    },
                    None => Input {
                        choice: given["choice"].clone(),
                        driver_id: text("driverId").unwrap_or_default(),
                        harness_id: text("harnessId").unwrap_or_default(),
                        workspace_root: text("workspaceRoot"),
                        command: text("command"),
                    },
                };
                let native = match call["call"].as_str().unwrap() {
                    "observe" => json!({"ok": observe_choice(&ctx, given["connectionId"].as_str().unwrap(), &input.driver_id, &input.harness_id)}),
                    "capture" => match NativeDefaultRun::capture(&ctx, &input) {
                        Err(error) => json!({"error": error}),
                        Ok(run) => {
                            let shown = json!({"ok": {
                                "connectionId": run.connection_id(), "choice": run.choice(), "legacyConnectionId": run.legacy_connection_id(),
                                "sourceReference": run.source_reference(), "accountScope": run.account_scope(), "env": run.env(), "frozen": true,
                            }});
                            if let Some(name) = call["name"].as_str() {
                                leases.insert(name.to_owned(), run);
                            }
                            shown
                        }
                    },
                    _ => match leases[call["name"].as_str().unwrap()].assert_current() {
                        Ok(()) => json!({"ok": true}),
                        Err(error) => json!({"error": error}),
                    },
                };
                let (mut native, mut frozen) = (scrub(native, root), frozen.clone());
                for (answer, seen) in [&mut native, &mut frozen].into_iter().zip(&mut sources) {
                    let Some(reference) = answer["ok"].get_mut("sourceReference") else { continue };
                    assert!(reference.as_str().is_some_and(|text| text.starts_with("ns1_")));
                    let at = seen.iter().position(|known| known == reference).unwrap_or_else(|| {
                        seen.push(reference.clone());
                        seen.len() - 1
                    });
                    *reference = json!(at);
                }
                frozen.as_object_mut().unwrap().remove("changed");
                if native != frozen {
                    wrong.push(format!("{}: {} #{at}\n  frozen {frozen}\n  native {native}", case["id"], step["label"]));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} answers differ:\n{}", wrong.len(), wrong.join("\n"));
}
