use codevalanche_projects::{fs, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};
fn fixture() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent =
        PathBuf::from(std::env::var_os("FN1_TEST_ROOT").expect("worktree-local test root"));
    std::fs::create_dir_all(&parent).unwrap();
    let tmp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: tmp.path().join("Projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let corpus: Value = serde_json::from_str(include_str!(
        "../../../../../tests/git/fn1-manifest-oracle.json"
    ))
    .unwrap();
    (tmp, ctx, corpus)
}
#[test]
fn malformed_valid_json_manifests_refuse_without_rewriting_manifest_or_source() {
    let (_tmp, ctx, corpus) = fixture();
    let root = ctx.workspace_dir("cws_manifest_fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(root.join("source.bin"), [0, 1, 255, 2]).unwrap();
    for case in corpus
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c.get("issues").is_some())
    {
        let path = root.join(".creator/workspace.json");
        fs::write_json(&path, &case["raw"]).unwrap();
        let before = std::fs::read(&path).unwrap();
        let result = registry::read_manifest_raw(&ctx, "cws_manifest_fixture");
        assert!(
            result.is_err(),
            "{} unexpectedly passed: {:?}",
            case["name"],
            result.ok()
        );
        assert_eq!(result.unwrap_err().status, 500, "{}", case["name"]);
        assert_eq!(std::fs::read(&path).unwrap(), before, "{}", case["name"]);
        assert_eq!(
            std::fs::read(root.join("source.bin")).unwrap(),
            vec![0, 1, 255, 2]
        );
    }
}
#[test]
fn legacy_defaults_are_applied_before_existing_root_normalization() {
    let (_tmp, ctx, corpus) = fixture();
    let root = ctx.workspace_dir("cws_manifest_fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let case = corpus
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "legacy-defaults-and-absence")
        .unwrap();
    let path = root.join(".creator/workspace.json");
    fs::write_json(&path, &case["raw"]).unwrap();
    let before = std::fs::read(&path).unwrap();
    let parsed = registry::read_manifest_raw(&ctx, "cws_manifest_fixture").unwrap();
    let mut expected = case["normalized"].clone();
    expected["rootDir"] = json!(root.to_string_lossy().trim_start_matches(r"\\?\"));
    expected["gitManagement"] = json!("codevalanche");
    assert_eq!(parsed, expected);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(parsed.get("reservedRole").is_none());
    assert!(parsed.get("lifecycle").is_none());
}
#[test]
fn all_valid_schema_values_survive_existing_root_normalization() {
    let (_tmp, ctx, corpus) = fixture();
    let root = ctx.workspace_dir("cws_manifest_fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    for case in corpus
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c.get("normalized").is_some() && c["name"] != "external-management")
    {
        let path = root.join(".creator/workspace.json");
        fs::write_json(&path, &case["raw"]).unwrap();
        let before = std::fs::read(&path).unwrap();
        let actual = registry::read_manifest_raw(&ctx, "cws_manifest_fixture")
            .unwrap_or_else(|e| panic!("{}: {e}", case["name"]));
        let mut expected = case["normalized"].clone();
        expected["rootDir"] = json!(root.to_string_lossy().trim_start_matches(r"\\?\"));
        expected["gitManagement"] = json!("codevalanche");
        assert_eq!(actual, expected, "{}", case["name"]);
        assert_eq!(std::fs::read(&path).unwrap(), before, "{}", case["name"]);
    }
}
