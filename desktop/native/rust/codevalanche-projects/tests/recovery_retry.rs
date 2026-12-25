use codevalanche_projects::{files, snapshots, studio, ProjectsContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;

struct Project {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    manifest: Value,
}

impl Project {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ProjectsContext {
            storage_root: temp.path().join("storage"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "fixture".into(),
            owner_id: "owner".into(),
            now: "2026-10-28T00:00:00.000Z".into(),
            authorization: None,
        };
        let root = ctx.workspace_dir("fixture").unwrap();
        std::fs::create_dir_all(root.join(".creator")).unwrap();
        let manifest = json!({
            "id":"fixture", "tenantId":"fixture", "ownerId":"owner", "rootDir":root,
            "name":"Fixture", "slug":"fixture", "templateId":"general_code_project",
            "fidelityMode":"exact", "brief":null, "createdAt":ctx.now, "updatedAt":ctx.now,
            "gitInitialized":false, "gitManagement":"codevalanche"
        });
        codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest)
            .unwrap();
        studio::set_preview_session(&ctx, &manifest, Value::Null).unwrap();
        Self {
            _temp: temp,
            ctx,
            manifest,
        }
    }

    fn path(&self, name: &str) -> std::path::PathBuf {
        self.ctx.root(&self.manifest).unwrap().join(name)
    }

    fn journal(&self) -> std::path::PathBuf {
        self.ctx
            .metadata_root(&self.manifest)
            .unwrap()
            .join(".creator/mutation-journal.json")
    }

    fn save(&self, name: &str) -> Result<Value, codevalanche_projects::ProjectsError> {
        files::handle(
            &self.ctx,
            &self.manifest,
            "PUT",
            "files",
            &BTreeMap::new(),
            &json!({"path":name,"content":"before","expectedPreviousContentSha256":"absent"}),
        )
    }

    fn legacy(files: &[(&str, &str)]) -> Self {
        let project = Self::new();
        let entries = files.iter().map(|(name, text)| {
            project.save(name).unwrap();
            std::fs::write(project.path(name), text).unwrap();
            json!({"relativePath":name,"action":"write","contentSha256":files::tree::hash(b"after"),
                "previousContentSha256":files::tree::hash(b"before")})
        }).collect::<Vec<_>>();
        let journal = json!({"version":1,"workspaceId":"fixture","runId":"r","source":"file_save",
            "actor":"user","summary":"Saved files.","turnId":null,"createdAt":"2026-10-28T00:01:00.000Z","files":entries});
        codevalanche_projects::fs::write_json(&project.journal(), &journal).unwrap();
        project
    }

    fn panels(&self) -> Value {
        studio::handle(
            &self.ctx,
            &self.manifest,
            "GET",
            "studio-panels",
            &BTreeMap::new(),
            &Value::Null,
        )
        .unwrap()["panels"]
            .clone()
    }

    fn blocked(&self) {
        assert_eq!(
            self.save("other.txt").unwrap_err().code,
            "mutation_recovery_failed"
        );
        assert!(!self.path("other.txt").exists());
    }
}

#[test]
fn ambiguous_snapshot_stays_blocked_until_the_actual_file_matches() {
    let p = Project::legacy(&[("source.txt", "partial")]);
    let initial = p.panels();
    let status = &initial["workspaceDurability"];
    assert_eq!(status["interruptedMutation"], true);
    assert_eq!(status["journalStatus"], "present");
    let id = initial["latestWorkspaceSnapshotId"].as_str().unwrap();
    let post = |body: Value| {
        snapshots::handle(
            &p.ctx,
            &p.manifest,
            "POST",
            &format!("snapshots/{id}"),
            &BTreeMap::new(),
            &body,
        )
    };
    let refusal = post(json!({"action":"restore"})).unwrap_err();
    assert_eq!(refusal.code, "snapshot_restore_conflicts_unreviewed");
    let authority = refusal.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
    assert!(authority.is_object());
    assert_eq!(
        post(json!({"action":"restore","reviewedConflictAuthority":authority}))
            .unwrap_err()
            .code,
        "mutation_recovery_failed"
    );
    assert_eq!(std::fs::read(p.path("source.txt")).unwrap(), b"partial");
    let original = std::fs::read(p.journal()).unwrap();
    p.blocked();
    std::fs::write(p.path("source.txt"), "other").unwrap();
    assert_eq!(p.panels()["workspaceDurability"], *status);
    p.blocked();
    assert_eq!(std::fs::read(p.journal()).unwrap(), original);
    std::fs::write(p.path("source.txt"), "after").unwrap();
    let retry = p.panels();
    println!(
        "legacy {}",
        json!({"initial":status,"retry":retry["workspaceDurability"]})
    );
    assert_eq!(retry["workspaceDurability"]["interruptedMutation"], false);
    assert!(!p.journal().exists());
    p.save("other.txt").unwrap();
    assert_eq!(std::fs::read(p.path("source.txt")).unwrap(), b"after");
}

