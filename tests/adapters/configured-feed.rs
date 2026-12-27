// Replays tests/fixtures/fn3-agent-runtime/configured-feed-node.json, which
// scripts/fn3/configured-feed-oracle.mts wrote by running Node's real
// `withCodevalancheDesktopConfiguredConnections` (feed, projection and the real
// zod contract) over a real profile folder, a real runtime authority fed by
// private frames and the real scoped catalog resource. A case is a list of
// steps (folder setup, authority frames, observations, one call); every step
// must answer the same inventory, generation hash included. Everything is
// synthetic. The folder is fixed (the native source reference hashes the home
// it reads), and the login files' device, inode and times are pinned.
use super::*;
use crate::configured::{
    authentication::{self, Target},
    observation::{Catalog, CatalogModel, Effect, Intent, Outcome, Probed, Produced, Resolution, VerificationRequest},
    verification,
};
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/configured-feed-node.json"));
const START: i64 = 1_700_000_000_000;
const PLACEHOLDER: &str = "$inc";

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

fn id(n: u64) -> String {
    format!("cvconn_{n:08}-0000-4000-8000-{n:012}")
}

/// The ACP connections as the oracle read them with Node's store, handed in as the shell hands in its own.
/// They are read as [`J`]: the order Node gave the keys of an entry is part of the inventory's hash.
#[derive(Default)]
struct Recorded(Mutex<Option<J>>);
impl AcpSource for Recorded {
    fn read(&self, _: &Path) -> AcpSnapshot {
        let held = self.0.lock().unwrap();
        let Some(held) = held.as_ref() else { return AcpSnapshot { refreshing: false, state: "current", rows: Vec::new() } };
        let state = match jw::text(held, "state").unwrap() {
            "current" => "current",
            "stale" => "stale",
            "cold" => "cold",
            _ => "unavailable",
        };
        let rows = jw::array(held, "entries")
            .iter()
            .map(|e| AcpRow {
                agent_id: jw::text(e, "agentId").unwrap().to_owned(),
                connection_id: jw::text(e, "connectionId").unwrap().to_owned(),
                entry: e.get("entry").unwrap().clone(),
            })
            .collect();
        AcpSnapshot { refreshing: false, state, rows }
    }
}

