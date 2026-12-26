use crate::{native_route_extensions, proxy::http_ingress::extensions::ExtensionTable};
use std::{collections::HashMap, path::PathBuf};
fn profile() -> tempfile::TempDir {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    // Generated profiles default to the ignored tools folder of this worktree.
    let parent = std::env::var_os("FN4_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join(".fn4-tools").join("profiles"));
    std::fs::create_dir_all(&parent).unwrap();
    assert!(parent.canonicalize().unwrap().starts_with(root));
    tempfile::Builder::new()
        .prefix("registration-")
        .tempdir_in(parent)
        .unwrap()
}
#[test]
fn fn4_has_one_default_off_registration_and_build_is_side_effect_free() {
    let rows = native_route_extensions::REGISTERED;
    assert_eq!(
        rows.iter()
            .filter(|row| row.flag == "CODEVALANCHE_NATIVE_ROUTES_FN4")
            .count(),
        1
    );
    for value in [None, Some("0"), Some("true")] {
        let mut env = HashMap::new();
        if let Some(value) = value {
            env.insert("CODEVALANCHE_NATIVE_ROUTES_FN4", value);
        }
        assert!(ExtensionTable::from_values(rows, &env)
            .routes
            .iter()
            .all(|r| r.name != "fn4"));
    }
    let p = profile();
    let data = p.path().join("data");
    let storage = p.path().join("storage");
    let home = p.path().join("home");
    let owned = HashMap::from([
        (
            "CODEVALANCHE_NATIVE_ROUTES_FN4".to_string(),
            "1".to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            data.to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            storage.to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
            home.to_string_lossy().into(),
        ),
    ]);
    let env = owned
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let table = ExtensionTable::from_values(rows, &env);
    assert_eq!(table.routes.iter().filter(|r| r.name == "fn4").count(), 1);
    let inventory: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../../tests/chat/fn4-route-inventory.json")).unwrap();
    for row in inventory["routes"].as_array().unwrap() {
        let path = row["path"]
            .as_str()
            .unwrap()
            .replace("[workspaceId]", "cws_fixture")
            .replace("[conversationId]", "conversation-fixture");
        assert_eq!(
            table.route_for(&path).map(|r| r.name),
            Some("fn4"),
            "{path}"
        );
    }
    assert!(!data.exists());
    assert!(!storage.exists());
    assert!(!home.exists());
}
#[test]
fn an_explicit_relative_store_cannot_silently_select_a_different_default_store(){
    let p=profile();let data=p.path().join("profile");let home=p.path().join("home");
    let owned=HashMap::from([("CODEVALANCHE_NATIVE_ROUTES_FN4".to_string(),"1".to_string()),("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),data.to_string_lossy().into()),("CODEVALANCHE_WORKSPACE_ROOT".into(),"relative-explicit-store".into()),("CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),home.to_string_lossy().into())]);
    let env=owned.iter().map(|(k,v)|(k.as_str(),v.as_str())).collect();
    let table=ExtensionTable::from_values(native_route_extensions::REGISTERED,&env);
    assert!(table.routes.iter().all(|row|row.name!="fn4"),"An unsupported explicit root must decline before any default store is read");
    assert!(!data.exists());
}
