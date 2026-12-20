//! Frozen legacy journal inputs shared by native compaction safety tests.
#![allow(dead_code)]
use base64::Engine;
use codevalanche_agent_runtime::{journal_compaction::CompactionOptions, JournalConfig, RuntimeStore};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

pub fn vectors() -> &'static Value {
    static VECTORS: OnceLock<Value> = OnceLock::new();
    VECTORS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../../../tests/fixtures/fn3-agent-runtime/journal-compaction-node.json")).unwrap()
    })
}
pub fn case(name: &str) -> &'static Value {
    vectors()["cases"].as_array().unwrap().iter().find(|c| c["name"] == name).unwrap()
}

/// An owned folder under FN3_TEST_ROOT holding `journal/` laid out from the
/// case's input, with its anchor where the writer derives it.
pub struct Laid {
    pub dir: tempfile::TempDir,
    pub root: PathBuf,
}
pub fn lay(case: &Value) -> Laid {
    let owned = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    let dir = tempfile::Builder::new().prefix("journal-compaction-").tempdir_in(owned).unwrap();
    let root = dir.path().join("journal");
    for (name, file) in case["input"].as_object().unwrap() {
        let path = root.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = match file["text"].as_str() {
            Some(text) => text.as_bytes().to_vec(),
            None => base64::engine::general_purpose::STANDARD.decode(file["base64"].as_str().unwrap()).unwrap(),
        };
        std::fs::write(path, bytes).unwrap();
    }
    let root = root.canonicalize().unwrap();
    let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(&root).unwrap();
    std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
    std::fs::write(anchor, case["input"]["events.head.json"]["text"].as_str().unwrap()).unwrap();
    Laid { dir, root }
}

pub fn open(root: &Path) -> Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig {
        root_dir: root.to_owned(),
        owner_id: "fn3-journal-compaction".into(),
        external_key: None,
        created_at: "2026-09-01T00:00:00.000Z".into(),
    })
    .unwrap()
}

pub fn options(case: &Value) -> CompactionOptions {
    CompactionOptions {
        now_ms: Some(case["nowMs"].as_i64().unwrap()),
        force: true,
        free_bytes: Some(Arc::new(|_| Some(1u64 << 40))),
        ..CompactionOptions::default()
    }
}

pub fn read(root: &Path, name: &str) -> String {
    std::fs::read_to_string(root.join(name)).unwrap()
}

pub fn leftovers(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(root)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| !n.ends_with(".lock"))
        .collect();
    names.sort();
    names
}
