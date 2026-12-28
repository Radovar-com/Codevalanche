// Replays tests/fixtures/fn7-l7c/connections-login-node.json, which
// the retired connections-login oracle wrote by running Node's real login route
// functions over a temporary profile with fake CLIs. Each case replays its steps against
// the native owner in its own temporary profile with fake CLIs of its own, and must answer
// what Node answered, leave the records, leases and profile homes Node left, and start the
// CLIs with the arguments, working directory and identity-bearing environment Node used.
// The runtime authority's inventory is published exactly as the oracle published it.
use crate::{connections_runtime::RuntimeAuthority, domain::AiConnections, wire::WireRequest, Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-login-node.json"));
const NOW: u64 = 1_700_000_000_000;
const SH: &str = r#"#!/bin/sh
d="$(dirname "$0")"
n="$(basename "$0")"
sub=""; for a in "$@"; do sub="${sub}_$a"; done; sub="${sub#_}"
{
  echo "--call $n"
  echo "cwd=$PWD"
  for a in "$@"; do echo "arg=$a"; done
  env | LC_ALL=C sort | sed 's/^/env=/'
} >> "$d/calls.log"
f="$d/script-$n-$sub"
if [ -f "$f" ]; then
  kind="$(head -n 1 "$f")"
  tail -n +2 "$f"
  if [ -f "$d/effect-$n-$sub" ]; then d="$d" sh "$d/effect-$n-$sub"; fi
  case "$kind" in
    stay) exec sleep 60 ;;
    exit1) exit 1 ;;
    *) exit 0 ;;
  esac
fi
"#;
const KEPT_ENV: [&str; 5] = ["CODEX_HOME", "CODEVALANCHE_DESKTOP_CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "HOME"];
const SESSIONS: [(&str, &str, &str); 2] = [("A", "tenant-a", "user-a"), ("B", "tenant-a", "user-b")];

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
const INCARNATION: &str = "11111111-1111-4111-8111-111111111111";

fn sha(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
fn owner_hash(who: &str) -> String {
    let (_, tenant, user) = SESSIONS.iter().find(|s| s.0 == who).unwrap();
    sha(&crate::flows::common::session_key(tenant, user))
}
#[derive(Clone, Default)]
struct Labels {
    flows: Vec<String>,
    conns: Vec<String>,
    by_request: BTreeMap<u64, (String, String)>,
}
fn find_all<'a>(text: &'a str, matches: impl Fn(&str) -> bool + 'a, len: usize, prefix: &'a str) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    let bytes = text.as_bytes();
    let mut at = 0;
    while at + prefix.len() + len <= bytes.len() {
        if text.is_char_boundary(at) && text[at..].starts_with(prefix) && text.is_char_boundary(at + prefix.len() + len) && matches(&text[at + prefix.len()..at + prefix.len() + len]) {
            found.push((at, text[at..at + prefix.len() + len].to_owned()));
            at += prefix.len() + len;
        } else {
            at += 1;
        }
    }
    found
}
fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36 && b.iter().enumerate().all(|(i, &c)| if matches!(i, 8 | 13 | 18 | 23) { c == b'-' } else { c.is_ascii_hexdigit() && !c.is_ascii_uppercase() })
}
impl Labels {
    fn label(&mut self, text: &str) -> String {
        let mut out = text.to_owned();
        for (_, id) in find_all(text, is_uuid, 36, "cvconn_") {
            if !id.starts_with("cvconn_00000000-0000-4000-8000-0000") {
                if !self.conns.contains(&id) {
                    self.conns.push(id.clone());
                }
                let n = self.conns.iter().position(|c| *c == id).unwrap() + 1;
                out = out.replace(&id, &format!("$CONN{n}"));
            }
        }
        let mut plain = Vec::new();
        for start in 0..text.len().saturating_sub(35) {
            if text.is_char_boundary(start) && text.is_char_boundary(start + 36) && is_uuid(&text[start..start + 36]) && !(start >= 7 && &text[start - 7..start] == "cvconn_") {
                plain.push(text[start..start + 36].to_owned());
            }
        }
        for id in plain {
            if id.starts_with("00000000-0000-4000-8000-0000") {
                continue;
            }
            if !self.flows.contains(&id) {
                self.flows.push(id.clone());
            }
            let n = self.flows.iter().position(|c| *c == id).unwrap() + 1;
            out = out.replace(&id, &format!("$FLOW{n}"));
        }
        out
    }
    fn resolve(&self, text: &str) -> String {
        let mut out = String::new();
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == '$' && i + 1 < chars.len() && (chars[i + 1] == 'F' || chars[i + 1] == 'C') && i + 2 < chars.len() && chars[i + 2].is_ascii_digit() {
                let mut j = i + 2;
                while j < chars.len() && chars[j].is_ascii_digit() {
                    j += 1;
                }
                let n: u64 = chars[i + 2..j].iter().collect::<String>().parse().unwrap();
                match self.by_request.get(&n) {
                    Some((flow, conn)) => out.push_str(if chars[i + 1] == 'F' { flow } else { conn }),
                    None => out.extend(&chars[i..j]),
                }
                i = j;
            } else {
                out.push(chars[i]);
                i += 1;
            }
        }
        out
    }
    fn learn(&mut self, payload: &str, body: &str) {
        let request = payload
            .find("00000000-0000-4000-8000-")
            .filter(|_| payload.contains("requestId"))
            .and_then(|at| payload[at + 24..at + 36].parse::<u64>().ok());
        let setup = serde_json::from_str::<Value>(body).ok().map(|v| v["flow"].clone());
        if let (Some(n), Some(setup)) = (request, setup) {
            if let (Some(flow), Some(conn)) = (setup["flowId"].as_str(), setup["configuredConnectionId"].as_str()) {
                self.by_request.insert(n, (flow.to_owned(), conn.to_owned()));
            }
        }
    }
}

