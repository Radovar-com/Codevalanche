use serde_json::{json, Value};
use codevalanche_agent_runtime::workspace::{tools,history};

#[test]
fn advertised_tools_and_public_decisions_match_the_retained_producer() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/workspace-tools-node.json")).unwrap();
    let now = fixture["now"].as_str().unwrap();
    assert_eq!(tools::manifest(now, false), fixture["manifest"]);
    assert_eq!(tools::manifest(now, true), fixture["publicManifest"]);
    for row in fixture["decisions"].as_array().unwrap() {
        assert_eq!(tools::public_decision(row["name"].as_str().unwrap()).unwrap(), row["result"]);
    }
    assert!(tools::public_decision("unknown_tool").is_err());
}

#[test]
fn history_reading_matches_legacy_normalization_and_protected_path_filtering() {
    use codevalanche_projects::ProjectsContext;
    let base=std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate an owned temporary directory");
    let fixture:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/workspace-tools-node.json")).unwrap();
    for case in fixture["historyCases"].as_array().unwrap(){
        let temporary=tempfile::tempdir_in(&base).unwrap();
        let ctx=ProjectsContext{storage_root:temporary.path().join("projects"),profile_dir:temporary.path().join("profile"),home_dir:temporary.path().join("home"),tenant_id:"tenant-fixture".into(),owner_id:"actor-fixture".into(),now:fixture["now"].as_str().unwrap().into(),authorization:None};
        let root=ctx.workspace_dir("workspace-fixture").unwrap();
        std::fs::create_dir_all(root.join(".creator")).unwrap();
        let manifest=json!({"id":"workspace-fixture","rootDir":root,"ownerId":ctx.owner_id,"tenantId":ctx.tenant_id,"gitManagement":"codevalanche","projectContextId":null});
        if let Some(source)=case["source"].as_str(){std::fs::write(root.join(".creator").join("agent-tools.json"),source).unwrap();}
        assert_eq!(history::read(&ctx,&manifest).unwrap(),case["result"]);
    }
}

#[test]
fn file_listing_preserves_priority_filtering_utf8_lines_and_previews() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/workspace-tools-node.json")).unwrap();
    for row in fixture["listCases"].as_array().unwrap() {
        assert_eq!(tools::list_inventory(row["inventory"].as_array().unwrap(), &row["input"]).unwrap(), row["result"]);
    }
    assert!(tools::list_inventory(&[], &json!({"maxFiles":0})).is_err());
    assert!(tools::list_inventory(&[], &json!({"includeContentPreview":null})).is_err());
}
