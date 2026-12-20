use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine_tests::{setup, WS};
use crate::{discovery, store_tests, tools, CoordinatorTurn, Missions};

fn invoke(
    missions: &Missions,
    catalog: &[Value],
    workspace: &str,
    run: &str,
    call_id: &str,
    name: &str,
    arguments: Value,
) -> Value {
    let request = json!({"name": name, "arguments": arguments});
    discovery::call(
        catalog,
        discovery::INVOKE,
        request.as_object().unwrap(),
        |tool, args| tools::call_in_run(missions, workspace, Some(run), call_id, tool, args),
    )
}

#[test]
fn a36_result_library_survives_a_new_turn_and_isolates_projects_sharing_a_folder() {
    const OTHER: &str = "ws_other";
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("shared-project");
    std::fs::create_dir(&folder).unwrap();
    let folder = folder.to_str().unwrap().to_owned();
    let catalog: Value = serde_json::from_str(include_str!(
        "../../codevalanche-claude-permission-bridge/src/catalog.json"
    ))
    .unwrap();
    let catalog = catalog["missions"].as_array().unwrap();

    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.clone());
    fake.w().place = Some(("Shared folder".into(), folder.clone()));
    let other = missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: OTHER.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_other".into(),
            run_id: "run_other".into(),
            model_id: None,
            words: String::new(),
            by_missions: false,
        })
        .unwrap();
    let project = missions.project_of(WS).unwrap();
    assert_ne!(project.workspace_id, other.workspace_id);
    assert_eq!(
        missions.ports.project_folder(&project).as_deref(),
        Some(folder.as_str())
    );
    assert_eq!(
        missions.ports.project_folder(&other).as_deref(),
        Some(folder.as_str())
    );

    let first = |call, operation, args| {
        invoke(&missions, catalog, WS, "run_coord_1", call, operation, args)
    };
    let body = "Approved example\n\nWidth: 42.\n";
    let args = json!({"title": "Approved example", "content": body});
    let saved = first("save", "missions_save_result", args.clone());
    assert_eq!(saved["ok"], true, "{saved}");
    let id = saved["result"]["id"].as_str().unwrap();
    assert_eq!(saved["result"]["source"]["conversationId"], "cwc_coord");
    assert_eq!(saved["result"]["source"]["runId"], "run_coord_1");
    assert_eq!(saved["result"]["source"]["callId"], "save");
    assert!(saved["result"]["savedAtMs"].as_i64().is_some());

    let replay = first("save", "missions_save_result", args);
    assert_eq!(replay["result"], saved["result"], "{replay}");
    let duplicate = first(
        "save",
        "missions_save_result",
        json!({"title": "Approved example", "content": "Different text"}),
    );
    assert_eq!(
        duplicate["code"], "missions_result_call_conflict",
        "{duplicate}"
    );
    drop(missions);

    let reopened = Missions::new(store_tests::open(&dir), Arc::new(fake));
    let new_turn = reopened
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_after_restart".into(),
            model_id: None,
            words: "Find the saved result and use it.".into(),
            by_missions: false,
        })
        .unwrap();
    let run_id = new_turn.coordinator_run_id.as_deref().unwrap();
    assert_ne!(run_id, saved["result"]["source"]["runId"].as_str().unwrap());

    let current =
        |call, operation, args| invoke(&reopened, catalog, WS, run_id, call, operation, args);
    let listed = current("list", "missions_list_results", json!({}));
    assert_eq!(listed["results"], json!([saved["result"]]), "{listed}");
    let discovered_id = listed["results"][0]["id"].as_str().unwrap();
    let read = current("read", "missions_read_result", json!({"id": discovered_id}));
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["result"]["content"], body, "{read}");
    assert_eq!(read["result"]["source"], saved["result"]["source"]);

    let other = |call, operation, args| {
        invoke(
            &reopened,
            catalog,
            OTHER,
            "run_other",
            call,
            operation,
            args,
        )
    };
    let control_body = "A valid result from the second coordinator.";
    let control = other(
        "save",
        "missions_save_result",
        json!({"title": "Approved example", "content": control_body}),
    );
    assert_eq!(control["ok"], true, "{control}");
    let control_id = control["result"]["id"].as_str().unwrap();
    assert_ne!(control_id, id);
    assert_eq!(control["result"]["source"]["conversationId"], "cwc_other");
    let other_list = other("list", "missions_list_results", json!({}));
    assert_eq!(
        other_list["results"],
        json!([control["result"]]),
        "{other_list}"
    );
    let own_read = other("own", "missions_read_result", json!({"id": control_id}));
    assert_eq!(own_read["result"]["content"], control_body, "{own_read}");

    let other_read = other("foreign", "missions_read_result", json!({"id": id}));
    let absent = current(
        "absent",
        "missions_read_result",
        json!({"id": "0".repeat(64)}),
    );
    assert_eq!(
        other_read["code"], "missions_result_not_found",
        "{other_read}"
    );
    assert_eq!(
        other_read, absent,
        "A known foreign ID must look exactly like an absent result."
    );
}

#[test]
fn a36_result_library_lists_all_pages_without_sending_bodies() {
    const RESULT_COUNT: usize = 21;
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let catalog: Value = serde_json::from_str(include_str!(
        "../../codevalanche-claude-permission-bridge/src/catalog.json"
    ))
    .unwrap();
    let catalog = catalog["missions"].as_array().unwrap();
    let call = |call_id: &str, operation: &str, args: Value| {
        invoke(
            &missions,
            catalog,
            WS,
            "run_coord_1",
            call_id,
            operation,
            args,
        )
    };
    let mut expected = Vec::new();
    for number in 0..RESULT_COUNT {
        let saved = call(
            &format!("save-{number}"),
            "missions_save_result",
            json!({"title": format!("Result {number}"), "content": "Synthetic result body"}),
        );
        assert_eq!(saved["ok"], true, "{saved}");
        expected.push(saved["result"]["id"].as_str().unwrap().to_owned());
    }
    expected.sort();

    let first = call("list-first", "missions_list_results", json!({}));
    let cursor = first["nextCursor"].as_str().expect("another page");
    let later = call(
        "list-next",
        "missions_list_results",
        json!({"after": cursor}),
    );
    assert!(later["nextCursor"].is_null());
    let observed: Vec<_> = first["results"]
        .as_array()
        .unwrap()
        .iter()
        .chain(later["results"].as_array().unwrap())
        .map(|row| {
            assert!(row.get("content").is_none(), "{row}");
            row["id"].as_str().unwrap()
        })
        .collect();
    assert_eq!(
        observed,
        expected.iter().map(String::as_str).collect::<Vec<_>>()
    );
}
