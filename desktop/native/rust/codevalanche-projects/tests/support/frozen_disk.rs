//! One spelling for a recorded Windows profile and a profile this test made: the root folder, the
//! random ids (numbered by first appearance), the digests that cover those ids, and the numbers a
//! disk gives a folder.
use base64::Engine as _;
use codevalanche_projects::ProjectsContext;
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

pub type Disk = BTreeMap<String, String>;

pub struct Names {
    root: String,
    known: Vec<(String, String)>,
    ids: Regex,
    folder: Regex,
    digest: Regex,
    disk: Regex,
}
impl Names {
    /// `known` names ids and times the recording already replaced (`$SCRATCH`, `$TIME`).
    pub fn new(root: &str, known: &[(&str, &str)]) -> Self {
        Self {
            root: root.to_owned(),
            known: known.iter().map(|(value, name)| (value.to_string(), name.to_string())).collect(),
            ids: Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap(),
            folder: Regex::new(r#"\$ROOT[^"\n]*"#).unwrap(),
            digest: Regex::new(r#""detailSha256": ?"[0-9a-f]{64}""#).unwrap(),
            disk: Regex::new(r#""(device|inode|birthtimeMs)": ?"[0-9]+""#).unwrap(),
        }
    }
    fn replaced(&self, text: &str) -> String {
        let mut text = text.replace(&self.root.replace('\\', "\\\\"), "$ROOT").replace(&self.root, "$ROOT");
        for (value, name) in &self.known {
            text = text.replace(value, name);
        }
        self.folder.replace_all(&text, |found: &regex::Captures| found[0].replace("\\\\", "/").replace('\\', "/")).into_owned()
    }
    pub fn text(&mut self, text: &str) -> String {
        let new: Vec<String> = self.ids.find_iter(&self.replaced(text)).map(|id| id.as_str().to_owned()).collect();
        for id in new {
            if !self.known.iter().any(|(value, _)| *value == id) {
                self.known.push((id, format!("#{}", self.known.iter().filter(|(_, name)| name.starts_with('#')).count())));
            }
        }
        let text = self.replaced(text);
        let text = self.digest.replace_all(&text, r#""detailSha256": "$$DIGEST""#);
        self.disk.replace_all(&text, r#""$1": "$$DISK""#).into_owned()
    }
    pub fn value(&mut self, value: &Value) -> Value {
        serde_json::from_str(&self.text(&value.to_string())).unwrap()
    }
    /// Files whose name is known come first: they give the ids the other names are made of.
    pub fn disk(&mut self, disk: &Disk) -> Disk {
        let mut left: Vec<(&String, &String)> = disk.iter().collect();
        let mut out = Disk::new();
        while !left.is_empty() {
            left.sort_by_key(|(path, _)| {
                let path = self.replaced(path);
                (self.ids.is_match(&path), path)
            });
            let (path, text) = left.remove(0);
            let path = self.text(path);
            out.insert(path, self.text(text));
        }
        out
    }
}
/// Text as it is, other bytes as base64; a journal is named only (its frames hold the transaction ids and a checksum).
pub fn readable(path: &str, bytes: Vec<u8>) -> String {
    if path.contains("/journal/") {
        return "$JOURNAL".into();
    }
    String::from_utf8(bytes).unwrap_or_else(|other| format!("base64 {}", base64::engine::general_purpose::STANDARD.encode(other.as_bytes())))
}
pub fn walk(root: &Path) -> Disk {
    fn visit(root: &Path, folder: &Path, out: &mut Disk) {
        for entry in std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()) {
            if entry.is_dir() {
                visit(root, &entry, out);
                continue;
            }
            let name = entry.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            let bytes = std::fs::read(&entry).unwrap();
            out.insert(name.clone(), readable(&name, bytes));
        }
    }
    let mut out = Disk::new();
    visit(root, root, &mut out);
    out
}
pub fn profile(now: &str) -> (tempfile::TempDir, ProjectsContext) {
    // The recording is of projects made without `git init`; every test of this binary sets the same value.
    std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", "0");
    // One join for each folder: with a `/` inside, Windows would keep both separators in the profile's
    // name, and an answer that gives the same folder with `\` alone would not be known as `$ROOT`.
    let parent = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools").join("test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("storage"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: now.into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    (dir, ctx)
}
