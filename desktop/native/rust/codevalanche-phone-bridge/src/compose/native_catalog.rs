//! Projection for an owner-approved browser. Only registered local folders
//! outside the application profile can be viewed through this transport.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

fn physical(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() { return None; }
    #[cfg(windows)]
    if !matches!(path.components().next()?, std::path::Component::Prefix(p) if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))) {
        return None;
    }
    let path = path.canonicalize().ok()?;
    if !path.is_dir() { return None; }
    #[cfg(windows)]
    let path = {
        use std::path::{Component, Prefix};
        if !matches!(path.components().next()?, Component::Prefix(p) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))) {
            return None;
        }
        PathBuf::from(path.to_str()?.to_lowercase())
    };
    Some(path)
}

fn external(private: &Path, root: &Path) -> bool {
    !private.starts_with(root) && !root.starts_with(private)
}

/// Called by the desktop before reading a project's message store.
pub fn browser_project_root(profile: &Path, project: &Path) -> bool {
    let (Some(private), Some(root)) = (physical(profile), physical(project)) else { return false; };
    external(&private, &root)
}

pub(super) fn eligible_catalog(mut data: Value, profile: &Path) -> Option<Value> {
    let private = physical(profile)?;
    if data["ok"] != true { return None; }
    let mut ids = BTreeSet::new();
    let mut roots = BTreeSet::new();
    let mut allowed = BTreeSet::new();
    for row in data["workspaces"].as_array()? {
        let id = row["id"].as_str()?;
        if id.is_empty() || !ids.insert(id) { return None; }
        let Some(root) = physical(Path::new(row["rootDir"].as_str()?)) else { continue };
        if !external(&private, &root) { continue; }
        if !roots.insert(root) { return None; }
        allowed.insert(id.to_owned());
    }
    data["workspaces"].as_array_mut()?.retain(|w| w["id"].as_str().is_some_and(|id| allowed.contains(id)));
    let conversations = data["conversations"].as_array_mut()?;
    let mut seen = BTreeSet::new();
    for row in conversations.iter() {
        let id = row["id"].as_str()?;
        if id.is_empty() || !seen.insert(id) { return None; }
    }
    conversations.retain(|c| c["workspaceId"].as_str().is_some_and(|id| allowed.contains(id)));
    data["defaults"] = json!({"workspaceRoot":null,"modelId":null});
    Some(data)
}

// A browser can stop precisely the current run of an eligible conversation.
// Do not forward the private history rows, even for an eligible project.
pub(super) fn current_runs(catalog: &Value, response: &Value) -> Option<Value> {
    if response["ok"] != true { return None; }
    let mut projects = BTreeMap::new();
    for project in catalog["workspaces"].as_array()? {
        projects.insert(project["id"].as_str()?,project["rootDir"].as_str()?);
    }
    let mut conversations = BTreeMap::new();
    for row in catalog["conversations"].as_array()? {
        conversations.insert(row["id"].as_str()?, row);
    }
    let mut seen = BTreeSet::new();
    let mut runs = Vec::new();
    for row in response["runs"].as_array()? {
        let run_id = row["runId"].as_str()?;
        if !seen.insert(run_id) { return None; }
        if !matches!(row["status"].as_str(), Some("running"|"running_external_agent"|"waiting_user_input"|"waiting_remote_approval")) { continue; }
        let Some(id) = row["conversationId"].as_str() else {continue};
        let Some(conversation) = conversations.get(id) else { continue };
        let workspace_id = conversation["workspaceId"].as_str()?;
        if row["workspaceId"] != workspace_id || conversation["lastRunId"] != run_id
            || row["workspaceRoot"].as_str() != projects.get(workspace_id).copied()
            || !crate::policy::contracts::run_id(run_id) {continue;}
        runs.push(json!({"runId":run_id,"conversationId":id,"workspaceId":workspace_id,"status":row["status"]}));
    }
    Some(json!({"ok":true,"runs":runs}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_registered_folder_outside_the_profile_and_its_active_run_are_visible() -> Result<(),Box<dyn std::error::Error>> {
        let tmp = tempfile::tempdir()?;
        let project = tmp.path().join("project");
        let profile = tmp.path().join("private");
        let inside = profile.join("nested");
        std::fs::create_dir_all(&inside)?;
        std::fs::create_dir_all(&project)?;
        let original = json!({
            "ok":true,"workspaces":[
                {"id":"w","rootDir":project}, {"id":"parent","rootDir":tmp.path()},
                {"id":"private","rootDir":profile},{"id":"inside","rootDir":inside},{"id":"gone","rootDir":tmp.path().join("gone")}
            ],"conversations":[
                {"id":"c","workspaceId":"w","lastRunId":"run_1"},
                {"id":"hidden","workspaceId":"inside","messages":["secret"]}],
            "defaults":{"workspaceRoot":profile}
        });
        let result=eligible_catalog(original.clone(),&profile).ok_or("catalog")?;
        assert_eq!(result["workspaces"],json!([{"id":"w","rootDir":project}]));
        assert_eq!(result["conversations"],json!([{"id":"c","workspaceId":"w","lastRunId":"run_1"}]));
        assert!(result["defaults"]["workspaceRoot"].is_null());
        assert!(browser_project_root(&profile, &project));
        assert!(!browser_project_root(&profile, &inside));
        assert!(!browser_project_root(&profile, tmp.path()));
        let mut dup=original.clone();
        dup["workspaces"][1]["rootDir"]=json!(project);
        assert!(eligible_catalog(dup,&profile).is_none());
        assert!(eligible_catalog(original.clone(),&tmp.path().join("gone")).is_none());
        #[cfg(unix)] {
            let alias=tmp.path().join("alias");
            std::os::unix::fs::symlink(&inside,&alias)?;
            let mut linked=original;
            linked["workspaces"][0]["rootDir"]=json!(alias);
            assert_eq!(eligible_catalog(linked,&profile).ok_or("linked")?["conversations"],json!([]));
        }
        let data=json!({"ok":true,"runs":[{"runId":"run_1","status":"running","conversationId":"c","workspaceId":"w","workspaceRoot":project,"title":"secret"}]});
        assert_eq!(current_runs(&result,&data).ok_or("bad run")?["runs"],json!([{"runId":"run_1","status":"running","conversationId":"c","workspaceId":"w"}]));
        for (field,other) in [("runId","run_old"),("workspaceId","other"),("workspaceRoot","elsewhere"),("conversationId","hidden"),("status","finished")] {
            let mut bad=data.clone();
            bad["runs"][0][field]=json!(other);
            assert_eq!(current_runs(&result,&bad).ok_or("bad response")?["runs"],json!([]));
        }
        Ok(())
    }
}