fn apply(root: &Path, env: &mut BTreeMap<String, String>, op: &Value, labels: &Labels) {
    let (user, home, tools) = (root.join("user"), root.join("home"), root.join("tools"));
    let sub = |p: &str| p.replace("$U", &user.display().to_string()).replace("$HOME", &home.display().to_string()).replace("$T", &tools.display().to_string());
    let abs = |p: &str| {
        let s = sub(p);
        if s.starts_with('/') { PathBuf::from(s) } else { user.join(s) }
    };
    let a = op[1].as_str().unwrap_or("");
    match op[0].as_str().unwrap() {
        "mkdir" => {
            fs::create_dir_all(abs(a)).unwrap();
            fs::set_permissions(abs(a), fs::Permissions::from_mode(op[2].as_u64().unwrap_or(0o700) as u32)).unwrap();
        }
        "write" => {
            fs::create_dir_all(abs(a).parent().unwrap()).unwrap();
            fs::write(abs(a), op[2].as_str().unwrap()).unwrap();
            fs::set_permissions(abs(a), fs::Permissions::from_mode(op[3].as_u64().unwrap_or(0o600) as u32)).unwrap();
        }
        "rm" => {
            let path = abs(a);
            if path.is_dir() { let _ = fs::remove_dir_all(&path); } else { let _ = fs::remove_file(&path); }
        }
        "env" => {
            match op[2].as_str() {
                Some(value) => env.insert(a.to_owned(), sub(value)),
                None => env.remove(a),
            };
        }
        "script" => {
            let (b, c, d, e) = (op[2].as_str().unwrap(), op[3].as_str().unwrap(), op[4].as_str().unwrap(), op[5].as_str().unwrap());
            fs::write(tools.join(format!("script-{a}-{b}")), format!("{c}\n{d}")).unwrap();
            let effect = tools.join(format!("effect-{a}-{b}"));
            if e.is_empty() { let _ = fs::remove_file(&effect); } else { fs::write(&effect, e).unwrap(); }
        }
        "flow" => {
            let spec = &op[3];
            let owner = owner_hash(op[2].as_str().unwrap());
            let connection = spec["connection"].as_str().map(|c| labels.resolve(c));
            let dir = user.join("connection-login-flows");
            fs::create_dir_all(&dir).unwrap();
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
            // Written in the order the oracle wrote it: the key order of a record is part of what is compared.
            let text = |v: &Value| v.to_string();
            let record = format!(
                "{{\"schemaVersion\":1,\"ownerHash\":{},\"requestId\":{},\"requestFingerprint\":{},\"flowId\":{},\"profileId\":{},\"configuredConnectionId\":{},\"harnessId\":{},\"state\":{},\"phase\":{},\"error\":null,\"createdAt\":{NOW},\"updatedAt\":{NOW}}}",
                text(&json!(owner)), text(&json!(a)), text(&json!("f".repeat(64))), text(&spec["flowId"]), text(&spec["profile"]), text(&json!(connection)), text(&spec["harness"]), text(&spec["state"]), text(&spec["phase"])
            );
            fs::write(dir.join(format!("{owner}_{a}.json")), format!("{record}\n")).unwrap();
            fs::set_permissions(dir.join(format!("{owner}_{a}.json")), fs::Permissions::from_mode(0o600)).unwrap();
            if spec["lease"] == true {
                let name = format!("{}-{}.lease", spec["harness"].as_str().unwrap(), spec["profile"].as_str().unwrap());
                let lease = format!("{{\"schemaVersion\":1,\"ownerHash\":{},\"flowId\":{}}}", text(&json!(owner)), text(&spec["flowId"]));
                fs::write(dir.join(&name), format!("{lease}\n")).unwrap();
                fs::set_permissions(dir.join(&name), fs::Permissions::from_mode(0o600)).unwrap();
            }
        }
        other => panic!("unknown op {other}"),
    }
}

