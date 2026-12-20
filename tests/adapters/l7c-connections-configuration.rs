// Replays tests/fixtures/fn7-l7c/connections-configuration-node.json, which
// scripts/fn7/connections-configuration-oracle.mts wrote by running Node's real
// route over a real profile directory. Each step does the same filesystem setup
// in a temporary profile, sends the same body, and must answer with the same
// status, headers and bytes and leave the same files (names, kinds, modes,
// contents) behind. Identities generated here are random, as Node's were; they
// are written as $GEN<n> in order of first appearance, the store id as $STORE.
use crate::{
    configured::{
        identity::{self, Env},
        managed,
        ojson::{self, J},
        schema::instance_id_str,
    },
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{collections::BTreeMap, fs, os::unix::fs::{symlink, MetadataExt, PermissionsExt}, path::Path, sync::Arc};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-configuration-node.json"));
const FIXED_PREFIX: &str = "cvconn_00000000-0000-4000-8000-";
const STORE_ID: &str = "11111111-1111-4111-8111-111111111111";
const STORE_ID_B: &str = "22222222-2222-4222-8222-222222222222";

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

fn str_of<'a>(value: &'a J, name: &str) -> &'a str {
    value.get(name).and_then(|v| v.as_str()).unwrap_or_else(|| panic!("fixture lacks string {name}"))
}
fn list<'a>(value: &'a J, name: &str) -> &'a [J] {
    match value.get(name) {
        Some(J::Arr(items)) => items,
        _ => panic!("fixture lacks list {name}"),
    }
}
fn num(value: &J) -> u32 {
    match value {
        J::Num(n) => *n as u32,
        _ => panic!("number expected"),
    }
}

fn apply(dir: &Path, op: &[J]) {
    let at = |p: &str| if p == "." { dir.to_owned() } else { dir.join(p) };
    let text = |i: usize| op[i].as_str().unwrap_or_else(|| panic!("op string {i}")).to_owned();
    match text(0).as_str() {
        "mkdir" => {
            fs::create_dir_all(at(&text(1))).unwrap();
            fs::set_permissions(at(&text(1)), fs::Permissions::from_mode(op.get(2).map_or(0o700, num))).unwrap();
        }
        "write" => {
            let target = at(&text(1));
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(&target, text(2)).unwrap();
            fs::set_permissions(&target, fs::Permissions::from_mode(op.get(3).map_or(0o600, num))).unwrap();
        }
        "symlink" => symlink(text(1).replace("$U", &dir.display().to_string()), at(&text(2))).unwrap(),
        "link" => fs::hard_link(at(&text(1)), at(&text(2))).unwrap(),
        "rm" => {
            let target = at(&text(1));
            match fs::symlink_metadata(&target) {
                Ok(m) if m.is_dir() => fs::remove_dir_all(&target).unwrap(),
                Ok(_) => fs::remove_file(&target).unwrap(),
                Err(_) => {}
            }
        }
        "chmod" => fs::set_permissions(at(&text(1)), fs::Permissions::from_mode(num(&op[2]))).unwrap(),
        "utimes" => {
            let ago = num(&op[2]);
            let file = fs::OpenOptions::new().write(true).open(at(&text(1))).unwrap();
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(u64::from(ago))).unwrap();
        }
        "identity" => {
            let (slot, id) = (text(1), text(2));
            let store = at("configured-connection-identities");
            fs::create_dir_all(&store).unwrap();
            fs::set_permissions(&store, fs::Permissions::from_mode(0o700)).unwrap();
            let file = store.join(format!("{slot}.json"));
            fs::write(&file, format!("{{\"schemaVersion\":1,\"slot\":\"{slot}\",\"configuredConnectionId\":\"{id}\"}}\n")).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        }
        "account" => {
            let (harness, profile, id) = (text(1), text(2), text(3));
            let root = if harness == "codex" { "codex-account-profiles" } else { "claude-account-profiles" };
            let home = at(&format!("{root}/{profile}"));
            fs::create_dir_all(&home).unwrap();
            fs::set_permissions(at(root), fs::Permissions::from_mode(0o700)).unwrap();
            fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
            let file = home.join("codevalanche-connection.json");
            fs::write(&file, format!("{{\"schemaVersion\":1,\"harnessId\":\"{harness}\",\"profileId\":\"{profile}\",\"configuredConnectionId\":\"{id}\"}}\n")).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        }
        other => panic!("unknown op {other}"),
    }
}

