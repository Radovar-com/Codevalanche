//! Preservation fixtures use only temporary profiles and Node's existing disk shapes.
use super::super::scope as native_ai_connections_scope;

use codevalanche_ai_connections::services::{NativeServicesAuthority, ServiceScope};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

struct Fixture {
    _temp: tempfile::TempDir,
    storage: PathBuf,
    workspace: PathBuf,
    environment: BTreeMap<String, String>,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().join("workspaces");
        let workspace = storage.join("tenant-a").join("cws_123");
        std::fs::create_dir_all(workspace.join(".creator")).unwrap();
        let environment = BTreeMap::from([(
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            storage.to_string_lossy().into_owned(),
        )]);
        let fixture = Self {
            _temp: temp,
            storage,
            workspace,
            environment,
        };
        fixture.manifest(&fixture.workspace, "tenant-a");
        fixture.conversations(&fixture.workspace, json!([conversation("thread-1")]));
        fixture
    }
    fn authority(&self) -> Arc<dyn NativeServicesAuthority> {
        native_ai_connections_scope::authority(&self.environment, "tenant-a", "user-a")
    }
    fn manifest(&self, metadata_root: &Path, tenant: &str) {
        write(
            metadata_root.join(".creator/workspace.json"),
            &json!({
                "id":"cws_123", "tenantId":tenant, "ownerId":"user-a", "name":"Fixture", "slug":"fixture",
                "templateId":"general_code_project", "fidelityMode":"close", "createdAt":"2026-10-01T00:00:00.000Z",
                "updatedAt":"2026-10-01T00:00:00.000Z", "rootDir":metadata_root, "gitInitialized":false
            }),
        );
    }
    fn conversations(&self, root: &Path, rows: Value) {
        write(
            root.join(".creator/conversations.json"),
            &json!({"workspaceId":"cws_123", "conversations":rows}),
        );
    }
}
fn conversation(id: &str) -> Value {
    json!({"id":id,"workspaceId":"cws_123","title":"Fixture thread","createdAt":"2026-10-01T00:00:00.000Z","updatedAt":"2026-10-01T00:00:00.000Z"})
}
fn write(path: PathBuf, value: &Value) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
}
fn scope() -> ServiceScope {
    ServiceScope {
        tenant_id: "tenant-a".into(),
        user_id: "user-a".into(),
        workspace_id: "cws_123".into(),
        conversation_id: "thread-1".into(),
    }
}
fn physical(path: &Path) -> PathBuf {
    let p = std::fs::canonicalize(path).unwrap();
    #[cfg(windows)]
    return PathBuf::from(
        p.to_string_lossy()
            .strip_prefix(r"\\?\")
            .unwrap_or(&p.to_string_lossy()),
    );
    #[cfg(not(windows))]
    p
}

#[test]
fn internal_workspace_and_exact_conversation_scope_preserve_principal_and_files() {
    let fixture = Fixture::new();
    let before = std::fs::read(fixture.workspace.join(".creator/conversations.json")).unwrap();
    let authority = fixture.authority();
    assert_eq!(
        authority.workspace_root("cws_123").unwrap(),
        physical(&fixture.workspace)
    );
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        Some(scope())
    );
    assert_eq!(
        authority.conversation_scope("cws_123", "draft").unwrap(),
        None
    );
    assert_eq!(
        before,
        std::fs::read(fixture.workspace.join(".creator/conversations.json")).unwrap()
    );
}

#[test]
fn malformed_mismatched_and_unpublished_metadata_are_refused() {
    let fixture = Fixture::new();
    for field in ["id", "tenantId"] {
        fixture.manifest(&fixture.workspace, "tenant-a");
        let file = fixture.workspace.join(".creator/workspace.json");
        let mut doc: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        doc[field] = json!("other");
        write(file, &doc);
        assert!(
            fixture.authority().workspace_root("cws_123").is_err(),
            "{field}"
        );
    }
    fixture.manifest(&fixture.workspace, "tenant-a");
    let file = fixture.workspace.join(".creator/workspace.json");
    let mut doc: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    doc["lifecycle"] = json!("creating");
    write(file, &doc);
    assert!(fixture.authority().workspace_root("cws_123").is_err());
    std::fs::write(fixture.workspace.join(".creator/workspace.json"), b"{}").unwrap();
    assert!(fixture.authority().workspace_root("cws_123").is_err());
}