fn with_incarnation(value: &Value, incarnation: &str) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|v| with_incarnation(v, incarnation)).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), if k == "incarnationId" && v == PLACEHOLDER { json!(incarnation) } else { with_incarnation(v, incarnation) }))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(target_os = "linux")]
fn apply_fs(ctx: &mut Context, root: &Path, op: &[Value]) {
    use std::os::unix::fs::PermissionsExt;
    let (user, home) = (root.join("user"), root.join("home"));
    let sub = |p: &str| p.replace("$U", &user.to_string_lossy()).replace("$HOME", &home.to_string_lossy());
    let abs = |p: &str| {
        let p = sub(p);
        if p.starts_with('/') {
            PathBuf::from(p)
        } else {
            user.join(p)
        }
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
        "chmod" => chmod(&abs(text(1)), op[2].as_u64().unwrap() as u32),
        "env" => {
            if op[2].is_null() {
                ctx.env.remove(text(1));
            } else {
                ctx.env.insert(text(1).to_owned(), sub(text(2)));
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

fn target_of(value: &Value) -> Target {
    let connection_id = value["configuredConnectionId"].as_str().unwrap().to_owned();
    match value["kind"].as_str().unwrap() {
        "native_slot" => Target::Slot { slot: SLOT_DEFINITIONS.iter().map(|d| d.0).find(|s| *s == value["slot"].as_str().unwrap()).unwrap(), connection_id },
        _ => Target::Managed { harness: if value["harnessId"] == "codex" { "codex" } else { "claude-code" }, profile_id: value["profileId"].as_str().unwrap().to_owned(), connection_id },
    }
}

fn models_of(value: &Value) -> Vec<CatalogModel> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|m| CatalogModel {
            id: m["id"].as_str().unwrap().to_owned(),
            source: m["source"].as_str().and_then(|s| tables::DESCRIPTOR_SOURCES.iter().copied().find(|d| *d == s)),
        })
        .collect()
}

/// Node's own scrub: the folder is `$R`, the environment hash a counter.
fn scrub(value: &Value, root: &Path) -> Value {
    let mut text = serde_json::to_string(value).unwrap().replace(&*root.to_string_lossy(), "$R");
    let (mut seen, mut out) = (Vec::<String>::new(), String::new());
    let key = "\"environmentId\":\"desktop-";
    while let Some(at) = text.find(key) {
        let start = at + key.len() - "desktop-".len();
        let hash: String = text[start..].chars().take_while(|c| *c != '"').collect();
        let index = seen.iter().position(|s| *s == hash).unwrap_or_else(|| {
            seen.push(hash.clone());
            seen.len() - 1
        });
        out.push_str(&text[..at]);
        out.push_str(&format!("\"environmentId\":\"$ENV{}\"", index + 1));
        text = text[start + hash.len() + 1..].to_owned();
    }
    out.push_str(&text);
    serde_json::from_str(&out).unwrap()
}

/// Where two answers first differ, as a path, so a failure names the field.
fn unstale(value: &mut Value) -> bool {
    match value {
        Value::Object(map) => {
            let mut changed = false;
            let is_key = map.get("kind").is_some_and(|kind| kind == "api_key");
            for (key, child) in map.iter_mut() {
                if key == "stateVector" {
                    if is_key {
                        continue;
                    }
                    for axis in ["auth", "probe", "catalog"] {
                        if child[axis]["freshness"] == "stale" {
                            child[axis]["freshness"] = Value::from("current");
                            changed = true;
                        }
                    }
                } else {
                    changed |= unstale(child);
                }
            }
            changed
        }
        Value::Array(items) => items.iter_mut().fold(false, |changed, item| unstale(item) | changed),
        _ => false,
    }
}

fn difference(left: &Value, right: &Value, path: &str) -> Option<String> {
    match (left, right) {
        (Value::Object(a), Value::Object(b)) => a.keys().chain(b.keys()).find_map(|k| match (a.get(k), b.get(k)) {
            (Some(x), Some(y)) => difference(x, y, &format!("{path}/{k}")),
            (x, y) => Some(format!("{path}/{k}: native {x:?} / node {y:?}")),
        }),
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => a.iter().zip(b).enumerate().find_map(|(i, (x, y))| difference(x, y, &format!("{path}/{i}"))),
        (a, b) if a == b => None,
        (a, b) => Some(format!("{path}: native {a} / node {b}")),
    }
}

fn kinds(value: &Value) -> Vec<(String, String)> {
    value["configuredConnectionInventory"]["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| (e["connectionId"].as_str().unwrap_or("").to_owned(), e["kind"].as_str().unwrap_or("").to_owned()))
        .collect()
}

#[cfg(target_os = "linux")]
/// Every `(connection, driver, nativeSourceRef)` a published model choice carries.
fn native_refs(value: &Value) -> Vec<(String, String, String)> {
    let mut found = Vec::new();
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::Object(map) => {
                if let (Some(reference), Some(connection), Some(driver)) = (value["options"]["nativeSourceRef"].as_str(), map.get("connectionId").and_then(Value::as_str), map.get("driverId").and_then(Value::as_str)) {
                    found.push((connection.to_owned(), driver.to_owned(), reference.to_owned()));
                }
                pending.extend(map.values());
            }
            Value::Array(items) => pending.extend(items),
            _ => {}
        }
    }
    found.sort();
    found.dedup();
    found
}

#[test]
#[cfg(unix)]
fn a_missing_identity_starts_one_migration_and_the_inventory_waits_for_it() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let expected = fixture["migration"].as_array().unwrap();
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = |p: &Path| std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700)).unwrap();
        perms(&root);
        for (folder, profile) in [("codex-account-profiles", "acct_00000001"), ("claude-account-profiles", "acct_00000002")] {
            std::fs::create_dir_all(root.join(folder).join(profile)).unwrap();
            perms(&root.join(folder));
            perms(&root.join(folder).join(profile));
        }
        std::fs::create_dir_all(root.join("home")).unwrap();
    }
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| START)));
    let feed = Feed::new(observer, Arc::new(RuntimeAuthority::new())).with_acp(Arc::new(Recorded::default())).with_platform("linux");
    let env: std::collections::BTreeMap<String, String> =
        [("HOME", root.join("home").to_string_lossy().into_owned()), ("PATH", "/usr/bin:/bin".into()), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", root.to_string_lossy().into_owned())]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect();
    let ctx = Context::new(root.clone(), env, START, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let providers: Vec<Value> = ["openai", "anthropic", "codex", "anthropic-cli", "gemini", "creator-local", "lmstudio", "openai-compatible-local", "zai-plan"]
        .iter()
        .map(|p| json!({"providerId": *p, "enabled": true}))
        .collect();
    let settings = json!({"providers": providers});
    let answer = fixture["cases"][0]["steps"][0]["answer"].clone();
    let summary = |value: &Value| {
        let mut kinds: Vec<String> = value["configuredConnectionInventory"]["entries"].as_array().into_iter().flatten().map(|e| e["kind"].as_str().unwrap().to_owned()).collect();
        kinds.sort();
        json!({"revalidating": value.get("revalidating").cloned().unwrap_or(Value::Null), "error": value.get("configuredConnectionInventoryError").cloned().unwrap_or(Value::Null),
            "kinds": kinds, "sources": value["configuredConnectionInventory"].get("sources").cloned().unwrap_or(Value::Null)})
    };
    let call = |read_only: bool| feed.publish(&ctx, answer.clone(), &settings, Options { read_only, retry_identity_migration: false, ..Default::default() });
    let shape = |step: &Value| {
        let mut s = step.clone();
        s.as_object_mut().unwrap().remove("step");
        s
    };
    assert_eq!(summary(&call(true)), shape(&expected[0]), "read only");
    assert_eq!(summary(&call(false)), shape(&expected[1]), "first call starts the migration");
    let wait = std::time::Instant::now();
    let account_files = ["codex-account-profiles/acct_00000001", "claude-account-profiles/acct_00000002"].map(|p| root.join(p).join("codevalanche-connection.json"));
    while wait.elapsed() < std::time::Duration::from_secs(10) && !(account_files.iter().all(|f| f.exists()) && root.join("configured-connection-identities/zcode-primary.json").exists()) {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    std::thread::sleep(std::time::Duration::from_millis(100));
    assert_eq!(summary(&call(false)), shape(&expected[2]), "after it settled");
    let mut identities: Vec<String> = std::fs::read_dir(root.join("configured-connection-identities")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    identities.sort();
    assert_eq!(json!(identities), expected[3]["identities"]);
    assert_eq!(json!(account_files.iter().map(|f| f.exists()).collect::<Vec<_>>()), expected[3]["accountFiles"]);
}

#[test]
#[cfg(unix)]
fn what_was_observed_on_disk_is_kept_for_the_same_generation_files_and_catalog() {
    use std::os::unix::fs::PermissionsExt;
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let private = |p: &Path, mode: u32| std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    let home = root.join("claude-account-profiles").join("acct_00000002");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    for folder in [&root, &root.join("claude-account-profiles"), &home] {
        private(folder, 0o700);
    }
    let write = |name: &str, text: &str| {
        let file = home.join(name);
        std::fs::write(&file, text).unwrap();
        private(&file, 0o600);
    };
    write("codevalanche-connection.json", "{\"schemaVersion\":1,\"harnessId\":\"claude-code\",\"profileId\":\"acct_00000002\",\"configuredConnectionId\":\"cvconn_00000002-0000-4000-8000-000000000002\"}\n");
    write(".credentials.json", "{\"synthetic\":true}");
    let sign_in = |email: &str| write(".claude.json", &json!({"oauthAccount": {"emailAddress": email}}).to_string());
    sign_in("first@example.test");
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| START)));
    let feed = Feed::new(observer, Arc::new(RuntimeAuthority::new())).with_acp(Arc::new(Recorded::default())).with_platform("linux");
    let env: std::collections::BTreeMap<String, String> =
        [("HOME", root.join("home").to_string_lossy().into_owned()), ("PATH", "/usr/bin:/bin".into()), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", root.to_string_lossy().into_owned())]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect();
    let ctx = Context::new(root.clone(), env, START, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let settings = json!({"providers": [{"providerId": "anthropic-cli", "enabled": true}]});
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let answer = fixture["cases"][0]["steps"][0]["answer"].clone();
    let publish = |revision: Option<&str>| {
        let options = Options { read_only: true, observation_revision: revision.map(str::to_owned), ..Default::default() };
        feed.publish(&ctx, answer.clone(), &settings, options)
    };
    // A caller that names no generation is never served from memory.
    let (a, b) = (publish(None), publish(None));
    assert_eq!(feed.observation_reads(), 2);
    assert_eq!(a, b);
    // One that names it reads once for the same generation, files and catalog.
    let first = publish(Some("generation-1"));
    assert_eq!(feed.observation_reads(), 3);
    assert_eq!(publish(Some("generation-1")), first);
    assert_eq!(feed.observation_reads(), 3, "the second call is a hit");
    // Another generation, another observation.
    publish(Some("generation-2"));
    assert_eq!(feed.observation_reads(), 4);
    // A sign-in replaced (the file's identity changed): the cached source is not served for it.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::remove_file(home.join(".claude.json")).unwrap();
    sign_in("second@example.test");
    let changed = publish(Some("generation-1"));
    assert_eq!(feed.observation_reads(), 5, "a changed file is a miss");
    assert_ne!(changed, first, "the published source reference follows the account");
    // A signed-out home, a new managed home: also misses.
    std::fs::remove_file(home.join(".credentials.json")).unwrap();
    publish(Some("generation-1"));
    assert_eq!(feed.observation_reads(), 6);
    let sibling = root.join("claude-account-profiles").join("acct_00000003");
    std::fs::create_dir_all(&sibling).unwrap();
    private(&sibling, 0o700);
    publish(Some("generation-1"));
    assert_eq!(feed.observation_reads(), 7);
    // Sixteen are kept, the oldest goes first.
    for n in 0..16 {
        publish(Some(&format!("later-{n}")));
    }
    let before = feed.observation_reads();
    publish(Some("later-15"));
    assert_eq!(feed.observation_reads(), before, "a recent one is kept");
    publish(Some("generation-1"));
    assert_eq!(feed.observation_reads(), before + 1, "the oldest was evicted");
}

/// 1.1.69.7 live: the shell wires no ACP source, and the inventory said its agents were
/// "unavailable", so "Your AIs" kept "Some connection information is out of date" for ever.
/// A feed without that source leaves `agents` out of `sources`; one with it still reports it.
#[test]
#[cfg(unix)]
fn a_feed_without_an_agents_source_does_not_report_one() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::create_dir_all(root.join("home")).unwrap();
    }
    let env: std::collections::BTreeMap<String, String> =
        [("HOME", root.join("home").to_string_lossy().into_owned()), ("PATH", "/usr/bin:/bin".into()), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", root.to_string_lossy().into_owned())]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect();
    let ctx = Context::new(root.clone(), env, START, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let settings = json!({"providers": []});
    let answer = json!({"ok": true, "models": [], "connections": []});
    let sources = |feed: &Feed| {
        let value = feed.publish(&ctx, answer.clone(), &settings, Options { read_only: true, retry_identity_migration: false, ..Default::default() });
        value["configuredConnectionInventory"]["sources"].clone()
    };
    let without = Feed::new(Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| START))), Arc::new(RuntimeAuthority::new())).with_platform("linux");
    let with = Feed::new(Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| START))), Arc::new(RuntimeAuthority::new()))
        .with_acp(Arc::new(Recorded::default()))
        .with_platform("linux");
    let bare = sources(&without);
    assert!(bare.is_object(), "an inventory is published: {bare}");
    assert_eq!(bare.get("agents"), None, "no agents source, no agents state: {bare}");
    assert_eq!(sources(&with)["agents"], json!("current"));
}

