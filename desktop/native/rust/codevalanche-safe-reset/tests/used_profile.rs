//! Safe Reset on a profile the app itself wrote: a screen used, an account
//! signed in, projects made, opened and deleted, agents that worked. Made by
//! the app's own writers, in made-up folders only.
use codevalanche_agent_durable_writer::Journal;
use codevalanche_projects::{registry, ProjectsContext};
use codevalanche_safe_reset::{apply_reset, preview_reset, ResetRequest};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

const NOW: &str = "2026-12-23T10:00:00.000Z";
const UNEXPLAINED: &str = "reset_protection_history_unavailable";

struct Used {
    root: PathBuf,
    projects: ProjectsContext,
    /// The person's own files: they stay as they are.
    kept: Vec<PathBuf>,
}
impl Used {
    fn new(name: &str) -> Self {
        let base = std::env::var_os("FN3_TEST_ROOT").map_or_else(std::env::temp_dir, PathBuf::from);
        let root = base.join(format!(
            "codevalanche-reset-used-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let state = root.join("Codevalanche Desktop");
        fs::create_dir_all(root.join("home")).unwrap();
        fs::create_dir_all(state.join(".creator-workspaces")).unwrap();
        let projects = ProjectsContext {
            storage_root: state.join(".creator-workspaces"),
            profile_dir: state,
            home_dir: root.join("home"),
            tenant_id: "local".into(),
            owner_id: "local-user".into(),
            now: NOW.into(),
            authorization: None,
        };
        let mut used = Self {
            root,
            projects,
            kept: vec![],
        };
        used.write_as_the_app();
        used
    }
    fn state(&self) -> &Path {
        &self.projects.profile_dir
    }
    fn store(&self) -> &Path {
        &self.projects.storage_root
    }
    fn journal(&self) -> PathBuf {
        self.state().join("agent-events-v2")
    }
    fn write_as_the_app(&mut self) {
        self.use_the_screen("local");
        // An account's part of the store (`local_profile`), and the record of a
        // guest's projects moved into it.
        self.use_the_screen("acct_1");
        for account in ["local", "acct_1"] {
            fs::write(self.store().join(account).join("account-owner.acct_1"), "").unwrap();
        }
        let moved = self.store().join("profile-migrations");
        fs::create_dir_all(&moved).unwrap();
        fs::write(moved.join("1-guest-to-acct_1.json"), "{}").unwrap();

        let opened = self.root.join("opened");
        fs::create_dir_all(&opened).unwrap();
        // One whose folder the person has moved away since.
        let gone = self.root.join("gone");
        fs::create_dir_all(&gone).unwrap();
        registry::handle(
            &self.projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Gone","fidelityMode":"close","rootDir":gone}),
        )
        .unwrap();
        fs::remove_dir_all(&gone).unwrap();
        for (body, deleted) in [
            // The app's own project behind the Tasks page.
            (
                json!({"name":"Tasks","fidelityMode":"close","reservedRole":"tasks_home"}),
                false,
            ),
            (
                json!({"name":"Opened","fidelityMode":"close","rootDir":opened}),
                false,
            ),
            (json!({"name":"Made here","fidelityMode":"close"}), false),
            (json!({"name":"Deleted","fidelityMode":"close"}), true),
        ] {
            let made =
                registry::handle(&self.projects, "POST", None, &BTreeMap::new(), &body).unwrap();
            let id = made["workspace"]["id"].as_str().unwrap();
            let folder = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
            fs::write(folder.join("code.txt"), "the person's code").unwrap();
            self.kept.push(folder.join("code.txt"));
            if deleted {
                registry::handle(
                    &self.projects,
                    "DELETE",
                    Some(id),
                    &BTreeMap::new(),
                    &Value::Null,
                )
                .unwrap();
            }
        }

        fs::write(self.state().join("settings.json"), "{}").unwrap();
        self.run_an_agent();
    }
    fn use_the_screen(&self, account: &str) {
        let units = |text: &str| text.encode_utf16().collect::<Vec<_>>();
        let answer = codevalanche_desktop_route_domains::studio_app_ui_state::handle(
            &self.store().join(account),
            &units(account),
            &units("local-user"),
            "PATCH",
            r#"{"sidebarCollapsed":true}"#,
            NOW,
            Default::default(),
        );
        assert_eq!(answer["status"], 200, "{answer}");
        assert!(self
            .store()
            .join(account)
            .join(".creator-private/studio-ui-state.json")
            .is_file());
    }
    fn run_an_agent(&self) {
        let mut journal = Journal::open(&self.journal(), NOW, "test-owner").unwrap();
        journal
            .append(&json!({"v":1,"runId":"run_old","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"test"}}), NOW)
            .unwrap();
    }
    fn request(&self) -> ResetRequest {
        ResetRequest {
            state_root: self.state().into(),
            workspace_storage_root: self.store().into(),
            selected_project_paths: vec![],
            allowed_external_roots: vec![],
            legacy_settings_path: None,
            legacy_settings_allowed_root: None,
        }
    }
    fn reset(&self) {
        let plan = preview_reset(&self.request()).unwrap();
        assert!(plan.refused.is_empty(), "{:?}", plan.refused);
        let report = apply_reset(&self.request(), &plan.plan_id).unwrap();
        assert!(report.completed, "{:?}", report.refused);
        for file in &self.kept {
            assert_eq!(
                fs::read_to_string(file).unwrap(),
                "the person's code",
                "{}",
                file.display()
            );
        }
    }

    fn restart(&self) {
        use codevalanche_safe_reset::{delete_taken_away, finish_at_start, window_reset_id};
        let state = self.state();
        let record = state.join(".safe-reset-pending.json");
        let proof = state.join(".safe-reset-journal-moved");
        assert!(record.is_file() && proof.is_file());
        // The desktop completes this step before it reopens the registry.
        let finished = finish_at_start(state).expect("pending reset on startup");
        assert_eq!(finished.kept, 0);
        assert!(!record.exists() && !proof.exists());
        assert!(!self.journal().exists());
        let reset_id = window_reset_id(state).expect("reset visible to Studio");
        assert_eq!(finish_at_start(state), None);
        assert_eq!(window_reset_id(state), Some(reset_id));
        delete_taken_away(state).unwrap();
        for file in &self.kept {
            assert_eq!(fs::read_to_string(file).unwrap(), "the person's code");
        }
    }
}
impl Drop for Used {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn a_profile_the_app_wrote_is_reset_to_the_end_and_can_be_used_and_reset_again() {
    let mut used = Used::new("whole");
    used.reset();
    assert!(!used.state().join("settings.json").exists());
    assert!(!used.journal().exists());
    // The app starts on what is left, is used, and is reset once more.
    used.restart();
    fs::remove_dir_all(used.root.join("opened")).unwrap();
    used.kept
        .retain(|file| !file.starts_with(used.root.join("opened")));
    used.write_as_the_app();
    used.reset();
    used.restart();
}

#[test]
fn anything_the_app_did_not_write_there_still_refuses_the_reset() {
    let used = Used::new("unexplained");
    let store = used.store();
    let marker = |id: &str, deleted: Value| {
        json!({"workspaceId":id,"tenantId":"local","removedAt":NOW,"appDataDeletedAt":deleted})
            .to_string()
    };
    for (entry, text) in [
        // A project whose registration is gone.
        ("local/cws_lost/code.txt", "code".to_string()),
        ("local/cws_lost/.creator/conversations.json", "{}".into()),
        // Removed from the list only, or marked under another project's name.
        (
            "local/cws_removed/registry-removed.json",
            marker("cws_removed", Value::Null),
        ),
        (
            "local/cws_renamed/registry-removed.json",
            marker("cws_other", json!(NOW)),
        ),
        ("local/cws_broken/registry-removed.json", "{".into()),
        // Known names in the wrong place, or holding more than the app's files.
        ("local/profile-migrations/1.json", "{}".into()),
        ("local/cws_deep/studio-ui-state.json", "{}".into()),
        ("profile-migrations/project/code.txt", "code".into()),
        ("local/.creator-private/project/code.txt", "code".into()),
        ("local/notes.txt", "notes".into()),
    ] {
        let path = store.join(entry);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        assert_eq!(
            preview_reset(&used.request())
                .err()
                .map(|error| error.code()),
            Some(UNEXPLAINED),
            "{entry}"
        );
        fs::remove_file(&path).unwrap();
        let mut folder = path.parent().unwrap();
        while folder != store && fs::remove_dir(folder).is_ok() {
            folder = folder.parent().unwrap();
        }
    }
    assert!(used.state().join("settings.json").is_file());
    used.reset();
}