#[test]
fn no_directory_guessing_or_cross_tenant_and_invalid_ids() {
    let fixture = Fixture::new();
    let authority = fixture.authority();
    for id in [
        "../cws_123",
        "cws_123/child",
        "cws_123\\child",
        "C:",
        "cws_123.",
        "nul",
        "a..b",
        "unknown",
    ] {
        assert!(authority.workspace_root(id).is_err(), "{id}");
    }
    let other = native_ai_connections_scope::authority(&fixture.environment, "tenant-b", "user-a");
    assert!(other.workspace_root("cws_123").is_err());
    let invalid =
        native_ai_connections_scope::authority(&fixture.environment, "../tenant-a", "user-a");
    assert!(invalid.workspace_root("cws_123").is_err());
    let missing = native_ai_connections_scope::authority(&BTreeMap::new(), "tenant-a", "user-a");
    assert!(missing.workspace_root("cws_123").is_err());
}

#[test]
fn unknown_manifest_data_keeps_node_json_semantics_without_changing_scope() {
    let fixture = Fixture::new();
    let path = fixture.workspace.join(".creator/workspace.json");
    let source = std::fs::read_to_string(&path).unwrap();
    let text = format!(
        "{},\"$serde_json::private::Number\":\"plain data\",\"future\":1e400,\"deep\":{}0{}}}",
        &source[..source.len() - 1],
        "[".repeat(20000),
        "]".repeat(20000)
    );
    std::fs::write(&path, text).unwrap();
    assert_eq!(
        fixture.authority().workspace_root("cws_123").unwrap(),
        physical(&fixture.workspace)
    );
}

#[test]
fn conversation_missing_blank_deleted_purged_and_wrong_envelope() {
    let fixture = Fixture::new();
    let authority = fixture.authority();
    let file = fixture.workspace.join(".creator/conversations.json");
    std::fs::remove_file(&file).unwrap();
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        None
    );
    std::fs::write(&file, b" \n").unwrap();
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        None
    );
    let mut deleted = conversation("thread-1");
    deleted["deletedAt"] = json!("2026-10-02T00:00:00.000Z");
    fixture.conversations(&fixture.workspace, json!([deleted]));
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        None
    );
    fixture.conversations(&fixture.workspace, json!([conversation("thread-1")]));
    write(
        fixture.workspace.join(".creator/archive-deletions.json"),
        &json!([{"conversationId":"thread-1","projectId":"","deletedAt":"2026-10-02T00:00:00.000Z","runIds":[]} ]),
    );
    assert!(authority.conversation_scope("cws_123", "thread-1").is_err());
    std::fs::remove_file(fixture.workspace.join(".creator/archive-deletions.json")).unwrap();
    write(
        file,
        &json!({"workspaceId":"other","conversations":[conversation("thread-1")]}),
    );
    assert!(authority.conversation_scope("cws_123", "thread-1").is_err());
}

#[test]
fn tenant_scoped_storage_and_legacy_nested_read_layout() {
    let fixture = Fixture::new();
    let environment = BTreeMap::from([(
        "CODEVALANCHE_WORKSPACE_ROOT".into(),
        fixture
            .storage
            .join("tenant-a")
            .to_string_lossy()
            .into_owned(),
    )]);
    assert_eq!(
        native_ai_connections_scope::authority(&environment, "tenant-a", "user-a")
            .workspace_root("cws_123")
            .unwrap(),
        physical(&fixture.workspace)
    );
    let nested = fixture.storage.join("tenant-a/tenant-a/cws_123");
    std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
    std::fs::rename(&fixture.workspace, &nested).unwrap();
    assert_eq!(
        fixture.authority().workspace_root("cws_123").unwrap(),
        physical(&nested)
    );
}

#[test]
fn hardlinked_manifest_and_conversation_files_are_refused() {
    let fixture = Fixture::new();
    for name in ["workspace.json", "conversations.json"] {
        let file = fixture.workspace.join(".creator").join(name);
        let alias = fixture.storage.join(format!("alias-{name}"));
        std::fs::hard_link(&file, &alias).unwrap();
        assert!(
            fixture
                .authority()
                .conversation_scope("cws_123", "thread-1")
                .is_err(),
            "{name}"
        );
        std::fs::remove_file(alias).unwrap();
    }
}