/// "Your AIs" reads whether a local server is reachable from its catalog axis. With the server off the app keeps
/// the models it named before, and that kept list was published as a server that answers.
#[test]
#[cfg(unix)]
fn a_local_server_that_stopped_answering_is_not_published_as_discovered() {
    use std::os::unix::fs::PermissionsExt;
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().canonicalize().unwrap();
    let private = |path: &Path, mode: u32| std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    let identities = root.join("configured-connection-identities");
    std::fs::create_dir_all(&identities).unwrap();
    std::fs::create_dir_all(root.join("home")).unwrap();
    private(&root, 0o700);
    private(&identities, 0o700);
    let file = identities.join("lmstudio.json");
    std::fs::write(&file, format!("{{\"schemaVersion\":1,\"slot\":\"lmstudio\",\"configuredConnectionId\":\"{}\"}}\n", id(7))).unwrap();
    private(&file, 0o600);
    let env: std::collections::BTreeMap<String, String> =
        [("HOME", root.join("home").to_string_lossy().into_owned()), ("PATH", "/usr/bin:/bin".into()), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", root.to_string_lossy().into_owned())]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect();
    let ctx = Context::new(root.clone(), env, START, Arc::new(NoNetwork), Arc::new(Offline)).unwrap();
    let settings = json!({"providers": [{"providerId": "lmstudio", "enabled": true}]});
    let feed = Feed::new(Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| START))), Arc::new(RuntimeAuthority::new())).with_platform("linux");
    let catalog = |state: &str, error: Value| {
        let answer = json!({"ok": true, "connections": [], "models": [{"id": "lmstudio:m", "label": "m", "source": "live-discovery"}],
            "providerCatalogs": [{"providerId": "lmstudio", "state": state, "error": error, "modelCount": 1}]});
        let value = feed.publish(&ctx, answer, &settings, Options { read_only: true, ..Default::default() });
        let entry = value["configuredConnectionInventory"]["entries"].as_array().unwrap().iter().find(|entry| entry["driverId"] == "lmstudio").expect("lm studio entry").clone();
        assert_eq!(entry["modelReferences"].as_array().unwrap().len(), 1, "its models stay listed: {entry}");
        (entry["stateVector"]["catalog"]["state"].clone(), entry["stateVector"]["catalog"]["freshness"].clone())
    };
    assert_eq!(catalog("fresh", Value::Null), (json!("discovered"), json!("current")));
    assert_eq!(catalog("stale", json!("lmstudio_discovery_degraded")), (json!("stale"), json!("stale")));
}
