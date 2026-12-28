//! Byte-exact parity of the native Codex thread store with the frozen answers
//! of the removed TypeScript store.
use codevalanche_agent_runtime::runtime::plan_stores::codex_threads::{
    self as store, AccountIdentity, PathFlavor, ReadOptions, StoreEnv, ThreadIdentity,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn fixture() -> Value {
    let text = include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex_threads/node.json");
    serde_json::from_str(text).unwrap()
}

fn identity(value: &Value) -> ThreadIdentity {
    ThreadIdentity {
        account: AccountIdentity {
            driver_id: value["account"]["driverId"].as_str().unwrap().into(),
            account_ref: value["account"]["accountRef"].as_str().map(Into::into),
            credential_scope: value["account"]["credentialScope"].as_str().unwrap().into(),
        },
        model_id: value["modelId"].as_str().unwrap().into(),
        codex_home: value["codexHome"].as_str().unwrap().into(),
        connection_id: None,
    }
}

fn env_of(vars: &Value, platform: &str) -> StoreEnv {
    let vars: BTreeMap<String, String> = vars
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
        .collect();
    StoreEnv { vars, platform: platform.into(), flavor: PathFlavor::Posix, homedir: Some("/fallback-home".into()) }
}

fn binding_json(binding: &store::ThreadBinding) -> Value {
    json!({
        "connectionId": binding.connection_id, "driverId": binding.driver_id,
        "credentialFingerprint": binding.credential_fingerprint, "modelId": binding.model_id,
        "codexHomeId": binding.codex_home_id,
    })
}

fn entries(profile: &std::path::Path) -> Value {
    if !profile.exists() {
        return Value::Null;
    }
    let mut names: Vec<String> = std::fs::read_dir(profile)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .map(|name| {
            if name.starts_with("codex-threads.json.corrupt-") { "codex-threads.json.corrupt-*".into() } else { name }
        })
        .collect();
    names.sort();
    json!(names)
}

#[test]
fn native_run_options_follow_the_node_caller() {
    let fx = fixture();
    let codex = identity(&fx["identities"]["codexA"]);
    let api = identity(&fx["identities"]["apiKey"]);
    assert_eq!(ReadOptions::native_run(&codex), ReadOptions {
        require_bound_identity: true, allow_verified_model_switch: true,
    });
    assert_eq!(ReadOptions::native_run(&api), ReadOptions::native_run(&codex));
}

#[test]
fn windows_paths_follow_node_win32() {
    // Values from Node `path.win32.resolve` (absolute inputs).
    let w = PathFlavor::Windows;
    assert!(store::is_absolute(r"C:\x", w) && store::is_absolute("c:/x", w) && store::is_absolute(r"\\srv\share", w));
    assert!(!store::is_absolute("C:x", w) && !store::is_absolute("x", w));
    assert_eq!(store::resolve(r"C:\Users\A\..\B\.\codex\", w), r"C:\Users\B\codex");
    assert_eq!(store::resolve("c:/a//b/", w), r"c:\a\b");
    assert_eq!(store::resolve(r"C:\", w), r"C:\");
    assert_eq!(store::resolve(r"\\srv\share\a\..\b", w), r"\\srv\share\b");
    assert_eq!(store::resolve(r"\\srv\share", w), r"\\srv\share\");
}

#[test]
fn unwritable_store_is_an_error_not_success() {
    let root = tempfile::tempdir().unwrap();
    // The store path's parent is a regular file: mkdir fails, nothing is claimed.
    let blocker = root.path().join("blocker");
    std::fs::write(&blocker, "x").unwrap();
    let store_path = blocker.join("codex-threads.json");
    let mut env = env_of(&json!({"CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH": store_path.to_string_lossy()}), if cfg!(windows) { "win32" } else { "linux" });
    env.flavor = if cfg!(windows) { PathFlavor::Windows } else { PathFlavor::Posix };
    assert_eq!(store::resolve_store_path(&env).as_deref(), store_path.to_str());
    let fx = fixture();
    let who = identity(&fx["identities"]["codexA"]);
    assert!(store::upsert(&env, "w", "c", "t", Some(&who), Some("2026-10-29T12:00:00.000Z")).is_err());
}

/// Who a thread belongs to (account, model, home) and what is written for it:
/// digests and public ids, never the credential or a path.
#[test]
fn bindings_scopes_and_paths_match_the_frozen_answers() {
    let fx = fixture();
    for case in fx["bindings"].as_array().unwrap() {
        let who = identity(&fx["identities"][case["name"].as_str().unwrap()]);
        let derived = store::derive_binding_for(&who, PathFlavor::Posix).as_ref().map_or(Value::Null, binding_json);
        assert_eq!(derived, case["binding"], "{}", case["name"]);
    }
    for case in fx["connections"].as_array().unwrap() {
        assert_eq!(store::connection_id(case["driverId"].as_str().unwrap(), case["accountRef"].as_str()), case["connectionId"], "{case}");
    }
    let scopes = &fx["credentialScopes"];
    for key in ["apiKey", "apiKeyEmpty"] {
        assert_eq!(store::api_key_credential_scope(scopes[key]["key"].as_str().unwrap()), scopes[key]["scope"]);
    }
    let subscription = &scopes["subscription"];
    let part = |name: &str| subscription[name].as_str().unwrap();
    let file = store::file_identity(2049, 7654321, 4242, 33152, 1761739200123456789, 1761739201000000000, 0);
    let directory = store::directory_identity(2049, 1234567, 16832, 1761739200123456789);
    assert_eq!((file.as_str(), directory.as_str()), (part("fileIdentity"), part("directoryIdentity")));
    assert_eq!(store::subscription_credential_scope(part("accountId"), part("sha256"), &file, &directory), part("scope"));
    for case in fx["pathCases"].as_array().unwrap() {
        let env = env_of(&case["env"], case["platform"].as_str().unwrap_or("linux"));
        assert_eq!(store::resolve_store_path(&env).as_deref(), case["path"].as_str(), "{case}");
    }
}

/// Every operation of every frozen scenario: its answer, the exact bytes it
/// leaves in the store and the files beside it.
#[cfg(unix)]
#[test]
fn every_frozen_scenario_replays_with_the_same_answers_and_bytes() {
    let fx = fixture();
    let mut steps = 0;
    for scenario in fx["scenarios"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        let staging = profile.join(".tmp-private");
        let file = profile.join("codex-threads.json");
        if scenario["stagingDir"] == true {
            std::fs::create_dir_all(&staging).unwrap();
        }
        if let Some(initial) = scenario["initial"].as_str() {
            std::fs::create_dir_all(&profile).unwrap();
            std::fs::write(&file, initial).unwrap();
        }
        let env = env_of(&json!({"CODEVALANCHE_DESKTOP_USER_DATA_DIR": profile.to_str().unwrap()}), "linux");
        for (index, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let op = &step["op"];
            let who = op["identity"].as_str().map(|name| identity(&fx["identities"][name]));
            let word = |name: &str| op[name].as_str().unwrap_or("");
            let (w, c, thread) = (word("workspaceId"), word("conversationId"), word("threadId"));
            let bound = op["requireBoundIdentity"] == true;
            let record = |found: Option<store::ThreadRecord>| found.map_or(Value::Null, |r| r.to_json());
            let result = match word("op") {
                "upsert" => store::upsert(&env, w, c, thread, who.as_ref(), Some(word("now"))).map(record),
                "read" => {
                    let options = ReadOptions { require_bound_identity: bound, allow_verified_model_switch: op["allowVerifiedModelSwitch"] == true };
                    store::read(&env, w, c, who.as_ref(), options).map(record)
                }
                "lookup" => store::lookup(&env, w, c, who.as_ref(), bound).map(|found| {
                    json!({
                        "stored": found.stored.iter().map(|r| r.thread_id.as_str()).collect::<Vec<_>>(),
                        "resumable": found.resumable.map(|r| r.thread_id),
                        "refusal": found.refusal.map(store::Refusal::as_str),
                    })
                }),
                "appctx" => {
                    let context = Some(&op["applicationContext"]).filter(|v| !v.is_null());
                    store::update_application_context(&env, w, c, thread, who.as_ref().unwrap(), context).map(Value::from)
                }
                "delete" => store::delete(&env, w, c, who.as_ref()).map(Value::from),
                "checkout" => store::checkout(&env, w, c, thread, who.as_ref(), bound).map(Value::from),
                "restore" => store::restore(&env, &op["record"]).map(Value::from),
                other => panic!("unknown operation {other}"),
            };
            let result = result.map_or_else(|error| json!({"error": error.code}), |ok| json!({"ok": ok}));
            let at = format!("{} step {index}", scenario["name"]);
            assert_eq!(result, step["result"], "{at}");
            assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), step["file"].as_str(), "{at}: the store's bytes");
            assert_eq!(entries(&profile), step["entries"], "{at}: the files");
            if scenario["stagingDir"] == true {
                assert_eq!(entries(&staging), step["staging"], "{at}: nothing staged is left");
            }
            steps += 1;
        }
    }
    assert_eq!(steps, 112);
}

#[cfg(unix)]
fn store_in(profile: &std::path::Path) -> StoreEnv {
    env_of(&json!({"CODEVALANCHE_DESKTOP_USER_DATA_DIR": profile.to_str().unwrap()}), "linux")
}

/// Codex compacted a thread: the note that it already holds the app's context
/// is dropped wherever that same thread is stored, and nowhere else.
#[cfg(unix)]
#[test]
fn a_compacted_thread_forgets_its_context_in_every_row_of_it_and_only_there() {
    let root = tempfile::tempdir().unwrap();
    let env = store_in(root.path());
    let fx = fixture();
    let who = |name: &str| identity(&fx["identities"][name]);
    let context = json!({"valueSha256":"1".repeat(64),"bindingSha256":"2".repeat(64),"source":"additional_context"});
    let rows = [
        ("codexA", "c1", "same", true),
        ("codexAmodel2", "c1", "same", true),
        ("codexAmodel2", "another-chat", "same", true),
        ("codexA", "c2", "other-thread", false),
        ("codexAotherHome", "c1", "same", false),
        ("codexB", "c1", "same", false),
        ("apiKey", "c1", "same", false),
    ];
    for (name, chat, thread, _) in rows {
        store::upsert(&env, "w", chat, thread, Some(&who(name)), None).unwrap().unwrap();
        assert!(store::update_application_context(&env, "w", chat, thread, &who(name), Some(&context)).unwrap());
    }
    // A thread this conversation no longer has clears nothing.
    assert!(!store::update_application_context(&env, "w", "c1", "superseded", &who("codexA"), None).unwrap());
    let kept = |name: &str, chat: &str| {
        let options = ReadOptions { require_bound_identity: true, allow_verified_model_switch: false };
        store::read(&env, "w", chat, Some(&who(name)), options).unwrap().unwrap().application_context
    };
    assert!(rows.iter().all(|(name, chat, ..)| kept(name, chat).as_ref() == Some(&context)));
    assert!(store::update_application_context(&env, "w", "c1", "same", &who("codexA"), None).unwrap());
    for (name, chat, _, cleared) in rows {
        assert_eq!(kept(name, chat).is_none(), cleared, "{name} in {chat}: the row stays, its context note as said");
    }
}

/// Two conversations that write at the same moment both keep their thread.
#[cfg(unix)]
#[test]
fn threads_written_at_the_same_moment_are_all_kept() {
    let root = tempfile::tempdir().unwrap();
    let env = store_in(root.path());
    let who = identity(&fixture()["identities"]["codexA"]);
    std::thread::scope(|scope| {
        for chat in 0..12 {
            let (env, who) = (&env, &who);
            scope.spawn(move || store::upsert(env, "w", &format!("c{chat}"), &format!("t{chat}"), Some(who), None).unwrap());
        }
    });
    for chat in 0..12 {
        let found = store::read(&env, "w", &format!("c{chat}"), Some(&who), ReadOptions::native_run(&who)).unwrap();
        assert_eq!(found.unwrap().thread_id, format!("t{chat}"));
    }
}

/// A write that does not go through leaves the threads as they were, and no
/// half-written file beside them.
#[cfg(unix)]
#[test]
fn a_refused_write_leaves_the_earlier_threads_and_no_stray_file() {
    let root = tempfile::tempdir().unwrap();
    let (real, linked) = (root.path().join("real"), root.path().join("linked"));
    std::fs::create_dir(&real).unwrap();
    let who = identity(&fixture()["identities"]["codexA"]);
    store::upsert(&store_in(&real), "w", "c", "prior", Some(&who), None).unwrap();
    let before = std::fs::read(real.join("codex-threads.json")).unwrap();
    std::os::unix::fs::symlink(&real, &linked).unwrap();
    let refused = store::upsert(&store_in(&linked), "w", "c", "late", Some(&who), None).unwrap_err();
    assert_eq!(refused.code, store::ERR_WRITE_REFUSED);
    assert_eq!(std::fs::read(real.join("codex-threads.json")).unwrap(), before);
    assert_eq!(entries(&real), json!(["codex-threads.json"]));
}
