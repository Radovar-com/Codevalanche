// Replays tests/fixtures/fn3-agent-runtime/managed-guard-node.json, which
// the retired managed-guard oracle wrote by running Node's real
// `captureCodevalancheDesktopManagedConnectionRunGuard` over real profile
// folders: what a run of a native slot or an account captures, whether a new
// prompt may be dispatched, and the source fence a send holds. Everything is
// synthetic.
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{os::unix::fs::PermissionsExt, sync::Arc};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/managed-guard-node.json"));

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("encryption_unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("encryption_unavailable".into())
    }
}
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}

fn apply(ctx: &mut Context, root: &Path, op: &[Value]) {
    let (user, home) = (root.join("user"), root.join("home"));
    let sub = |p: &str| p.replace("$U", &user.to_string_lossy()).replace("$HOME", &home.to_string_lossy());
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
            std::fs::write(&path, text(2)).unwrap();
            chmod(&path, op.get(3).and_then(Value::as_u64).unwrap_or(0o600) as u32);
        }
        "symlink" => std::os::unix::fs::symlink(sub(text(1)), abs(text(2))).unwrap(),
        "rm" => {
            let path = abs(text(1));
            if path.is_dir() {
                std::fs::remove_dir_all(&path).unwrap()
            } else if path.symlink_metadata().is_ok() {
                std::fs::remove_file(&path).unwrap()
            }
        }
        "env" => {
            if op[2].is_null() {
                ctx.env.remove(text(1));
            } else {
                ctx.env.insert(text(1).to_owned(), sub(text(2)));
            }
        }
        "lock" => {
            let digest: String = Sha256::digest(text(1).as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
            let file = user.join(format!("managed-connection-source-{digest}.lock"));
            std::fs::write(&file, text(2)).unwrap();
            chmod(&file, 0o600);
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

fn locks(user: &Path) -> usize {
    std::fs::read_dir(user).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("managed-connection-source-")).count()
}

include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

#[test]
fn every_frozen_run_guard_dispatches_and_fences_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let said = |answer: Result<(), &'static str>| json!(answer.err().unwrap_or("ran"));
    let mut wrong = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let folder = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
        let root = app_folder(folder.path());
        let user = root.join("user");
        for dir in [&user, &root.join("home")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let env = [("HOME", root.join("home")), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", user.clone())];
        let env = env.into_iter().map(|(k, v)| (k.to_owned(), v.display().to_string())).collect();
        let mut ctx = Context::new(user.clone(), env, 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
        for op in case["setup"].as_array().unwrap() {
            apply(&mut ctx, &root, op.as_array().unwrap());
        }
        let mut guard = RunGuard::capture(&ctx, "", None);
        for (step, result) in case["steps"].as_array().unwrap().iter().zip(case["results"].as_array().unwrap()) {
            for (name, value) in step["env"].as_object().into_iter().flatten() {
                apply(&mut ctx, &root, &[json!("env"), json!(name), value.clone()]);
            }
            for op in step["fs"].as_array().into_iter().flatten() {
                apply(&mut ctx, &root, op.as_array().unwrap());
            }
            if let Some(driver) = step["capture"]["driver"].as_str() {
                guard = RunGuard::capture(&ctx, driver, result["captured"]["legacy"].as_str());
            }
            let before = locks(&user);
            // Node's `adopt` held the source over a whole turn; `begin` is that hold here.
            let adopt = said(guard.begin().map(drop));
            let mut nested = Value::Null;
            let send = said(guard.send(|| nested = said(guard.send(|| ()))));
            let native = json!({
                "configuredConnectionId": guard.configured_connection_id(), "canDispatch": guard.can_dispatch_new_prompt(),
                "send": send, "nested": nested, "locksBefore": before, "locksAfter": locks(&user), "adopt": adopt,
            });
            let mut frozen = result.clone();
            frozen.as_object_mut().unwrap().retain(|name, _| name != "captured" && name != "changed");
            if native != frozen {
                wrong.push(format!("{}: {} {}\n  frozen {frozen}\n  native {native}", case["id"], step["label"], result["captured"]));
            }
        }
    }
    assert!(wrong.is_empty(), "{} answers differ:\n{}", wrong.len(), wrong.join("\n"));
}
