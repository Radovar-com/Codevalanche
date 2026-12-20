//! Replays Node's automation tools (`scripts/fn7/automation-tools-oracle.mts`,
//! run on `workspaceAgentToolAutomationTools.ts` over a real workspace): the
//! list, the read, the run history and the one gated mutation, over the two
//! ledgers Node wrote.
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

struct NoProjects;
impl ProjectsAuthority for NoProjects {
    fn resolve(&self, _: &AdmittedContext, _: &str) -> Result<Workspace> {
        Err(DomainError::new(403, "workspace_root_not_authorized"))
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        Ok(vec![])
    }
}
struct NoExecution;
impl AgentExecution for NoExecution {
    fn start(&self, _: &ExecutionRequest) -> Result<ExecutionAccepted> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, _: &Value) -> Result<()> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
    fn observe(&self, _: &AdmittedContext, _: &Workspace, _: &codevalanche_automation_delivery::DeliveryLeaseV1) -> Result<ExecutionObservation> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
}
struct NoBeat;
impl BeatCollaborator for NoBeat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        Ok(json!({}))
    }
    fn background_health(&self) -> Value {
        json!({})
    }
}

fn vectors() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../tests/fixtures/fn7-automations/automation-tools-node.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

#[test]
fn the_tools_answer_as_nodes_do() {
    let vectors = vectors();
    let base = std::env::temp_dir().join(format!("automation-tools-{}", uuid::Uuid::new_v4()));
    let metadata = base.join("project/.creator");
    let ledgers = metadata.join("automations");
    std::fs::create_dir_all(&ledgers).unwrap();
    for (name, text) in vectors["files"].as_object().unwrap() {
        std::fs::write(ledgers.join(name), text.as_str().unwrap()).unwrap();
    }
    let domain = AutomationDomain::open(base.join("profile"), Arc::new(NoProjects), Arc::new(NoExecution), Arc::new(NoBeat)).unwrap();
    let w = Workspace { id: "cws_oracle".into(), root: base.join("project").to_string_lossy().into_owned(), metadata_root: metadata, time_zone: "UTC".into() };
    let now = 1_786_000_000_000_i64;
    for case in vectors["cases"].as_array().unwrap() {
        let (tool, input) = (case["tool"].as_str().unwrap(), &case["input"]);
        let label = format!("{tool} {input} grant={}", case["grant"]);
        let got = match tool {
            "list" => domain.tool_list_automations(&w, input),
            "read" => domain.tool_read_automation(&w, input),
            "runs" => domain.tool_list_automation_runs(&w, input),
            "set_enabled" => domain.tool_set_automation_enabled(&w, input, case["grant"] == json!(true), now),
            other => panic!("{other}"),
        };
        let answer = &case["answer"];
        match (got, answer["ok"].as_bool().unwrap()) {
            (Ok(mut result), true) => {
                if tool == "set_enabled" {
                    result["payload"]["automation"]["updatedAt"] = json!("$written");
                }
                assert_eq!(result, answer["result"], "{label}");
            }
            (Err(error), false) => {
                if answer["error"]["zod"] == json!(true) {
                    assert_eq!(error.code, tools_invalid(), "{label}");
                } else {
                    assert_eq!(error.code, answer["error"]["message"].as_str().unwrap(), "{label}");
                }
            }
            (got, expected) => panic!("{label}: got {got:?}, Node ok={expected}"),
        }
    }
    // The granted toggle left the file as Node left it.
    let after: Value = serde_json::from_str(&std::fs::read_to_string(ledgers.join("automations.json")).unwrap()).unwrap();
    let after: Vec<Value> = after
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            let mut row = row.clone();
            let was = vectors["files"]["automations.json"].as_str().unwrap();
            let before: Value = serde_json::from_str(was).unwrap();
            let same = before.as_array().unwrap().iter().find(|b| b["id"] == row["id"]).map(|b| b["updatedAt"] == row["updatedAt"]).unwrap_or(false);
            if !same {
                row["updatedAt"] = json!("$written");
            }
            row
        })
        .collect();
    let expected: Vec<Value> = vectors["after"].as_array().unwrap().clone();
    for (got, want) in after.iter().zip(&expected) {
        for key in want.as_object().unwrap().keys() {
            if key == "revision" {
                continue;
            }
            assert_eq!(got[key], want[key], "{} / {key}", want["id"]);
        }
        assert_eq!(got["revision"], want["revision"], "{} revision", want["id"]);
    }
    let _ = std::fs::remove_dir_all(base);
}

fn tools_invalid() -> String {
    codevalanche_automations_domain::agent_tools::INVALID_INPUT.to_owned()
}