#[derive(Clone)]
struct Entry {
    path: String,
    kind: &'static str,
    mode: Option<String>,
    nlink: Option<u64>,
    content: Option<String>,
    target: Option<String>,
}
fn tree(dir: &Path) -> Vec<Entry> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<Entry>) {
        let full = if rel.is_empty() { dir.to_owned() } else { dir.join(rel) };
        let mut names: Vec<String> = fs::read_dir(&full).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        for name in names {
            let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if r == "settings.json" || r == "elsewhere.json" {
                continue;
            }
            let path = dir.join(&r);
            let meta = fs::symlink_metadata(&path).unwrap();
            let mode = format!("{:o}", meta.mode() & 0o777);
            if meta.file_type().is_symlink() {
                let target = fs::read_link(&path).unwrap().display().to_string().replace(&dir.display().to_string(), "$U");
                out.push(Entry { path: r, kind: "symlink", mode: None, nlink: None, content: None, target: Some(target) });
            } else if meta.is_dir() {
                out.push(Entry { path: r.clone(), kind: "dir", mode: Some(mode), nlink: None, content: None, target: None });
                walk(dir, &r, out);
            } else {
                let content = if meta.len() <= 1_000_000 { String::from_utf8_lossy(&fs::read(&path).unwrap()).into_owned() } else { "<large>".into() };
                out.push(Entry { path: r, kind: "file", mode: Some(mode), nlink: Some(meta.nlink()), content: Some(content), target: None });
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// `cvconn_` + a 36-character v4 identity that is not one of the script's fixed ones.
fn generated(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(index) = text[at..].find("cvconn_") {
        let start = at + index;
        let candidate = text.get(start..start + 43);
        match candidate {
            Some(c) if instance_id_str(c) => {
                if !c.starts_with(FIXED_PREFIX) {
                    found.push(c.to_owned());
                }
                at = start + 43;
            }
            _ => at = start + 7,
        }
    }
    found
}
#[derive(Default)]
struct Names(Vec<String>);
impl Names {
    fn scan(&mut self, text: &str) {
        for id in generated(text) {
            if !self.0.contains(&id) {
                self.0.push(id);
            }
        }
    }
    fn apply(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for (index, id) in self.0.iter().enumerate() {
            out = out.replace(id.as_str(), &format!("$GEN{}", index + 1));
        }
        out
    }
}

fn slot_identity(dir: &Path, slot: &str) -> Option<String> {
    let bytes = fs::read(dir.join("configured-connection-identities").join(format!("{slot}.json"))).ok()?;
    let value = ojson::parse(&String::from_utf8_lossy(&bytes))?;
    value.get("configuredConnectionId")?.as_str().map(str::to_owned)
}

#[test]
fn the_slot_and_account_identities_are_read_as_node_reads_them() {
    let root = tempfile::tempdir().unwrap();
    let dir = fs::canonicalize(root.path()).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let env = Env::new(Some(&format!("  {}  ", dir.display())));
    assert_eq!(identity::read_slot(&env, "creator-local"), None, "nothing is created by looking");
    assert!(!dir.join("configured-connection-identities").exists());
    let first = identity::ensure_slot(&env, "creator-local").expect("created");
    assert!(first.starts_with("cvconn_"));
    assert_eq!(identity::ensure_slot(&env, "creator-local"), Some(first.clone()), "a second ensure keeps the identity");
    assert_eq!(identity::read_slot(&env, "creator-local"), Some(first));
    assert_eq!(identity::read_slot(&env, "not-a-slot"), None);
    assert_eq!(identity::ensure_slot(&env, "not-a-slot"), None);
    assert_eq!(fs::metadata(dir.join("configured-connection-identities")).unwrap().mode() & 0o777, 0o700);
    assert_eq!(identity::read_slot(&Env::new(Some("relative/path")), "creator-local"), None);
    assert_eq!(identity::read_slot(&Env::new(None), "creator-local"), None);
}
