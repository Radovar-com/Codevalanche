use browser_bootstrap::{Context, handle, metadata_root, read_workspace};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
struct Fixture {
    root: PathBuf,
    context: Context,
}
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../scratchpad/fn5")
            .join(format!(
                "bootstrap-rust-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let context = Context {
            storage_root: root.join("registry"),
            profile_dir: Some(root.join("profile")),
            tenant_id: "tenant_fixture".into(),
            user_id: "owner_fixture".into(),
            pc_name: "Fixture PC".into(),
            browser_policy: false,
            now: Some("2026-10-28T12:00:00.000Z".into()),
        };
        fs::create_dir_all(context.profile_dir.as_ref().unwrap()).unwrap();
        Self { root, context }
    }
    fn workspace(&self, id: &str) -> PathBuf {
        let root = self
            .context
            .storage_root
            .join(&self.context.tenant_id)
            .join(id);
        fs::create_dir_all(root.join(".creator")).unwrap();
        fs::write(root.join(".creator/workspace.json"),serde_json::to_vec(&json!({"id":id,"tenantId":self.context.tenant_id,"ownerId":self.context.user_id,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":root,"gitInitialized":false,"gitManagement":"codevalanche"})).unwrap()).unwrap();
        root
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let base =
            fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5"))
                .unwrap();
        assert!(self.root.starts_with(base));
        fs::remove_dir_all(&self.root).unwrap();
    }
}
fn body(c: &Context, q: &[(&str, &str)]) -> Value {
    let a = handle(
        "GET",
        &q.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<Vec<_>>(),
        c,
    );
    serde_json::from_slice(&a.body).unwrap()
}
#[test]
fn duplicate_and_unknown_queries_are_rejected_before_disk() {
    let f = Fixture::new();
    for q in [
        vec![("workspaceId", "a"), ("workspaceId", "b")],
        vec![("userId", "spoof")],
        vec![("tab", "")],
    ] {
        let a = handle(
            "GET",
            &q.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<Vec<_>>(),
            &f.context,
        );
        assert_eq!(a.status, 400)
    }
    assert!(!f.context.storage_root.exists());
}
#[test]
fn invalid_tenants_never_create_or_escape_registry() {
    let f = Fixture::new();
    for tenant in ["../escape", "CON", "com1.txt", "a:b", "bad.", "a\\b"] {
        let mut c = f.context.clone();
        c.tenant_id = tenant.into();
        assert_eq!(handle("GET", &[], &c).status, 503);
    }
    assert!(!f.context.storage_root.exists());
}
#[test]
fn canonical_resolver_refuses_unpublished_and_traversal() {
    let f = Fixture::new();
    let root = f.workspace("cws_fixture");
    let path = root.join(".creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    manifest["lifecycle"] = json!("creating");
    fs::write(path, manifest.to_string()).unwrap();
    assert!(read_workspace(&f.context, "cws_fixture").is_err());
    assert!(read_workspace(&f.context, "../fixture").is_err());
    assert_eq!(body(&f.context, &[])["shellProps"]["workspaces"], json!([]));
}
#[test]
fn metadata_root_uses_server_identity_instead_of_supplied_path() {
    let f = Fixture::new();
    let root = f.workspace("cws_fixture");
    assert_eq!(
        metadata_root(
            &f.context,
            &json!({"id":"cws_fixture","rootDir":"C:\\untrusted"})
        )
        .unwrap(),
        root.join(".creator")
    );
}
#[test]
fn private_profile_and_ancestor_roots_are_refused() {
    let mut f = Fixture::new();
    f.context.storage_root = f.context.profile_dir.as_ref().unwrap().join("workspaces");
    let root = f.workspace("cws_fixture");
    f.context.browser_policy = true;
    assert!(read_workspace(&f.context, "cws_fixture").is_ok());
    let slot = f
        .context
        .storage_root
        .join(&f.context.tenant_id)
        .join("cws_private");
    fs::create_dir_all(slot.join(".creator")).unwrap();
    let profile = f.context.profile_dir.as_ref().unwrap();
    fs::create_dir_all(profile.join(".creator")).unwrap();
    let mut private_manifest: Value =
        serde_json::from_slice(&fs::read(root.join(".creator/workspace.json")).unwrap()).unwrap();
    private_manifest["id"] = json!("cws_private");
    private_manifest["rootDir"] = json!(profile);
    private_manifest
        .as_object_mut()
        .unwrap()
        .remove("gitManagement");
    fs::write(
        profile.join(".creator/workspace.json"),
        private_manifest.to_string(),
    )
    .unwrap();
    fs::write(
        slot.join(".creator/workspace-root.json"),
        json!({"rootDir":f.context.profile_dir}).to_string(),
    )
    .unwrap();
    assert!(read_workspace(&f.context, "cws_private").is_err());
    let mut missing = f.context.clone();
    missing.profile_dir = None;
    assert!(read_workspace(&missing, "cws_fixture").is_err());
}
#[test]
fn removed_registry_marker_hides_even_malformed_bytes() {
    let f = Fixture::new();
    let root = f.workspace("cws_fixture");
    fs::write(root.join("registry-removed.json"), "malformed marker").unwrap();
    assert_eq!(body(&f.context, &[])["shellProps"]["workspaces"], json!([]));
}
#[test]
fn completed_legacy_journal_updates_manifest_and_clears_journal() {
    let f = Fixture::new();
    let root = f.workspace("cws_fixture");
    fs::write(root.join("changed.txt"), "fixture text").unwrap();
    use codevalanche_fs_journal::meta::hash_bytes;
    fs::write(root.join(".creator/mutation-journal.json"),json!({"version":1,"workspaceId":"cws_fixture","runId":"run_fixture","source":"assistant_turn","actor":"assistant","summary":"fixture","turnId":null,"createdAt":"2026-10-28T13:00:00.000Z","files":[{"relativePath":"changed.txt","action":"write","contentSha256":hash_bytes(b"fixture text"),"previousContentSha256":null}]}).to_string()).unwrap();
    let manifest = read_workspace(&f.context, "cws_fixture").unwrap();
    assert_eq!(manifest["updatedAt"], "2026-10-28T13:00:00.000Z");
    assert!(!root.join(".creator/mutation-journal.json").exists());
}
#[test]
fn native_workspace_open_keeps_turn_files_until_explicit_restore() {
    let f = Fixture::new();
    let root = f.workspace("cws_fixture");
    fs::write(root.join("source.txt"), "before").unwrap();
    let store = codevalanche_fs_journal::turn::TurnStore::open(
        &root,
        f.context.profile_dir.as_ref().unwrap(),
    )
    .unwrap();
    let owner = u32::MAX;
    store.begin_with_owner("run_fixture", 1000, owner).unwrap();
    fs::write(root.join("source.txt"), "after").unwrap();

    read_workspace(&f.context, "cws_fixture").unwrap();
    assert_eq!(
        fs::read_to_string(root.join("source.txt")).unwrap(),
        "after"
    );

    let report = store.recover_with_dead_owners(2000, &[owner]).unwrap();
    assert_eq!(report.interrupted, vec!["run_fixture"]);
    assert_eq!(
        fs::read_to_string(root.join("source.txt")).unwrap(),
        "before"
    );
}
