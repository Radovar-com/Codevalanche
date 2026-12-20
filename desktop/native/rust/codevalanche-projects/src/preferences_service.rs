//! General Settings owns the Projects preference document. Projects changes one field.
use super::*;
use codevalanche_settings_domain::{NoRuntimeEvidence, SettingsEnvironment, SettingsStore};
use std::path::Path;

pub trait ProjectsSettingsService {
    fn desktop_settings_store(&self) -> Option<&SettingsStore> {
        None
    }

    fn remembered_add_project_directory(&self, ctx: &ProjectsContext) -> Option<String> {
        let preferences = super::projects(ctx);
        let directory = preferences["lastAddProjectDirectory"].as_str()?;
        (!directory.is_empty()).then(|| directory.to_owned())
    }

    fn remember_add_project_directory(
        &self,
        ctx: &ProjectsContext,
        project_root: &Path,
    ) -> ProjectsResult<()>;
}

/// The fallback may update an existing document. The injected host owner
/// retains responsibility for creating the first Settings document.
pub struct ExistingProjectsSettings;
impl ProjectsSettingsService for ExistingProjectsSettings {
    fn remember_add_project_directory(
        &self,
        ctx: &ProjectsContext,
        root: &Path,
    ) -> ProjectsResult<()> {
        let directory = root.parent().unwrap_or(root).to_string_lossy();
        merge_directory(ctx, &directory).map(|_| ())
    }
}

