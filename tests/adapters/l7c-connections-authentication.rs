// Replays tests/fixtures/fn7-l7c/connections-authentication-node.json, which
// holds the frozen answers of Node's real route over a real profile directory
// with fake provider CLIs. Each step does the same filesystem setup in a
// temporary folder with fake CLIs of its own, sends the same body, and must
// answer with the same status and bytes, launch the CLIs with the same
// arguments, working directory and environment, and leave the same files
// behind. Every file and credential here is synthetic.
//
// Hashes of file identities and of the temporary root are written as
// $ENV<n>, $EPOCH<n>, $RT<n>, $AG<n> in order of first appearance, so that
// equality between steps is still compared; the derivation itself is compared
// over fixed sources (the "descriptors" table).
use crate::{
    configured::{
        authentication::{self, Observer, Source, Target},
        observation::Catalog,
    },
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::Path,
    sync::Arc,
};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-authentication-node.json"));
const NOW: i64 = 1_700_000_000_000;
const SH: &str = r#"#!/bin/sh
d="$(dirname "$0")"
n="$(basename "$0")"
{
  echo "--call $n"
  echo "cwd=$PWD"
  for a in "$@"; do echo "arg=$a"; done
  env | LC_ALL=C sort | sed 's/^/env=/'
} >> "$d/calls.log"
if [ -f "$d/mode-$n" ]; then
  code="$(head -n 1 "$d/mode-$n")"
  tail -n +2 "$d/mode-$n"
  exit "$code"
fi
"#;
/// Set by the npm launcher the Node script is run through, which the native launch does not use.
const LAUNCHER_ONLY: [&str; 2] = ["CODEX_MANAGED_PACKAGE_ROOT", "ELECTRON_RUN_AS_NODE"];
const VOLATILE_ENV: [&str; 4] = ["PWD", "OLDPWD", "SHLVL", "_"];

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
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

fn text<'a>(value: &'a Value, index: usize) -> &'a str {
    value[index].as_str().unwrap_or_else(|| panic!("op string {index}"))
}
fn mode_of(value: &Value, index: usize, default: u32) -> u32 {
    value.get(index).and_then(Value::as_u64).map_or(default, |n| n as u32)
}

