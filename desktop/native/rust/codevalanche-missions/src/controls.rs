//! The owner's settings edits from the Studio, each with the revision the UI
//! read (a stale one is refused with Node's code, nothing written).

use serde_json::{json, Value};

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, Lifecycle, Project};
use crate::text::Code;

pub const SETTINGS_ACTIONS: [&str; 2] = ["restart", "archive"];
pub const RESTART_REQUEST_SCALARS: usize = 256;
pub const RESTART_REASON_SCALARS: usize = 2000;
const AUTONOMY_MODES: [&str; 3] = ["controlled", "automatic", "autonomous"];
const DATA_BOUNDARIES: [&str; 2] = ["inherit", "device_only"];
const GOAL_SCALARS: usize = 8000;
const FOLDER_COUNT: usize = 32;
const MAX_FREE_GB: u64 = 1_000_000;
const MIN_SECONDS: u64 = 60;
const MAX_SECONDS: u64 = 86_400;
const PATCH_FIELDS: [&str; 17] = [
    "fetchBeforeStart", "projectMessages", "resetUnreadableSettings", "agentModel", "resumeAfterLimit", "askBeforeMerge", "goal",
    "agentEnv", "setupCommand", "minFreeGb", "heavyCommands", "localAccess", "preapprovedFolderPaths",
    "useWorktrees", "nudgeAfterSeconds", "restartAfterSeconds", "giveUpAfterSeconds",
];

#[cfg(test)]
pub(crate) fn settings_write_contract() -> Value {
    json!({
        "modes": AUTONOMY_MODES, "boundaries": DATA_BOUNDARIES, "patch": PATCH_FIELDS,
        "goalScalars": GOAL_SCALARS, "folderCount": FOLDER_COUNT, "maxFreeGb": MAX_FREE_GB,
        "minSeconds": MIN_SECONDS, "maxSeconds": MAX_SECONDS,
        "actions": SETTINGS_ACTIONS, "requestIdScalars": RESTART_REQUEST_SCALARS, "reasonScalars": RESTART_REASON_SCALARS,
    })
}

fn stale(code: &'static str) -> MissionsError {
    MissionsError::conflict(code, "This project changed since the settings were read.")
}

fn invalid() -> MissionsError {
    MissionsError::invalid("projects_settings_invalid", "These settings are not valid.")
}

fn open(project: &Project) -> MissionsResult<()> {
    if project.lifecycle == Lifecycle::Archived {
        return Err(MissionsError::conflict("projects_mode_unavailable", "This project is archived."));
    }
    Ok(())
}

impl Missions {
    /// The owner's own message names folders taken out before: they are given again.
    pub fn folders_given_again(&self, project: &Project, named: &[String]) -> MissionsResult<Project> {
        if !named.iter().any(|folder| project.settings.folder_removed(folder)) {
            return Ok(project.clone());
        }
        let named = named.to_vec();
        self.store.update_project(&project.workspace_id, move |p| {
            p.settings.removed_folder_paths.retain(|gone| !named.iter().any(|folder| crate::model::same_folder(folder, gone)));
            Ok(())
        })
    }

    /// "Continue on its own after the limit resets" is off (Project settings):
    /// an agent its plan's limit paused stops instead of waiting, and the
    /// coordinator learns why, once.
    pub(crate) fn stop_at_limit(&self, project: &Project, agent: &Agent, run_id: &str) -> MissionsResult<()> {
        let stopped = self.stop_locked(agent, |run| self.ports.cancel(run), None)?;
        let words = "It reached its plan's usage limit and was stopped: continuing after the limit resets is off in Project settings.";
        self.report(project, &stopped, Some(run_id), Some(Code::AgentStopped), Some(words), true)
    }

