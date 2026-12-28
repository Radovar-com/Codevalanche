// The automation run ledger GET /agent/running joins, against the answers recorded
// from the retired Node reader.
use codevalanche_agent_runtime::http::runs::automation_origins::{self as ao, AutomationRun, LedgerUnreadable};
use serde_json::Value;

fn node() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/automation-origins-node.json")).unwrap()
}

#[test]
fn automation_ledger_file_reads_missing_as_empty_and_decodes_lossily() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let path = dir.path().join("runs.json");
    assert_eq!(ao::read_ledger(&path), Ok(vec![]));
    let mut bytes = br#"[{"runId":"r","automationId":"a","triggerFired":"manual","startedAt":"s","outcome":"running","mode":"local","findings":[],"changedPaths":[],"summary":""#.to_vec();
    bytes.extend_from_slice(&[0xff, 0xfe]);
    bytes.extend_from_slice(br#""}]"#);
    std::fs::write(&path, bytes).unwrap();
    assert_eq!(ao::read_ledger(&path).unwrap()[0].run_id, "r");
    std::fs::create_dir(dir.path().join("dir.json")).unwrap();
    assert_eq!(ao::read_ledger(&dir.path().join("dir.json")), Err(LedgerUnreadable));
}

#[test]
fn a_retention_run_of_an_older_version_keeps_the_automation_mark_of_the_others() {
    let row = |id: &str, mode: &str| serde_json::json!({"runId":id,"automationId":"a","triggerFired":"schedule","startedAt":id,
        "outcome":"running","mode":mode,"findings":[],"changedPaths":[]});
    let ledger = |old: &str| serde_json::json!([row("r2", "local"), row("r1", old)]).to_string();
    let read = ao::parse_ledger(Some(&ledger("propose"))).unwrap();
    assert_eq!(read.iter().map(|run| run.run_id.as_str()).collect::<Vec<_>>(), ["r2", "r1"]);
    assert_eq!(ao::parse_ledger(Some(&ledger("cloud"))), Err(LedgerUnreadable));
}

fn run(id: &str, automation: &str, finished: Option<&str>) -> AutomationRun {
    AutomationRun { run_id: id.into(), automation_id: automation.into(), started_at: "t".into(), finished_at: finished.map(Into::into) }
}

#[test]
fn automation_origins_fold_in_root_order_within_the_budget() {
    let roots: Vec<Option<&str>> = vec![
        Some("/a"), None, Some(""), Some("/b"), Some("/a"), Some("/c"), Some("/d"), Some("/e"), Some("/f"), Some("/g"), Some("/h"), Some("/i"),
    ];
    let read = |root: &str| -> Result<Vec<AutomationRun>, LedgerUnreadable> {
        Ok(match root {
            "/a" => vec![run("x", "from-a", None), run("done", "a", Some("2026")), run("blank", "a", Some(""))],
            "/b" => return Err(LedgerUnreadable),
            "/c" => vec![run("x", "from-c", None)],
            "/h" => vec![run("h", "h", None)],
            "/i" => vec![run("i", "beyond-budget", None)],
            _ => vec![],
        })
    };
    let origins = ao::origins_for_roots(&roots, &read);
    assert_eq!(origins.get("x").map(String::as_str), Some("from-c"), "a later root wins");
    assert_eq!(origins.get("blank").map(String::as_str), Some("a"));
    assert!(!origins.contains_key("done"));
    assert_eq!(origins.get("h").map(String::as_str), Some("h"), "eighth distinct root is read");
    assert!(!origins.contains_key("i"), "ninth distinct root is beyond the budget");
}

#[test]
fn registry_locator_reads_the_workspace_metadata_root_and_checks_the_row_root() {
    use ao::AutomationLedgerLocator;
    let t = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: t.path().join("projects"), profile_dir: t.path().join("profile"), home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(), owner_id: "local-user".into(), now: "2026-10-29T00:00:00.000Z".into(), authorization: None,
    };
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let m = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &serde_json::json!({"name":"Automations"})).unwrap()["workspace"].clone();
    let ctx = codevalanche_agent_runtime::AgentContext { projects: projects.clone(), request_id: "r".into(), now: projects.now.clone() };
    let id = m["id"].as_str().unwrap();
    let root = projects.root(&m).unwrap();
    let root_text = root.to_str().unwrap();
    let locator = ao::RegistryAutomationLedgers;
    assert_eq!(locator.ledger_path(&ctx, id, root_text), Ok(None), "no ledger yet");
    let meta = projects.metadata_root(&m).unwrap();
    std::fs::create_dir_all(meta.join(".creator/automations")).unwrap();
    std::fs::write(meta.join(".creator/automations/runs.json"), "[]").unwrap();
    let path = locator.ledger_path(&ctx, id, root_text).unwrap().unwrap();
    assert_eq!(ao::read_ledger(&path), Ok(vec![]));
    assert_eq!(locator.ledger_path(&ctx, id, t.path().to_str().unwrap()), Err(LedgerUnreadable), "another root");
    assert_eq!(locator.ledger_path(&ctx, "workspace_missing", root_text), Err(LedgerUnreadable));
}
