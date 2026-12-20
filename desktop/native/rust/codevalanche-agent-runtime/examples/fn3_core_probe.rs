//! Explicit development-only TS/native disk oracle. This is not a product transport.
use codevalanche_agent_runtime::{kernel, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::path::PathBuf;
fn main() {
    let request = std::env::var("FN3_CORE_REQUEST")
        .expect("FN3_CORE_REQUEST is required for the explicit core probe");
    let p: Value = serde_json::from_str(&request).expect("FN3_CORE_REQUEST must be JSON");
    let allowed = PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must name an owned temporary directory"),
    )
    .canonicalize()
    .unwrap();
    let root = PathBuf::from(p["root"].as_str().unwrap());
    assert!(root.canonicalize().unwrap().starts_with(&allowed));
    let out = PathBuf::from(p["output"].as_str().unwrap());
    assert!(out
        .parent()
        .unwrap()
        .canonicalize()
        .unwrap()
        .starts_with(&allowed));
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root,
        owner_id: p["owner"].as_str().unwrap().into(),
        external_key: None,
        created_at: p["now"].as_str().unwrap().into(),
    })
    .unwrap();
    let id = p["run"].as_str().unwrap();
    let before = store
        .read_run_for_wire(id)
        .unwrap()
        .iter()
        .map(|e| e.try_value())
        .collect::<Result<Vec<_>, _>>()
        .ok();
    if p["inspect"] != true {
        store
            .append(
                id,
                "run.checkpointed",
                &json!({"native":true}),
                p["now"].as_str().unwrap(),
            )
            .unwrap();
    }
    let events = store.read_run_for_wire(id).unwrap();
    let wire = kernel::replay_wire_events(&events).unwrap();
    let full = store.read_run_full_for_wire(id).unwrap();
    scratch_write(out,serde_json::to_vec(&json!({"before":before,"events":events.iter().map(|e|e.try_value()).collect::<Result<Vec<_>,_>>().ok(),"eventJson":events.iter().map(|e|e.json_stringify()).collect::<Vec<_>>(),"state":wire.try_value().ok(),"wireJson":wire.json_stringify(),"full":full.iter().map(|e|e.try_value()).collect::<Result<Vec<_>,_>>().ok(),"fullEventJson":full.iter().map(|e|e.json_stringify()).collect::<Vec<_>>()})).unwrap()).unwrap();
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_write(path: impl AsRef<std::path::Path>, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::write_scratch_file(path.as_ref(), bytes.as_ref())
}