    /// `{action:"autonomy"}`. `supported` are the modes the coordinator's
    /// harness has a permission profile for.
    pub fn set_autonomy(&self, workspace_id: &str, expected: u64, mode: &str, supported: &[&str]) -> MissionsResult<Project> {
        if !AUTONOMY_MODES.contains(&mode) {
            return Err(MissionsError::invalid("projects_command_invalid", "Unknown autonomy mode."));
        }
        if !supported.contains(&mode) {
            return Err(MissionsError::conflict(
                "projects_autonomy_mode_unsupported",
                "The coordinator's model has no permission profile for this mode.",
            ));
        }
        let mode = mode.to_owned();
        let project = self.store.update_project(workspace_id, move |p| {
            open(p)?;
            if p.autonomy_revision != expected {
                return Err(stale("projects_autonomy_revision_stale"));
            }
            p.autonomy = Some(json!({"mode": mode}));
            p.autonomy_revision += 1;
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(project)
    }

    /// `{action:"data_policy"}`.
    pub fn set_data_policy(&self, workspace_id: &str, expected: u64, boundary: &str) -> MissionsResult<Project> {
        if !DATA_BOUNDARIES.contains(&boundary) {
            return Err(MissionsError::invalid("projects_command_invalid", "Unknown data boundary."));
        }
        let boundary = boundary.to_owned();
        let project = self.store.update_project(workspace_id, move |p| {
            open(p)?;
            if p.data_policy_revision != expected {
                return Err(stale("projects_data_policy_revision_stale"));
            }
            p.data_policy = Some(json!({"boundary": boundary}));
            p.data_policy_revision += 1;
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(project)
    }

    /// `{action:"settings"}`: the Studio's four fields, plus the v2 limits
    /// (parallel agents and the watchdog timings, all settings).
    pub fn set_settings(&self, workspace_id: &str, expected: u64, patch: &Value) -> MissionsResult<Project> {
        let patch = patch.as_object().filter(|p| !p.is_empty()).ok_or_else(invalid)?;
        if patch.keys().any(|k| !PATCH_FIELDS.contains(&k.as_str())) {
            return Err(invalid());
        }
        if patch.get("resetUnreadableSettings").is_some_and(|v| !v.is_boolean()) {
            return Err(invalid());
        }
        let goal = match patch.get("goal") {
            None => None,
            Some(Value::String(g)) if g.chars().count() <= GOAL_SCALARS && !g.contains('\0') => Some(g.clone()),
            _ => return Err(invalid()),
        };
        let flag = |key: &str| -> MissionsResult<Option<bool>> {
            match patch.get(key) {
                None => Ok(None),
                Some(Value::Bool(b)) => Ok(Some(*b)),
                _ => Err(invalid()),
            }
        };
        let (local, worktrees, resume) = (flag("localAccess")?, flag("useWorktrees")?, flag("resumeAfterLimit")?);
        let (fetch_before_start, ask_before_merge) = (flag("fetchBeforeStart")?, flag("askBeforeMerge")?);
        let project_messages = flag("projectMessages")?;
        let folders = match patch.get("preapprovedFolderPaths") {
            None => None,
            Some(Value::Array(list)) if list.len() <= FOLDER_COUNT => {
                let mut out: Vec<String> = vec![];
                for item in list {
                    let folder = item.as_str().map(str::trim).filter(|f| !f.is_empty() && f.len() <= 4096 && !f.contains('\0'));
                    let folder = folder.filter(|f| std::path::Path::new(f).is_absolute()).ok_or_else(invalid)?;
                    let key = if cfg!(windows) { folder.to_lowercase() } else { folder.to_owned() };
                    if !out.iter().any(|o| (if cfg!(windows) { o.to_lowercase() } else { o.clone() }) == key) {
                        out.push(folder.to_owned());
                    }
                }
                Some(out)
            }
            _ => return Err(invalid()),
        };
        let number = |key: &str, min: u64, max: u64| -> MissionsResult<Option<u64>> {
            match patch.get(key) {
                None => Ok(None),
                Some(v) => v.as_u64().filter(|n| (min..=max).contains(n)).map(Some).ok_or_else(invalid),
            }
        };
        let min_free = number("minFreeGb", 0, MAX_FREE_GB)?;
        let setup = match patch.get("setupCommand") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) if s.len() <= 32767 && !s.contains('\0') => Some(if s.trim().is_empty() { None } else { Some(s.clone()) }),
            _ => return Err(invalid()),
        };
        let heavy = match patch.get("heavyCommands") {
            None => None,
            Some(Value::Array(v)) if v.len() <= 64 => {
                let mut names = Vec::new();
                for value in v {
                    let name = value.as_str().filter(|s| !s.is_empty() && s.len() <= 128 && s.trim() == *s
                        && ![".", ".."].contains(s) && !s.ends_with('.')
                        && !s.chars().any(|c| c.is_control() || "/\\:<>|?*\"%&^!".contains(c))).ok_or_else(invalid)?;
                    if names.iter().any(|n: &String| if cfg!(windows) { n.eq_ignore_ascii_case(name) } else { n == name }) { return Err(invalid()); }
                    names.push(name.to_owned());
                }
                Some(names)
            }
            _ => return Err(invalid()),
        };
        let env_patch = match patch.get("agentEnv") {
            None => None,
            Some(Value::Object(map)) if map.len() <= 128 => {
                let mut values = Vec::new();
                for (key, value) in map {
                    if key.is_empty() || key.len() > 256 || key.contains(['=', '\0']) { return Err(invalid()); }
                    let value = match value {
                        Value::Null => None,
                        Value::String(s) if s.len() <= 32767 && !s.contains('\0') => Some(s.clone()),
                        _ => return Err(invalid()),
                    };
                    values.push((key.clone(), value));
                }
                Some(values)
            }
            _ => return Err(invalid()),
        };
        let nudge = number("nudgeAfterSeconds", MIN_SECONDS, MAX_SECONDS)?;
        let restart = number("restartAfterSeconds", MIN_SECONDS, MAX_SECONDS)?;
        let give_up = number("giveUpAfterSeconds", MIN_SECONDS, MAX_SECONDS)?;
        // `agentModel`: {model, effort?} for the coordinator's agents, or null for the coordinator's own.
        // Resolved now against the app's models, so an unknown model is refused before anything changes.
        let agent_model: Option<Option<Value>> = match patch.get("agentModel") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::Object(choice)) => {
                let model = choice.get("model").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty() && m.len() <= 512).ok_or_else(invalid)?;
                let effort = match choice.get("effort") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(e)) if !e.trim().is_empty() && e.len() <= 64 => Some(e.trim()),
                    _ => return Err(invalid()),
                };
                if choice.keys().any(|k| k != "model" && k != "effort") {
                    return Err(invalid());
                }
                let project = self.project_of(workspace_id)?;
                Some(Some(self.ports.resolve_model(&project, model, effort)?))
            }
            _ => return Err(invalid()),
        };
        // Serialize the limit update with admission. Existing runs keep their
        // reservations and the scheduler drains them against the new limit.
        let guard = self.serial(workspace_id);
        // F3-V3: settings that cannot be read are replaced only on the
        // owner's confirmed reset; the old text is kept beside them.
        let reset = self.project_of(workspace_id)?.settings.unreadable;
        if reset && patch.get("resetUnreadableSettings") != Some(&Value::Bool(true)) {
            return Err(crate::store::settings_unreadable());
        }
        let save = move |p: &mut Project| {
            open(p)?;
            if p.settings_revision != expected {
                return Err(stale("projects_settings_revision_stale"));
            }
            let s = &mut p.settings;
            if let Some(v) = fetch_before_start { s.fetch_before_start = v; }
            if let Some(v) = project_messages { s.project_messages = v; }
            if let Some(v) = min_free { s.min_free_gb = v; }
            if let Some(v) = setup { s.setup_command = v; }
            if let Some(v) = heavy { s.heavy_commands = v; }
            if let Some(values) = env_patch {
                for (key, value) in values {
                    s.agent_env.retain(|k, _| if cfg!(windows) { !k.eq_ignore_ascii_case(&key) } else { k != &key });
                    if let Some(value) = value { s.agent_env.insert(key, value); }
                }
                if s.agent_env.len() > 128 { return Err(invalid()); }
            }
            if let Some(g) = goal {
                s.goal = g;
            }
            if let Some(v) = local {
                s.local_access = v;
            }
            if let Some(v) = worktrees {
                s.use_worktrees = v;
            }
            if let Some(v) = folders {
                let before = std::mem::replace(&mut s.preapproved_folder_paths, v);
                s.removed_folder_paths.extend(before);
                let kept = &s.preapproved_folder_paths;
                s.removed_folder_paths.retain(|gone| !kept.iter().any(|folder| crate::model::same_folder(folder, gone)));
                s.removed_folder_paths.sort();
                s.removed_folder_paths.dedup();
            }
            if let Some(v) = nudge {
                s.nudge_after_seconds = v;
            }
            if let Some(v) = restart {
                s.restart_after_seconds = v;
            }
            if let Some(v) = give_up {
                s.give_up_after_seconds = v;
            }
            if let Some(v) = resume {
                s.resume_after_limit = v;
            }
            if let Some(v) = ask_before_merge {
                s.ask_before_merge = v;
            }
            if let Some(v) = agent_model {
                s.agent_default_target = v;
            }
            p.settings_revision += 1;
            Ok(())
        };
        // RV1 R1: the reset and the save are one write; a refused save leaves both undone.
        let project = if reset { self.store.reset_unreadable_then_update(workspace_id, save)? } else { self.store.update_project(workspace_id, save)? };
        drop(guard);
        self.ports.changed(&project);
        // A higher limit may start waiting agents now.
        let _ = self.tick(workspace_id);
        Ok(project)
    }
}