struct Fixture {
    root: std::path::PathBuf,
    env: BTreeMap<String, String>,
}
impl Fixture {
    fn new(root: &Path) -> Self {
        let root = fs::canonicalize(root).unwrap();
        for dir in ["user", "home", "tools"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::set_permissions(root.join("user"), fs::Permissions::from_mode(0o700)).unwrap();
        for cli in ["claude", "codex"] {
            let file = root.join("tools").join(cli);
            fs::write(&file, SH).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let tools = root.join("tools");
        let env = BTreeMap::from([
            ("HOME".to_owned(), root.join("home").display().to_string()),
            ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user").display().to_string()),
            ("CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(), tools.join("claude").display().to_string()),
            ("CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH".to_owned(), tools.join("claude-auth-verification.json").display().to_string()),
            ("FN2_CODEX_EXECUTABLE".to_owned(), tools.join("codex").display().to_string()),
        ]);
        Self { root, env }
    }
    fn user(&self) -> std::path::PathBuf {
        self.root.join("user")
    }
    fn sub(&self, value: &str) -> String {
        value.replace("$U", &self.user().display().to_string()).replace("$HOME", &self.root.join("home").display().to_string())
    }
    fn abs(&self, value: &str) -> std::path::PathBuf {
        let s = self.sub(value);
        if value == "." {
            self.user()
        } else if s.starts_with('/') {
            s.into()
        } else {
            self.user().join(s)
        }
    }
    fn apply(&mut self, op: &Value) {
        match text(op, 0) {
            "mkdir" => {
                let at = self.abs(text(op, 1));
                fs::create_dir_all(&at).unwrap();
                fs::set_permissions(&at, fs::Permissions::from_mode(mode_of(op, 2, 0o700))).unwrap();
            }
            "write" => {
                let at = self.abs(text(op, 1));
                fs::create_dir_all(at.parent().unwrap()).unwrap();
                fs::write(&at, text(op, 2)).unwrap();
                fs::set_permissions(&at, fs::Permissions::from_mode(mode_of(op, 3, 0o600))).unwrap();
            }
            "symlink" => symlink(self.sub(text(op, 1)), self.abs(text(op, 2))).unwrap(),
            "link" => fs::hard_link(self.abs(text(op, 1)), self.abs(text(op, 2))).unwrap(),
            "rm" => {
                let at = self.abs(text(op, 1));
                match fs::symlink_metadata(&at) {
                    Ok(m) if m.is_dir() => fs::remove_dir_all(&at).unwrap(),
                    Ok(_) => fs::remove_file(&at).unwrap(),
                    Err(_) => {}
                }
            }
            "chmod" => fs::set_permissions(self.abs(text(op, 1)), fs::Permissions::from_mode(mode_of(op, 2, 0))).unwrap(),
            "env" => match op[2].as_str() {
                Some(value) => {
                    self.env.insert(text(op, 1).to_owned(), self.sub(value));
                }
                None => {
                    self.env.remove(text(op, 1));
                }
            },
            "mode" => {
                let code = op[2].as_i64().unwrap();
                fs::write(self.root.join("tools").join(format!("mode-{}", text(op, 1))), format!("{code}\n{}", text(op, 3))).unwrap();
            }
            "identity" => {
                let (slot, id) = (text(op, 1), text(op, 2));
                let store = self.user().join("configured-connection-identities");
                fs::create_dir_all(&store).unwrap();
                fs::set_permissions(&store, fs::Permissions::from_mode(0o700)).unwrap();
                let file = store.join(format!("{slot}.json"));
                fs::write(&file, format!("{{\"schemaVersion\":1,\"slot\":\"{slot}\",\"configuredConnectionId\":\"{id}\"}}\n")).unwrap();
                fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
            }
            "account" => {
                let (harness, profile, id) = (text(op, 1), text(op, 2), text(op, 3));
                let folder = if harness == "codex" { "codex-account-profiles" } else { "claude-account-profiles" };
                let home = self.user().join(folder).join(profile);
                fs::create_dir_all(&home).unwrap();
                fs::set_permissions(self.user().join(folder), fs::Permissions::from_mode(0o700)).unwrap();
                fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
                let file = home.join("codevalanche-connection.json");
                fs::write(&file, format!("{{\"schemaVersion\":1,\"harnessId\":\"{harness}\",\"profileId\":\"{profile}\",\"configuredConnectionId\":\"{id}\"}}\n")).unwrap();
                fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
            }
            other => panic!("unknown op {other}"),
        }
    }
    fn context(&self) -> Context {
        Context::new(self.user(), self.env.clone(), NOW, Arc::new(Offline), Arc::new(Offline)).unwrap()
    }
}

#[derive(Default)]
struct Labels {
    seen: Vec<String>,
}
impl Labels {
    fn of(&mut self, prefix: &str, value: &str) -> String {
        let at = self.seen.iter().position(|v| v == value).unwrap_or_else(|| {
            self.seen.push(value.to_owned());
            self.seen.len() - 1
        });
        format!("${prefix}{}", at + 1)
    }
}
/// Replaces `"<key>":"<value>"` where the value starts with `lead` and runs to the closing quote.
fn relabel_key(body: &str, key: &str, lead: &str, prefix: &str, labels: &mut Labels) -> String {
    let needle = format!("\"{key}\":\"{lead}");
    let mut out = String::new();
    let mut rest = body;
    while let Some(at) = rest.find(&needle) {
        let value_start = at + key.len() + 4;
        let end = rest[value_start..].find('"').map(|n| value_start + n).unwrap();
        out.push_str(&rest[..value_start]);
        out.push_str(&labels.of(prefix, &rest[value_start..end]));
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}
#[derive(Default)]
struct AllLabels {
    env: Labels,
    epoch: Labels,
    rt: Labels,
    ag: Labels,
}
impl AllLabels {
    fn apply(&mut self, body: &str) -> String {
        let body = relabel_key(body, "environmentId", "desktop-", "ENV", &mut self.env);
        let body = relabel_key(&body, "storeEpoch", "configured-auth-", "EPOCH", &mut self.epoch);
        let body = relabel_key(&body, "runtimeRevision", "native-auth-", "RT", &mut self.rt);
        relabel_key(&body, "authorityGeneration", "", "AG", &mut self.ag)
    }
}

fn calls(tools: &Path, root: &str) -> Vec<Value> {
    let file = tools.join("calls.log");
    let Ok(log) = fs::read_to_string(&file) else { return Vec::new() };
    fs::remove_file(&file).unwrap();
    log.split("--call ")
        .filter(|block| !block.is_empty())
        .map(|block| {
            let lines: Vec<&str> = block.lines().filter(|l| !l.is_empty()).collect();
            let mut env = serde_json::Map::new();
            let mut args = Vec::new();
            let mut cwd = String::new();
            for line in &lines[1..] {
                if let Some(v) = line.strip_prefix("cwd=") {
                    cwd = v.replace(root, "$R");
                } else if let Some(v) = line.strip_prefix("arg=") {
                    args.push(Value::String(v.replace(root, "$R")));
                } else if let Some(v) = line.strip_prefix("env=") {
                    let (k, value) = v.split_once('=').unwrap();
                    if !VOLATILE_ENV.contains(&k) {
                        env.insert(k.to_owned(), Value::String(value.replace(root, "$R")));
                    }
                }
            }
            serde_json::json!({"cli": lines[0], "cwd": cwd, "args": args, "env": env})
        })
        .collect()
}
fn listing(dir: &Path) -> Vec<String> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) {
        let full = if rel.is_empty() { dir.to_owned() } else { dir.join(rel) };
        let mut names: Vec<String> = fs::read_dir(&full).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        for name in names {
            let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let meta = fs::symlink_metadata(dir.join(&r)).unwrap();
            let kind = if meta.file_type().is_symlink() { "l" } else if meta.is_dir() { "d" } else { "f" };
            out.push(format!("{kind} {:o} {r}", meta.mode() & 0o777));
            if meta.is_dir() {
                walk(dir, &r, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    out.into_iter().filter(|f| !(f.contains(" elsewhere.") || f.contains(" real.") || f.ends_with("/real.json"))).collect()
}
fn marker(tools: &Path) -> Value {
    fs::read_to_string(tools.join("claude-auth-verification.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .map_or(Value::Null, |m| serde_json::json!({"version": m["version"], "state": m["state"]}))
}

fn target_of(name: &str) -> Target {
    const CODEX: &str = "cvconn_00000000-0000-4000-8000-000000000001";
    const CLAUDE: &str = "cvconn_00000000-0000-4000-8000-000000000002";
    const CODEX_ACCT: &str = "cvconn_00000000-0000-4000-8000-000000000003";
    const CLAUDE_ACCT: &str = "cvconn_00000000-0000-4000-8000-000000000004";
    match name {
        "codexProfile" => Target::Managed { harness: "codex", profile_id: "acct_0000000a".into(), connection_id: CODEX_ACCT.into() },
        "claudeProfile" => Target::Managed { harness: "claude-code", profile_id: "acct_0000000b".into(), connection_id: CLAUDE_ACCT.into() },
        "codexSlot" => Target::Slot { slot: "codex-primary", connection_id: CODEX.into() },
        "claudeSlot" => Target::Slot { slot: "claude-primary", connection_id: CLAUDE.into() },
        other => panic!("target {other}"),
    }
}
fn optional(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}
#[test]
fn the_receipt_binding_is_derived_as_nodes_observer_derives_it() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let rows = fixture["descriptors"].as_array().unwrap();
    assert_eq!(rows.len(), 48);
    for row in rows {
        let input = &row["input"];
        let target = target_of(row["target"].as_str().unwrap());
        let revision = &input["policyRevision"];
        let source = Source {
            provider_id: if input["providerId"] == "codex" { "codex" } else { "anthropic-cli" },
            connection_id: input["connectionId"].as_str().unwrap().into(),
            source_key: input["sourceKey"].as_str().unwrap().into(),
            fingerprint: optional(&input["fingerprint"]),
            subject: optional(&input["subject"]),
            credential_present: input["credentialPresent"].as_bool().unwrap(),
            environment_id: input["environmentId"].as_str().unwrap().into(),
            managed_revision: input["managedRevision"].as_u64().unwrap(),
            // A value that is not a safe non-negative integer is never one the derivation accepts.
            policy_revision: revision.as_u64().unwrap_or(u64::MAX),
            detached: false,
        };
        let described = authentication::describe(&target, Some(&source));
        let label = format!("{} {}", row["target"], row["source"]);
        match (&row["described"], described) {
            (Value::Null, None) => {}
            (expected, Some(binding)) => {
                let scope = &binding.explicit_scope;
                let actual = serde_json::json!({
                    "providerId": binding.provider_id,
                    "explicitScope": serde_json::from_str::<Value>(&scope.key()).unwrap(),
                    "authorityGeneration": binding.authority_generation,
                });
                assert_eq!(&actual, expected, "{label}");
            }
            (expected, None) => panic!("{label}: Node described {expected}, native refused"),
        }
    }
}

/// Where the native route answers otherwise than the recording, on purpose.
/// What is listed is what it answers today: status, state, error, CLI launches.
/// The primary Codex slot is only ever the app's own folder, never the
/// terminal's `~/.codex` or `CODEX_HOME`, so none of those reads as signed in.
#[rustfmt::skip]
const NATIVE_ANSWERS: [(&str, usize, u16, &str, Option<&str>, usize); 13] = [
    ("request-gates", 16, 409, "unavailable", Some("configured_authentication_context_changed"), 0),
    ("request-gates", 17, 409, "unavailable", Some("configured_authentication_context_changed"), 0),
    ("request-gates", 21, 200, "deferred", None, 0),
    ("lookup-and-policy", 3, 200, "deferred", None, 0),
    // The CLI failed or said nothing readable: asked once more, then no verdict (the recording: signed out).
    ("codex-managed", 5, 200, "inconclusive", None, 2),
    ("codex-managed", 6, 200, "inconclusive", None, 2),
    ("codex-slot", 0, 200, "inconclusive", None, 1),
    ("codex-slot", 1, 200, "inconclusive", None, 1),
    ("codex-slot", 2, 200, "inconclusive", None, 1),
    ("codex-slot", 3, 200, "inconclusive", None, 1),
    ("codex-slot", 4, 200, "inconclusive", None, 1),
    ("codex-slot", 5, 200, "failed", None, 1),
    ("codex-slot", 6, 200, "failed", None, 1),
];
/// The recording ran every case in one process, so its observation numbers
/// continue from case to case; both sides are counted from the case's first.
fn renumbered(body: &str, first: &mut Option<u64>) -> String {
    const KEY: &str = "\"observationGeneration\":";
    let Some(at) = body.find(KEY).map(|at| at + KEY.len()) else { return body.to_owned() };
    let end = at + body[at..].find(|c: char| !c.is_ascii_digit()).unwrap();
    let number: u64 = body[at..end].parse().unwrap();
    let first = *first.get_or_insert(number);
    format!("{}{}{}", &body[..at], number - first, &body[end..])
}
/// A CLI launch without what only the Node launcher set, and without the
/// server's own folder, which the recording could not name.
fn launches(recorded: &Value) -> Vec<Value> {
    let mut calls = recorded.as_array().unwrap().clone();
    for call in &mut calls {
        let env = call["env"].as_object_mut().unwrap();
        // The fake CLI's own address, and Node's second name for the CODEX_HOME that is compared.
        for name in LAUNCHER_ONLY.into_iter().chain(["FN2_CODEX_EXECUTABLE", "CODEVALANCHE_DESKTOP_CODEX_HOME"]) {
            env.remove(name);
        }
        if call["cli"] == "claude" {
            call.as_object_mut().unwrap().remove("cwd");
        }
    }
    calls
}
#[test]
fn every_recorded_request_is_answered_as_recorded() {
    let recording: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = recording["cases"].as_array().unwrap();
    assert_eq!(cases.iter().map(|case| case["steps"].as_array().unwrap().len()).sum::<usize>(), 93);
    let mut native_answers = 0;
    for case in cases {
        let name = case["id"].as_str().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let mut fixture = Fixture::new(folder.path());
        let (root, tools) = (fixture.root.display().to_string(), fixture.root.join("tools"));
        let observer = Observer::new(Catalog::new(60_000, 30_000, Arc::new(|| NOW)));
        let (mut labels, mut first, mut recorded_first) = (AllLabels::default(), None, None);
        let results = case["results"].as_array().unwrap();
        for (index, (step, expected)) in case["steps"].as_array().unwrap().iter().zip(results).enumerate() {
            for op in step["fs"].as_array().into_iter().flatten() {
                fixture.apply(op);
            }
            let reply = authentication::serve(&fixture.context(), &observer, step["body"].as_str().unwrap().as_bytes());
            let calls = launches(&Value::Array(calls(&tools, &root)));
            let at = format!("{name} step {index} {}", step["label"]);
            let body = renumbered(&labels.apply(&reply.body), &mut first);
            assert_eq!(marker(&tools), expected["marker"], "{at}");
            // The app's own Codex folder, made on first use, is not in the recording.
            let files: Vec<_> = listing(&fixture.user()).into_iter().filter(|file| !file.contains(" providers")).collect();
            assert_eq!(serde_json::json!(files), expected["files"], "{at}");
            if let Some((_, _, status, state, error, count)) = NATIVE_ANSWERS.iter().find(|row| (row.0, row.1) == (name, index)) {
                native_answers += 1;
                let body: Value = serde_json::from_str(&body).unwrap();
                assert_eq!((reply.status, &body["authentication"], &body["error"]), (*status, &serde_json::json!(state), &serde_json::json!(error)), "{at}");
                assert_eq!(calls.len(), *count, "{at}");
                let home = if name == "codex-slot" { "$R/user/providers/codex-subscription" } else { "$R/user/codex-account-profiles/acct_0000000a" };
                assert!(calls.iter().all(|call| call["env"]["CODEX_HOME"] == home && call["cwd"] == home), "{at}: {calls:?}");
                continue;
            }
            assert_eq!(serde_json::json!(reply.status), expected["status"], "{at}");
            assert_eq!(serde_json::json!(reply.no_store.then_some("no-store")), expected["cacheControl"], "{at}");
            assert_eq!(body, renumbered(expected["body"].as_str().unwrap(), &mut recorded_first), "{at}");
            assert_eq!(calls, launches(&expected["calls"]), "{at}");
        }
    }
    assert_eq!(native_answers, NATIVE_ANSWERS.len());
}

/// A fixture with both managed accounts signed in, each in its own folder.
fn signed_in(root: &Path) -> Fixture {
    let recording: Value = serde_json::from_str(FIXTURE).unwrap();
    let case = recording["cases"].as_array().unwrap().iter().find(|case| case["id"] == "both-and-defaults").unwrap();
    let mut fixture = Fixture::new(root);
    for op in case["steps"][0]["fs"].as_array().unwrap() {
        fixture.apply(op);
    }
    fixture
}
fn observer() -> Observer {
    Observer::new(Catalog::new(60_000, 30_000, Arc::new(|| NOW)))
}

#[test]
fn an_unexpected_revision_or_a_cancelled_check_verifies_nothing() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let folder = tempfile::tempdir().unwrap();
    let ctx = signed_in(folder.path()).context();
    let asked = Arc::new(AtomicUsize::new(0));
    let check = |observer: &Observer, revision: Option<u64>, abort: Option<Arc<AtomicBool>>, during: bool| {
        let (asked, flag) = (asked.clone(), abort.clone());
        observer.observe_with(&ctx, &target_of("codexProfile"), revision, abort, Arc::new(move |_| {
            asked.fetch_add(1, Ordering::SeqCst);
            if let Some(flag) = flag.as_ref().filter(|_| during) {
                flag.store(true, Ordering::SeqCst);
            }
            true
        }))
    };
    // The same account, asked for its own revision, verifies.
    assert!(check(&observer(), Some(0), None, false));
    assert!(check(&observer(), None, Some(Arc::default()), false));
    assert_eq!(asked.swap(0, Ordering::SeqCst), 2);
    // Another revision, or a check cancelled before it began, never asks the CLI.
    let refused = observer();
    assert!(!check(&refused, Some(1), None, false));
    assert!(!check(&refused, None, Some(Arc::new(AtomicBool::new(true))), false));
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    assert!(refused.evidence(&ctx, &target_of("codexProfile")).is_none());
    // Cancelled while the CLI answers: its yes counts for nothing.
    assert!(!check(&refused, None, Some(Arc::default()), true));
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    assert!(refused.evidence(&ctx, &target_of("codexProfile")).is_none_or(|evidence| evidence.state != "verified"));
}

#[test]
fn a_managed_profile_is_only_its_own_well_named_folder() {
    let folder = tempfile::tempdir().unwrap();
    let mut fixture = signed_in(folder.path());
    let ctx = fixture.context();
    for (name, home) in [("codexProfile", "codex-account-profiles/acct_0000000a"), ("claudeProfile", "claude-account-profiles/acct_0000000b")] {
        assert_eq!(authentication::resolve_source(&ctx, &target_of(name)).unwrap().home, fixture.user().join(home));
    }
    const CONNECTION: &str = "cvconn_00000000-0000-4000-8000-000000000055";
    for (harness, parent, file) in [
        ("codex", "codex-account-profiles", "auth.json"),
        ("claude-code", "claude-account-profiles", ".credentials.json"),
    ] {
        let good = if harness == "codex" { "acct_0000000a" } else { "acct_0000000b" };
        for profile in ["acct_0000000c", "acct_0000000A", "acct_0000000g", "acct_0000000", "acct_00000000a", "0000000a", "../elsewhere"] {
            // A complete signed-in folder with its own record: after the first, only the name is wrong.
            fixture.apply(&serde_json::json!(["account", harness, profile, CONNECTION]));
            fs::copy(fixture.user().join(parent).join(good).join(file), fixture.user().join(parent).join(profile).join(file)).ok();
            let target = Target::Managed { harness, profile_id: profile.into(), connection_id: CONNECTION.into() };
            assert_eq!(authentication::resolve_source(&ctx, &target).is_some(), profile == "acct_0000000c", "{harness} {profile}");
        }
        // One account's folder is never read for another connection.
        let borrowed = Target::Managed { harness, profile_id: good.into(), connection_id: "cvconn_00000000-0000-4000-8000-000000000001".into() };
        assert!(authentication::resolve_source(&ctx, &borrowed).is_none(), "{harness}");
    }
}

#[test]
fn a_sign_in_file_with_two_names_or_past_its_limit_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let fixture = signed_in(folder.path());
    let ctx = fixture.context();
    let resolves = |name: &str| authentication::resolve_source(&ctx, &target_of(name)).is_some();
    let claude = fixture.user().join("claude-account-profiles/acct_0000000b");
    for file in [".credentials.json", ".claude.json"] {
        let second = fixture.root.join("second-name");
        fs::hard_link(claude.join(file), &second).unwrap();
        assert!(!resolves("claudeProfile"), "{file} with two names");
        fs::remove_file(&second).unwrap();
        assert!(resolves("claudeProfile"), "{file} alone");
    }
    // Trailing spaces keep both documents valid: only the size changes.
    let codex = fixture.user().join("codex-account-profiles/acct_0000000a/auth.json");
    for (name, file) in [("codexProfile", codex), ("claudeProfile", claude.join(".credentials.json"))] {
        let text = fs::read_to_string(&file).unwrap();
        for (bytes, accepted) in [(1024 * 1024, true), (1024 * 1024 + 1, false)] {
            fs::write(&file, format!("{text}{}", " ".repeat(bytes - text.len()))).unwrap();
            assert_eq!(resolves(name), accepted, "{name} {bytes}");
        }
    }
}

#[test]
fn a_relative_codex_home_is_never_used() {
    let folder = tempfile::tempdir().unwrap();
    let mut fixture = Fixture::new(folder.path());
    assert_eq!(crate::accounts::codex_home::shared_home(&fixture.context()), Some(fixture.root.join("home/.codex")));
    fixture.apply(&serde_json::json!(["env", "CODEX_HOME", "$HOME/named"]));
    assert_eq!(crate::accounts::codex_home::shared_home(&fixture.context()), Some(fixture.root.join("home/named")));
    fixture.apply(&serde_json::json!(["env", "CODEX_HOME", "relative/home"]));
    let ctx = fixture.context();
    assert_eq!(crate::accounts::codex_home::shared_home(&ctx), None);
    assert_eq!(crate::accounts::codex_home::resolve(&ctx), None);
}
