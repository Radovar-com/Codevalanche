//! What the first builds accepted and refused, recorded from their own schemas: every project
//! record on a person's disk was read by them, so the same record still reads the same here.
use super::*;
use crate::{registry, ProjectsContext};
use std::collections::BTreeMap;

fn cases(kind: &str) -> Vec<Value> {
    let recorded: Vec<Value> =
        serde_json::from_str(include_str!("../../../../../tests/upgrades/zod3-workspace-baseline.json")).unwrap();
    recorded.into_iter().filter(|case| case["name"].as_str().unwrap().starts_with(kind)).collect()
}
/// The refused members, each once, in the recording's own spelling and order.
fn refused(issues: &Value) -> Vec<String> {
    let part = |part: &Value| part.as_str().map_or_else(|| part.to_string(), str::to_owned);
    let mut paths = issues.as_array().unwrap().iter()
        .map(|issue| issue["path"].as_array().unwrap().iter().map(part).collect::<Vec<_>>().join("."))
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}

#[test]
fn every_recorded_project_record_reads_as_the_first_builds_read_it() {
    let cases = cases("workspace manifest/");
    assert_eq!(cases.len(), 137);
    let mut accepted = 0;
    for case in &cases {
        let (name, result) = (&case["name"], &case["result"]);
        match parse(&case["raw"]) {
            Ok(read) => {
                accepted += 1;
                assert_eq!(json!({"success": true, "data": read}), *result, "{name}");
            }
            Err(error) => {
                let issues = serde_json::from_str(&error.message).unwrap();
                assert_eq!(json!({"success": false, "paths": refused(&issues)}), *result, "{name}");
            }
        }
    }
    assert_eq!(accepted, 21);
}

#[test]
fn every_recorded_creation_request_is_answered_as_the_first_builds_answered_it() {
    let cases = cases("workspace create/");
    assert_eq!(cases.len(), 42);
    let mut accepted = 0;
    for case in &cases {
        let (name, result) = (&case["name"], &case["result"]);
        let temp = tempfile::tempdir().unwrap();
        let ctx = ProjectsContext {
            storage_root: temp.path().join("storage"), profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"), tenant_id: "local-dev".into(), owner_id: "local-user".into(),
            now: "2026-10-25T00:00:00.000Z".into(), authorization: None,
        };
        match registry::handle(&ctx, "POST", None, &BTreeMap::new(), &case["raw"]) {
            Ok(reply) => {
                accepted += 1;
                assert_eq!(result["success"], true, "{name}");
                for (member, value) in result["data"].as_object().unwrap() {
                    // An empty brief is kept as none.
                    let expected = if member == "brief" && value == "" { &Value::Null } else { value };
                    assert_eq!(&reply["workspace"][member], expected, "{name}: {member}");
                }
            }
            Err(error) => {
                assert_eq!(error.status, 400, "{name}");
                let issues = &error.details.as_ref().unwrap()["issues"];
                assert_eq!(json!({"success": false, "paths": refused(issues)}), *result, "{name}");
                assert!(!ctx.storage_root.exists(), "{name}: a refused request leaves nothing on the disk");
            }
        }
    }
    assert_eq!(accepted, 5);
}