#[test]
fn retry_on_save_accepts_a_return_to_the_original_contents() {
    let p = Project::legacy(&[("source.txt", "mixed!")]);
    p.blocked();
    std::fs::write(p.path("source.txt"), "before").unwrap();
    p.save("other.txt").unwrap();
    assert!(!p.journal().exists());
    assert_eq!(std::fs::read(p.path("source.txt")).unwrap(), b"before");
}

#[test]
fn all_files_must_match_the_same_side_of_the_change() {
    for (final_text, outcome) in [("before", "rolled_back"), ("after", "completed")] {
        let p = Project::legacy(&[("first.txt", "after"), ("second.txt", "before")]);
        let original = std::fs::read(p.journal()).unwrap();
        p.blocked();
        std::fs::write(p.path("second.txt"), "third").unwrap();
        p.blocked();
        assert_eq!(std::fs::read(p.journal()).unwrap(), original);
        for name in ["first.txt", "second.txt"] {
            std::fs::write(p.path(name), final_text).unwrap();
        }
        let status = studio::durability(&p.ctx, &p.manifest).unwrap();
        assert_eq!(status["recoveredMutation"], outcome);
        assert!(!p.journal().exists());
        p.save("other.txt").unwrap();
    }
}

#[test]
fn cold_completed_change_permits_saving() {
    let p = Project::legacy(&[("source.txt", "after")]);
    assert_eq!(
        p.panels()["workspaceDurability"]["interruptedMutation"],
        false
    );
    assert!(!p.journal().exists());
    p.save("other.txt").unwrap();
}

#[cfg(windows)]
#[test]
fn exclusive_native_journal_reports_unavailable_then_allows_retry() {
    use std::os::windows::fs::OpenOptionsExt;
    let p = Project::new();
    let root = p.path(".creator/mutations/journal");
    std::fs::create_dir_all(&root).unwrap();
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(root.join("journal-000000.log"))
        .unwrap();
    let status = studio::durability(&p.ctx, &p.manifest).unwrap();
    assert!(!status["rustRecovery"]["failed"]
        .as_array()
        .unwrap()
        .is_empty());
    let held = p.panels();
    p.blocked();
    drop(lock);
    let released = p.panels();
    p.save("other.txt").unwrap();
    println!(
        "native {}",
        json!({"initial":held["workspaceDurability"],"retry":released["workspaceDurability"]})
    );
    assert_eq!(
        released["workspaceDurability"]["interruptedMutation"],
        false
    );
    assert_eq!(released["workspaceDurability"]["journalStatus"], "clear");
    assert_eq!(held["workspaceDurability"]["interruptedMutation"], true);
    assert_eq!(held["workspaceDurability"]["journalStatus"], "unavailable");
}

#[cfg(windows)]
#[test]
fn a_new_exclusive_lock_invalidates_a_previous_clean_read() {
    use std::os::windows::fs::OpenOptionsExt;
    let p = Project::new();
    p.save("source.txt").unwrap();
    let segment = p.path(".creator/mutations/journal/journal-000000.log");
    let initial = p.panels();
    assert_eq!(initial["workspaceDurability"]["interruptedMutation"], false);
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(segment)
        .unwrap();
    let held = p.panels();
    assert_eq!(held["workspaceDurability"]["journalStatus"], "unavailable");
    assert_eq!(
        held["latestWorkspaceSnapshotId"],
        initial["latestWorkspaceSnapshotId"]
    );
    p.blocked();
    drop(lock);
    assert_eq!(
        p.panels()["workspaceDurability"]["interruptedMutation"],
        false
    );
    p.save("other.txt").unwrap();
}