#[test]
fn scope_uses_the_admitted_user_and_preserves_archived_exact_lookup() {
    let fixture = Fixture::new();
    let mut row = conversation("thread-1");
    row["archived"] = json!(true);
    row["internalVoiceParentConversationId"] = json!("parent");
    fixture.conversations(&fixture.workspace, json!([row]));
    let authority = native_ai_connections_scope::authority(
        &fixture.environment,
        "tenant-a",
        "another-admitted-user",
    );
    let mut expected = scope();
    expected.user_id = "another-admitted-user".into();
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        Some(expected)
    );
}

#[test]
fn corrupt_conversation_rows_do_not_authorize_an_otherwise_valid_match() {
    let fixture = Fixture::new();
    for malformed in [
        json!({}),
        json!({"id":"other","workspaceId":"cws_123","title":"Invalid"}),
        {
            let mut row = conversation("other");
            row["automationProvenance"] = json!({"version":1,"automationId":"a","kind":"unknown"});
            row
        },
    ] {
        fixture.conversations(
            &fixture.workspace,
            json!([conversation("thread-1"), malformed]),
        );
        assert!(fixture
            .authority()
            .conversation_scope("cws_123", "thread-1")
            .is_err());
    }
}

#[test]
fn registry_removal_and_internal_directory_replacement_refuse_admission() {
    let fixture = Fixture::new();
    let authority = fixture.authority();
    authority.workspace_root("cws_123").unwrap();
    std::fs::rename(
        &fixture.workspace,
        fixture.workspace.with_file_name("previous"),
    )
    .unwrap();
    fixture.manifest(&fixture.workspace, "tenant-a");
    assert!(authority.workspace_root("cws_123").is_err());
    std::fs::write(fixture.workspace.join("registry-removed.json"), b"removed").unwrap();
    assert!(fixture.authority().workspace_root("cws_123").is_err());
}

#[test]
fn local_legacy_root_and_manifest_defaults_are_read_without_migration() {
    let fixture = Fixture::new();
    let local = fixture.storage.join("cws_legacy");
    fixture.manifest(&local, "local-dev");
    let file = local.join(".creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    manifest["id"] = json!("cws_legacy");
    manifest.as_object_mut().unwrap().remove("tenantId");
    manifest.as_object_mut().unwrap().remove("ownerId");
    write(file.clone(), &manifest);
    let before = std::fs::read(&file).unwrap();
    let authority =
        native_ai_connections_scope::authority(&fixture.environment, "local-dev", "local-user");
    assert_eq!(
        authority.workspace_root("cws_legacy").unwrap(),
        physical(&local)
    );
    assert_eq!(std::fs::read(file).unwrap(), before);
    assert!(!fixture.storage.join("local-dev/cws_legacy").exists());
}

#[cfg(windows)]
fn node_identity(root: &Path) -> Value {
    // CODEVALANCHE_TEST_NODE (the FN-2 runner's pinned v24.24.0) first: the
    // gitignored worktree toolchain exists only in the checkout that made it.
    let node = std::env::var_os("CODEVALANCHE_TEST_NODE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../test-results/fn2/toolchain/node-v24.24.0-win-x64/node.exe")
        });
    assert!(node.is_file(), "test Node missing at {}", node.display());
    let mut command = std::process::Command::new(node);
    command
        .args(["-e", "const fs=require('fs');const p=process.argv[1];const s=fs.lstatSync(p,{bigint:true});process.stdout.write(JSON.stringify({schemaVersion:1,realPath:fs.realpathSync.native(p),device:s.dev.toString(),inode:s.ino.toString(),birthtimeMs:s.birthtimeMs.toString()}))", &root.to_string_lossy()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit());
    let output = codevalanche_platform::spawn_background(&mut command)
        .unwrap()
        .wait_with_output()
        .unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[cfg(windows)]
#[test]
fn external_workspace_uses_node_v2_identity_and_account_sidecar() {
    let fixture = Fixture::new();
    let external = fixture.storage.parent().unwrap().join("adopted-project");
    std::fs::create_dir(&external).unwrap();
    let pointer =
        json!({"schemaVersion":2,"rootDir":external,"rootIdentity":node_identity(&external)});
    write(
        fixture.workspace.join(".creator/workspace-root.json"),
        &pointer,
    );
    let mut manifest: Value = serde_json::from_slice(
        &std::fs::read(fixture.workspace.join(".creator/workspace.json")).unwrap(),
    )
    .unwrap();
    manifest["rootDir"] = json!(external);
    manifest["gitManagement"] = json!("external_read_only");
    write(fixture.workspace.join(".creator/workspace.json"), &manifest);
    let authority = fixture.authority();
    assert_eq!(
        authority.workspace_root("cws_123").unwrap(),
        physical(&external)
    );
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        Some(scope())
    );
    let old = external.with_file_name("old-project");
    std::fs::rename(&external, old).unwrap();
    std::fs::create_dir(&external).unwrap();
    assert!(authority.workspace_root("cws_123").is_err());
}