fn calls(tools: &Path, root: &str) -> Vec<Value> {
    let file = tools.join("calls.log");
    let Ok(log) = fs::read_to_string(&file) else { return Vec::new() };
    let norm = |t: &str| t.replace(root, "$R");
    log.split("--call ")
        .filter(|block| !block.is_empty())
        .map(|block| {
            let lines: Vec<&str> = block.lines().filter(|l| !l.is_empty()).collect();
            let (mut env, mut args, mut cwd) = (serde_json::Map::new(), Vec::new(), String::new());
            for line in lines.iter().skip(1) {
                if let Some(v) = line.strip_prefix("cwd=") {
                    cwd = norm(v);
                } else if let Some(v) = line.strip_prefix("arg=") {
                    args.push(json!(norm(v)));
                } else if let Some(v) = line.strip_prefix("env=") {
                    let (k, value) = v.split_once('=').unwrap_or((v, ""));
                    if KEPT_ENV.contains(&k) {
                        env.insert(k.to_owned(), json!(norm(value)));
                    }
                }
            }
            json!({"cli": lines.first(), "cwd": cwd, "args": args, "env": env})
        })
        .collect()
}

fn key_order(text: &str) -> String {
    crate::configured::ojson::parse_wtf(text).map(|v| v.entries().iter().map(|(k, _)| k.to_string()).collect::<Vec<_>>().join(",")).unwrap_or_default()
}
fn records(user: &Path, labels: &mut Labels) -> Value {
    let dir = user.join("connection-login-flows");
    let Ok(read) = fs::read_dir(&dir) else { return Value::Null };
    let mut names: Vec<String> = read.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let owners: Vec<(String, &str)> = SESSIONS.iter().map(|s| (owner_hash(s.0), s.0)).collect();
    let shown = |text: String, labels: &mut Labels| {
        let mut text = labels.label(&text);
        for (hash, who) in &owners {
            text = text.replace(hash.as_str(), &format!("$OWNER_{who}"));
        }
        text
    };
    Value::Array(
        names
            .into_iter()
            .map(|name| {
                let raw = fs::read_to_string(dir.join(&name)).unwrap_or_default();
                let mut value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String("unreadable".into()));
                let order = if value.is_object() { key_order(&raw) } else { "".to_owned() };
                if let Some(object) = value.as_object_mut() {
                    if let Some(fp) = object.get("requestFingerprint").and_then(|v| v.as_str()).map(str::to_owned) {
                        let harness = object["harnessId"].as_str().unwrap_or("").to_owned();
                        let own = object["configuredConnectionId"].as_str().map(str::to_owned);
                        for connection in [None, own.clone()] {
                            for alias in [None, Some("Work"), Some("Personal"), Some("Other")] {
                                let mut text = String::from("{\"harnessId\":");
                                crate::configured::ojson::write_string(&mut text, &harness);
                                text.push_str(",\"configuredConnectionId\":");
                                match &connection {
                                    Some(c) => crate::configured::ojson::write_string(&mut text, c),
                                    None => text.push_str("null"),
                                }
                                text.push_str(",\"alias\":");
                                match alias {
                                    Some(a) => crate::configured::ojson::write_string(&mut text, a),
                                    None => text.push_str("null"),
                                }
                                text.push('}');
                                if fp == sha(&text) {
                                    object.insert("requestFingerprint".into(), json!(format!("$FP:{}-connection:{}-alias", if connection.is_none() { "no" } else { "own" }, alias.unwrap_or("no"))));
                                }
                            }
                        }
                    }
                }
                let text = shown(value.to_string(), labels);
                json!([shown(name, labels), serde_json::from_str::<Value>(&text).unwrap(), order])
            })
            .collect(),
    )
}
fn mode(path: &Path) -> String {
    format!("{:o}", fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777)
}
/// Every profile home under the two account roots: its files, the small JSON ones with their text.
fn profiles(user: &Path, labels: &mut Labels) -> Value {
    let owners: Vec<(String, &str)> = SESSIONS.iter().map(|s| (owner_hash(s.0), s.0)).collect();
    let mut out = serde_json::Map::new();
    for root in ["codex-account-profiles", "claude-account-profiles"] {
        let Ok(read) = fs::read_dir(user.join(root)) else { continue };
        let mut names: Vec<String> = read.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let home = user.join(root).join(&name);
            let mut files = serde_json::Map::new();
            let mut list: Vec<String> = fs::read_dir(&home).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            list.sort();
            for file in list {
                let full = home.join(&file);
                let plain = fs::symlink_metadata(&full).unwrap().is_file();
                let mut text = None;
                if plain && file.ends_with(".json") && file != "auth.json" && file != ".claude.json" {
                    let mut t = fs::read_to_string(&full).unwrap();
                    for (hash, who) in &owners {
                        t = t.replace(hash.as_str(), &format!("$OWNER_{who}"));
                    }
                    text = Some(labels.label(&t));
                }
                // Divergence, on purpose: Node writes the alias file with the process umask (0644); the native
                // profile writer keeps every file of a profile private (0600). Nothing reads it by mode.
                let shown = if file == "codevalanche-profile.json" && mode(&full) == "600" { "644".to_owned() } else { mode(&full) };
                files.insert(file, json!({"mode": shown, "text": text}));
            }
            out.insert(format!("{root}/{name}"), json!({"mode": mode(&home), "files": files}));
        }
    }
    Value::Object(out)
}

