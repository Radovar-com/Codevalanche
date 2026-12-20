//! COR-F (execuție 36, scene b of the 1.1.78.6 rehearsal): a worker without
//! its own copy wrote `raport.pdf` in the project folder, its run ended, the
//! app verified it, and the proof listed no file. The project root the app
//! holds is canonical (`\\?\C:\…`) while the run's fileChange names `C:\…`,
//! so nothing matched. Here the real Missions engine verifies such a worker
//! through the app's own `files_written` binding.
#[path = "../../../../src-tauri/src/native_composition/missions_files_written.rs"]
mod binding;

use codevalanche_missions::{tools, CoordinatorTurn, Missions, MissionsResult, MissionsStore, Observation, Phase, Ports, Project, RunStart};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const WS: &str = "ws_cor_f";

/// What the app's ports know: the canonical project root, the run as its
/// journal replays (`None`: no such run in this runtime), the file journal.
struct App {
    root: PathBuf,
    state: Option<Value>,
    journal: Option<Vec<String>>,
    runs: Mutex<Vec<(String, Phase)>>,
}
impl Ports for App {
    fn now_ms(&self) -> i64 {
        1_798_000_000_000
    }
    fn create_conversation(&self, _: &Project, _: &str, key: &str) -> MissionsResult<String> {
        Ok(format!("cwc_{key}"))
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        unreachable!("folder mode: no own copy")
    }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> {
        let mut runs = self.runs.lock().unwrap();
        let run = format!("run_{}", runs.len() + 1);
        runs.push((run.clone(), Phase::Running));
        Ok(run)
    }
    fn observe(&self, run: &str) -> Option<Observation> {
        if run == "run_coord" {
            return Some(Observation { phase: Phase::Running, answer: String::new(), error: None, seq: 1 });
        }
        let runs = self.runs.lock().unwrap();
        runs.iter().find(|(id, _)| id == run).map(|(_, phase)| Observation { phase: *phase, answer: "Raport PDF made.".into(), error: None, seq: 2 })
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        false
    }
    fn cancel(&self, _: &str) {}
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> {
        Ok(())
    }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        Ok(String::new())
    }
    fn changed(&self, _: &Project) {}
    fn project_folder(&self, _: &Project) -> Option<String> {
        Some(self.root.display().to_string())
    }
    fn files_written(&self, _: &Project, _: &str) -> Vec<String> {
        binding::files_written(self.state.as_ref(), &self.root, || self.journal.clone())
    }
}

/// The run's journal line 27 of the rehearsal, with `path` as the run named it.
fn ended_run(path: &str) -> Value {
    let content = json!({"schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": "item/completed",
        "raw": {"type": "item/completed", "item": {"changes": [{"diff": "", "kind": {"type": "add"}, "path": path}],
            "id": "turn-1-file", "status": "completed", "type": "fileChange"}}});
    json!({"runId": "run_1", "status": "completed", "evidence": [{"kind": "stream_json", "content": content.to_string()}]})
}

/// Starts one worker in the folder, ends its run and verifies it by reading.
fn verified_proof(folder: &tempfile::TempDir, state: Option<Value>, journal: Option<Vec<String>>) -> Value {
    std::fs::write(folder.path().join("raport.pdf"), b"%PDF-1.7 raport").unwrap();
    let db = tempfile::tempdir().unwrap();
    let (database, _) = codevalanche_store::Store::open(db.path().join("missions.sqlite"), codevalanche_store::StoreOptions { backup_interval: None, ..Default::default() }).unwrap();
    // The app's root: canonical, `\\?\C:\…` on Windows.
    let ports = Arc::new(App { root: folder.path().canonicalize().unwrap(), state, journal, runs: Mutex::default() });
    let missions = Missions::new(MissionsStore::new(Arc::new(database)), ports.clone());
    missions.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord".into(), model_id: None, words: "Make the PDF report.".into(), by_missions: false }).unwrap();
    let args = |v: Value| v.as_object().unwrap().clone();
    let started = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [{"title": "Raport PDF", "instructions": "Write raport.pdf."}]})));
    let id = started["agents"][0]["id"].as_str().unwrap_or_else(|| panic!("{started}")).to_owned();
    ports.runs.lock().unwrap()[0].1 = Phase::Finished;
    missions.tick(WS).unwrap();
    let verified = tools::call(&missions, WS, "call_2", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
        "note": "Opened the PDF.", "covers": "The report PDF exists.", "check": {"kind": "read"}})));
    assert_eq!(verified["ok"], true, "{verified}");
    let result = missions.mission_result_json(WS).unwrap();
    let worker = result["workers"].as_array().unwrap().iter().find(|w| w["agentId"] == id.as_str()).unwrap().clone();
    assert_eq!(worker["status"], "verified", "{worker}");
    worker["proof"].clone()
}

fn assert_lists_raport(proof: &Value) {
    use sha2::{Digest, Sha256};
    let resources = proof["resources"].as_array().unwrap_or_else(|| panic!("{proof}"));
    assert_eq!(resources.len(), 1, "the proof lists the file the run wrote: {proof}");
    assert_eq!(resources[0]["path"], "raport.pdf");
    assert_eq!(resources[0]["now"], "same");
    let expected: String = Sha256::digest(b"%PDF-1.7 raport").iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(resources[0]["sha256"], expected.as_str(), "the content identity of the PDF: {proof}");
    assert_eq!(proof["fingerprint"].as_str().map(str::len), Some(64), "{proof}");
}

/// The path exactly as the run wrote it: the plain spelling of the folder.
fn plain(folder: &tempfile::TempDir) -> String {
    folder.path().join("raport.pdf").display().to_string()
}

#[test]
fn an_ended_folder_run_lists_its_pdf_in_the_verified_proof() {
    let folder = tempfile::tempdir().unwrap();
    let path = plain(&folder);
    assert_lists_raport(&verified_proof(&folder, Some(ended_run(&path)), None));
}

#[test]
fn the_pdf_counts_when_the_run_spells_the_folder_in_another_case() {
    let folder = tempfile::tempdir().unwrap();
    let path = plain(&folder).to_uppercase().replace("RAPORT.PDF", "raport.pdf");
    assert_lists_raport(&verified_proof(&folder, Some(ended_run(&path)), None));
}

#[test]
fn the_pdf_counts_when_the_run_names_it_with_the_verbatim_prefix() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().canonicalize().unwrap().join("raport.pdf").display().to_string();
    assert_lists_raport(&verified_proof(&folder, Some(ended_run(&path)), None));
}

#[test]
fn a_run_this_runtime_no_longer_holds_answers_from_the_file_journal() {
    let folder = tempfile::tempdir().unwrap();
    assert_lists_raport(&verified_proof(&folder, None, Some(vec!["raport.pdf".into(), "../outside.pdf".into(), ".env".into()])));
}

#[test]
fn a_file_outside_the_project_folder_never_enters_the_proof() {
    let folder = tempfile::tempdir().unwrap();
    let outside = folder.path().parent().unwrap().join("elsewhere").join("raport.pdf").display().to_string();
    let proof = verified_proof(&folder, Some(ended_run(&outside)), None);
    assert_eq!(proof["resources"], json!([]), "{proof}");
}