#[cfg(windows)]
#[test]
fn legacy_external_metadata_remains_read_only_without_migration() {
    let fixture = Fixture::new();
    let external = fixture
        .storage
        .parent()
        .unwrap()
        .join("legacy-adopted-project");
    std::fs::create_dir(&external).unwrap();
    std::fs::rename(
        fixture.workspace.join(".creator"),
        external.join(".creator"),
    )
    .unwrap();
    let pointer_path = fixture.workspace.join(".creator/workspace-root.json");
    write(pointer_path.clone(), &json!({"rootDir": external}));
    let before = std::fs::read(&pointer_path).unwrap();
    let authority = fixture.authority();
    assert_eq!(
        authority.workspace_root("cws_123").unwrap(),
        physical(&external)
    );
    assert_eq!(
        authority.conversation_scope("cws_123", "thread-1").unwrap(),
        Some(scope())
    );
    assert_eq!(std::fs::read(pointer_path).unwrap(), before);
    assert!(!fixture.workspace.join(".creator/workspace.json").exists());
}

#[cfg(windows)]
#[test]
fn junction_metadata_and_workspace_roots_are_refused() {
    let fixture = Fixture::new();
    let original = fixture.workspace.join(".creator");
    let target = fixture.storage.join("redirected");
    std::fs::rename(&original, &target).unwrap();
    let result = std::process::Command::new("cmd.exe")
        .args([
            "/c",
            "mklink",
            "/J",
            &original.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .output()
        .unwrap();
    assert!(result.status.success(), "junction fixture creation failed");
    assert!(fixture.authority().workspace_root("cws_123").is_err());
}

#[cfg(windows)]
#[test]
fn invalid_external_pointer_identity_downgrade_and_missing_pointer_are_refused() {
    let fixture = Fixture::new();
    let external = fixture.storage.parent().unwrap().join("adopted-project");
    std::fs::create_dir(&external).unwrap();
    let pointer_path = fixture.workspace.join(".creator/workspace-root.json");
    let valid =
        json!({"schemaVersion":2,"rootDir":external,"rootIdentity":node_identity(&external)});
    for bad in [
        json!({"rootDir":external}),
        json!({"schemaVersion":2,"rootDir":"relative","rootIdentity":valid["rootIdentity"]}),
        {
            let mut bad = valid.clone();
            bad["rootIdentity"]["inode"] = json!("0");
            bad
        },
        {
            let mut bad = valid.clone();
            bad["rootIdentity"]["realPath"] = json!(fixture.workspace);
            bad
        },
    ] {
        write(pointer_path.clone(), &bad);
        assert!(fixture.authority().workspace_root("cws_123").is_err());
    }
    write(pointer_path.clone(), &valid);
    let alias = fixture.storage.join("pointer-alias.json");
    std::fs::hard_link(&pointer_path, &alias).unwrap();
    assert!(fixture.authority().workspace_root("cws_123").is_err());
    std::fs::remove_file(alias).unwrap();
    std::fs::remove_file(pointer_path).unwrap();
    let manifest_path = fixture.workspace.join(".creator/workspace.json");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
    manifest["rootDir"] = json!(external);
    manifest["gitManagement"] = json!("external_read_only");
    write(manifest_path, &manifest);
    assert!(fixture.authority().workspace_root("cws_123").is_err());
}