include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/l7c_flow_run.rs"));

#[test]
fn every_frozen_login_flow_answers_and_leaves_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let authority = Arc::new(RuntimeAuthority::with_incarnation(INCARNATION));
    let publish = |body: &Value| {
        let reply = authority.publish_bytes(body.to_string().replace("$INC", INCARNATION).as_bytes());
        assert_eq!(reply.status, 200, "{}", reply.body);
    };
    let mut published = false;
    let mut wrong = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let folder = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
        let root = app_folder(folder.path());
        let (user, tools, shown) = (root.join("user"), root.join("tools"), root.display().to_string());
        let mut env = stage(&root);
        let context = |env: &BTreeMap<String, String>| Context::new(user.clone(), env.clone(), NOW as i64, Arc::new(Offline), Arc::new(Offline)).unwrap();
        let owner = AiConnections::new(&context(&env)).with_runtime_authority(authority.clone()).with_flow_clock(Arc::new(|| NOW)).with_flow_cwd(root.clone());
        let mut labels = Labels::default();
        for (at, (step, result)) in case["steps"].as_array().unwrap().iter().zip(case["results"].as_array().unwrap()).enumerate() {
            for publication in step["auth"].as_array().into_iter().flatten() {
                if !std::mem::replace(&mut published, true) {
                    publish(&fixture["snapshot"]);
                }
                publish(publication);
            }
            for op in step["fs"].as_array().into_iter().flatten() {
                apply(&root, &mut env, op, &labels);
            }
            let _ = fs::remove_file(tools.join("calls.log"));
            let ctx = context(&env);
            let field = |value: &Value, names: &[&str]| Value::Object(names.iter().map(|n| (n.to_string(), value[*n].clone())).collect());
            let names = ["status", "contentType", "cacheControl", "body"];
            let answer = answered(&owner, &ctx, "/api/codevalanche-desktop/connections/login", &step["call"], &mut labels, &field(result, &names));
            let left = ["records", "profiles", "calls"];
            let frozen = own_homes(field(result, &left));
            let native = settled(&frozen, &mut labels, |labels| own_homes(json!({"records": records(&user, labels), "profiles": profiles(&user, labels), "calls": calls(&tools, &shown)})));
            for (part, frozen, native) in [("answer", field(result, &names), answer), ("left", frozen, native)] {
                if native != frozen {
                    wrong.push(format!("{} {at} {part}\n  frozen {frozen}\n  native {native}", case["id"]));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} answers differ:\n{}", wrong.len(), wrong.join("\n"));
}