pub fn merge_directory(ctx: &ProjectsContext, directory: &str) -> ProjectsResult<String> {
    let path = application_settings(ctx)?
        .environment
        .settings_path()
        .ok_or_else(|| error(409, "settings_unavailable", "settings_unavailable"))?;
    // The explicit environment prevents the fallback from creating a new file.
    let store = SettingsStore::new(SettingsEnvironment::explicit(path));
    let result = store.mutate_lossless(None, &NoRuntimeEvidence, |current| {
        let mut next = current.clone();
        if !next
            .get("projects")
            .is_some_and(|projects| projects.is_object())
        {
            next["projects"] = json!({}).into();
        }
        next["projects"]["lastAddProjectDirectory"] = json!(directory).into();
        next
    })?;
    if result["ok"] == true {
        return Ok(result["settings"]["projects"]["lastAddProjectDirectory"]
            .as_str()
            .unwrap_or("")
            .to_owned());
    }
    if result["loadState"] == "missing_file" {
        return Err(error(
            409,
            "projects_settings_service_required",
            "The native Settings service must create and validate the first-run Settings document.",
        ));
    }
    let code = result["error"].as_str().unwrap_or("settings_unavailable");
    Err(error(409, code, code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_settings_domain::{
        LosslessValue, NoRuntimeEvidence, SettingsEnvironment, SettingsStore,
    };
    use std::{fs, path::PathBuf, process::Command, sync::Barrier};

    #[test]
    fn project_and_diff_readers_share_the_explicit_settings_document() {
        const FIXTURE: &str = "CV_PROJECT_SETTINGS_READERS_FIXTURE";
        let Some(root) = std::env::var_os(FIXTURE) else {
            let temp = tempfile::tempdir().expect("synthetic Projects fixture");
            let child = Command::new(std::env::current_exe().expect("test binary"))
                .args([
                    "--exact",
                    "preferences::service::tests::project_and_diff_readers_share_the_explicit_settings_document",
                    "--nocapture",
                ])
                .env(FIXTURE, temp.path())
                .env("CODEVALANCHE_DESKTOP_SETTINGS_PATH", temp.path().join("selected.json"))
                .output()
                .expect("isolated Projects readers");
            let stdout = String::from_utf8_lossy(&child.stdout);
            let stderr = String::from_utf8_lossy(&child.stderr);
            assert!(child.status.success() && stdout.contains("1 passed"), "{stdout}\n{stderr}");
            return;
        };
        let root = PathBuf::from(root);
        let profile = root.join("profile");
        fs::create_dir(&profile).unwrap();
        let implicit = profile.join("settings.json");
        let selected = root.join("selected.json");
        fs::write(&implicit, br#"{"projects":{"lastAddProjectDirectory":"implicit"},"diff":{"ignoreWhitespaceByDefault":false}}"#).unwrap();
        fs::write(&selected, br#"{"projects":{"lastAddProjectDirectory":" selected "},"diff":{"ignoreWhitespaceByDefault":true}}"#).unwrap();
        let context = ProjectsContext {
            storage_root: root.join("registry"),
            profile_dir: profile,
            home_dir: root.join("home"),
            tenant_id: "synthetic".into(),
            owner_id: "synthetic-owner".into(),
            now: "2026-12-03T00:00:00.000Z".into(),
            authorization: None,
        };
        assert_eq!(super::super::handle(&context, "GET", &Value::Null).unwrap(), json!({"lastAddProjectDirectory":"selected"}));
        assert_eq!(ExistingProjectsSettings.remembered_add_project_directory(&context).as_deref(), Some("selected"));
        let override_query = [("ignoreWhitespace".into(), "0".into())].into_iter().collect();
        assert_eq!(crate::compare::whitespace(&context, &Default::default()), json!({"ignoreWhitespace":true,"source":"default","persistedDefault":true}));
        assert_eq!(crate::compare::whitespace(&context, &override_query), json!({"ignoreWhitespace":false,"source":"override","persistedDefault":true}));
        fs::remove_file(selected).unwrap();
        assert_eq!(super::super::handle(&context, "GET", &Value::Null).unwrap(), json!({"lastAddProjectDirectory":""}));
        assert_eq!(crate::compare::whitespace(&context, &Default::default())["persistedDefault"], false);
    }

    #[test]
    fn project_settings_writer_shares_selected_document() {
        const FIXTURE: &str = "CV_PROJECT_SETTINGS_WRITER_FIXTURE";
        let Some(root) = std::env::var_os(FIXTURE) else {
            let temp = tempfile::tempdir().expect("synthetic Projects fixture");
            let child = Command::new(std::env::current_exe().expect("test binary"))
                .args([
                    "--exact",
                    "preferences::service::tests::project_settings_writer_shares_selected_document",
                    "--nocapture",
                ])
                .env(FIXTURE, temp.path())
                .env(
                    "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
                    temp.path().join("selected").join("settings.json"),
                )
                .output()
                .expect("isolated Projects writer witness");
            let stdout = String::from_utf8_lossy(&child.stdout);
            let stderr = String::from_utf8_lossy(&child.stderr);
            assert!(
                child.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{stderr}"
            );
            return;
        };
        let root = PathBuf::from(root);
        assert!(root.is_absolute());
        let profile = root.join("profile");
        fs::create_dir(&profile).expect("synthetic profile");
        let alternate = root.join("selected");
        fs::create_dir(&alternate).expect("synthetic explicit directory");
        let selected = alternate.join("settings.json");
        let implicit = profile.join("settings.json");
        assert_eq!(
            std::env::var_os("CODEVALANCHE_DESKTOP_SETTINGS_PATH").as_deref(),
            Some(selected.as_os_str())
        );
        let context = ProjectsContext {
            storage_root: root.join("registry"),
            profile_dir: profile,
            home_dir: root.join("home"),
            tenant_id: "synthetic".into(),
            owner_id: "synthetic-owner".into(),
            now: "2026-12-03T00:00:00.000Z".into(),
            authorization: None,
        };
        let original = br#"{"schemaVersion":"1.0.0","providers":[],"projects":{"lastAddProjectDirectory":"","extension":"\uD800"},"notifications":{"enabled":false},"extension":{"reserve":69}}"#;
        let original_document =
            LosslessValue::parse(std::str::from_utf8(original).expect("fixture UTF-8"))
                .expect("fixture JSON");
        let fallback = br#"{"schemaVersion":"1.0.0","providers":[],"projects":{"lastAddProjectDirectory":""}}"#;
        fs::write(&implicit, fallback).expect("implicit witness");
        let store = SettingsStore::new(SettingsEnvironment::explicit(&selected));
        for round in 0..20 {
            fs::write(&selected, original).expect("explicit settings");
            let directory = root
                .join(format!("project-parent-{round}"))
                .to_string_lossy()
                .into_owned();
            let start = Barrier::new(2);
            std::thread::scope(|scope| {
                let project = scope.spawn(|| {
                    start.wait();
                    merge_directory(&context, &directory)
                });
                let settings = scope.spawn(|| {
                    start.wait();
                    store.mutate_lossless(None, &NoRuntimeEvidence, |current| {
                        let mut next = current.clone();
                        next["notifications"]["enabled"] = json!(true).into();
                        next
                    })
                });
                project
                    .join()
                    .expect("Projects worker")
                    .expect("Projects write");
                assert_eq!(
                    settings
                        .join()
                        .expect("Settings worker")
                        .expect("Settings write")["ok"],
                    true
                );
            });
            let document =
                LosslessValue::parse(&fs::read_to_string(&selected).expect("explicit document"))
                    .expect("JSON");
            assert_eq!(
                document["projects"]["lastAddProjectDirectory"].as_str(),
                Some(directory.as_str()),
                "round {round}"
            );
            assert_eq!(document["notifications"]["enabled"], true, "round {round}");
            assert_eq!(
                document["projects"]["extension"],
                original_document["projects"]["extension"]
            );
            assert_eq!(document["extension"], original_document["extension"]);
            assert_eq!(
                fs::read(&implicit).expect("implicit witness"),
                fallback.as_slice()
            );
        }
        fs::remove_file(&selected).expect("fixture selection can disappear");
        let error = merge_directory(&context, &root.to_string_lossy())
            .expect_err("missing explicit settings");
        assert_eq!(error.code, "projects_settings_service_required");
        assert!(!selected.exists());
        assert_eq!(
            fs::read(&implicit).expect("implicit witness"),
            fallback.as_slice()
        );
    }
}
