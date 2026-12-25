use codevalanche_projects::{onboarding, ProjectsContext};
use serde_json::{json, Value};
fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1-projects/onboarding-node.json"
    ))
    .unwrap()
}
fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let c = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    (dir, c)
}

#[test]
fn non_directory_and_relative_sample_parent_keep_translated_refusal_tokens() {
    let (_d, c) = setup();
    assert_eq!(
        onboarding::create_sample(std::path::Path::new("relative")),
        json!({"ok":false,"reason":"parent_not_absolute"})
    );
    std::fs::create_dir_all(&c.home_dir).unwrap();
    let root = c.home_dir.join(fixture()["directory"].as_str().unwrap());
    std::fs::write(&root, "user file").unwrap();
    assert_eq!(
        onboarding::create_sample(&c.home_dir),
        json!({"ok":false,"reason":"path_not_a_folder","path":root})
    );
}