#[cfg(test)]
mod tests {
    use crate::engine_tests::{setup, WS};
    use serde_json::json;

    #[test]
    fn settings_autonomy_and_data_policy_check_their_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = setup(&dir);
        let all = ["controlled", "automatic", "autonomous"];
        let p = missions.set_autonomy(WS, 0, "automatic", &all).unwrap();
        assert_eq!((p.autonomy_mode(), p.autonomy_revision), (Some("automatic"), 1));
        assert_eq!(missions.set_autonomy(WS, 0, "autonomous", &all).unwrap_err().code, "projects_autonomy_revision_stale");
        assert_eq!(
            missions.set_autonomy(WS, 1, "controlled", &["autonomous"]).unwrap_err().code,
            "projects_autonomy_mode_unsupported"
        );
        let p = missions.set_data_policy(WS, 0, "device_only").unwrap();
        assert!(p.device_only());
        assert_eq!(missions.set_data_policy(WS, 0, "inherit").unwrap_err().code, "projects_data_policy_revision_stale");
        let folder_a = dir.path().join("approved-a").to_string_lossy().into_owned();
        let folder_b = dir.path().join("approved-b").to_string_lossy().into_owned();
        let p = missions
            .set_settings(WS, 0, &json!({"goal": "New goal", "useWorktrees": true, "nudgeAfterSeconds": 120,
                "preapprovedFolderPaths": [folder_a, folder_a, format!(" {folder_b} ")]}))
            .unwrap();
        assert_eq!(p.settings.goal, "New goal");
        assert_eq!(p.settings.nudge_after_seconds, 120);
        assert_eq!(p.settings.preapproved_folder_paths, [folder_a.clone(), folder_b.clone()]);
        assert_eq!(p.settings_revision, 1);
        assert_eq!(missions.set_settings(WS, 0, &json!({"goal": "x"})).unwrap_err().code, "projects_settings_revision_stale");
        // A folder taken out is known as taken out, until the owner gives it again in the settings or in a message.
        let p = missions.set_settings(WS, 1, &json!({"preapprovedFolderPaths": [folder_a]})).unwrap();
        assert!(p.settings.folder_removed(&format!("{folder_b}/")) && !p.settings.folder_removed(&folder_a));
        assert!(!missions.folders_given_again(&p, std::slice::from_ref(&folder_a)).unwrap().settings.removed_folder_paths.is_empty());
        let given = missions.folders_given_again(&p, std::slice::from_ref(&folder_b)).unwrap();
        assert!(!given.settings.folder_removed(&folder_b) && given.settings.preapproved_folder_paths == [folder_a.clone()]);
        let p = missions.set_settings(WS, 2, &json!({"preapprovedFolderPaths": []})).unwrap();
        assert!(p.settings.folder_removed(&folder_a));
        assert!(!crate::views::settings_json(&p).to_string().contains("removed"));
        let p = missions.set_settings(WS, 3, &json!({"preapprovedFolderPaths": [folder_a]})).unwrap();
        assert!(p.settings.removed_folder_paths.is_empty());
        for bad in [json!({}), json!({"color": "red"}), json!({"maxParallel": 2}), json!({"preapprovedFolderPaths": ["relative"]})] {
            assert_eq!(missions.set_settings(WS, 4, &bad).unwrap_err().code, "projects_settings_invalid", "{bad}");
        }
    }
}
