//! The synthetic test profile (P08/P12, execution 36, worker C): one project, one task
//! (conversation) with its chosen model, the project's chosen model and an unsent draft, written
//! through the product's own routes into the on-disk layout of `%APPDATA%\creator-desktop`.
//! Shared by the interrupted-write test, the N -> N+1 -> N rollback test and the
//! `profil_sintetic` example that writes a durable copy for the real-app probes.
#![allow(dead_code)]

use codevalanche_conversations::{conversations, Context, ProjectsContext};
use codevalanche_projects::{registry, studio};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

pub const TENANT: &str = "local-dev";
pub const OWNER: &str = "local-user";
pub const NOW: &str = "2026-12-05T10:00:00.000Z";

/// A context whose profile folder is `profile` (the `creator-desktop` folder of a real install):
/// settings beside it, projects under `.creator-workspaces`, as `bootstrap.rs` lays them out.
pub fn context(profile: &Path, tenant: &str, owner: &str) -> Context {
    Context::new(ProjectsContext {
        storage_root: profile.join(".creator-workspaces"),
        profile_dir: profile.to_path_buf(),
        home_dir: profile.join("home"),
        tenant_id: tenant.into(),
        owner_id: owner.into(),
        now: NOW.into(),
        authorization: None,
    })
}

/// What the profile holds, by id.
#[derive(Clone, Debug)]
pub struct Ids {
    pub workspace: String,
    pub conversation: String,
}

pub fn manifest(c: &Context, ids: &Ids) -> Value {
    c.projects.manifest(&ids.workspace).expect("the project manifest reads")
}

/// Creates the profile: the project, its chosen model, a task with its model and a draft.
pub fn generate(c: &Context) -> Ids {
    let created = registry::handle(&c.projects, "POST", None, &BTreeMap::new(), &json!({"name":"Proiect sintetic"}))
        .expect("the project is created");
    let workspace = created["workspace"]["id"].as_str().unwrap().to_string();
    let ids = Ids { workspace: workspace.clone(), conversation: String::new() };
    set_project(c, &ids, "Proiect sintetic", "claude-opus-5-5", "high");
    let row = conversations::create(
        c,
        &workspace,
        &json!({"title":"Task sintetic","modelId":"claude-haiku-4-5","reasoningEffort":"medium","permissionMode":"default"}),
    )
    .expect("the task is created");
    let ids = Ids { workspace, conversation: row["id"].as_str().unwrap().to_string() };
    set_draft(c, &ids, "cuvinte nescrise încă: ă î ș ț 🚀", "claude-haiku-4-5", NOW);
    ids
}

pub fn set_project(c: &Context, ids: &Ids, name: &str, model: &str, effort: &str) {
    registry::handle(
        &c.projects,
        "PATCH",
        Some(&ids.workspace),
        &BTreeMap::new(),
        &json!({"name":name,"studioModelPreference":{"modelId":model,"reasoningEffort":effort}}),
    )
    .expect("the project and its model are saved");
}

pub fn set_conversation(c: &Context, ids: &Ids, title: &str, model: &str) {
    conversations::update(c, &ids.workspace, &ids.conversation, &json!({"title":title,"modelId":model}))
        .expect("the task is saved");
}

pub fn set_draft(c: &Context, ids: &Ids, body: &str, model: &str, at: &str) {
    let m = manifest(c, ids);
    studio::handle(
        &c.projects,
        &m,
        "PATCH",
        "studio-ui-state",
        &BTreeMap::new(),
        &json!({"conversationId":ids.conversation,"composerDraft":{"body":body,"modelId":model,"updatedAt":at}}),
    )
    .expect("the draft is saved");
}

/// What a person sees: project name, project model, task title and model, draft words and model.
/// Every value is read through the product's own readers.
pub fn snapshot(c: &Context, ids: &Ids) -> Value {
    let project = registry::handle(&c.projects, "GET", Some(&ids.workspace), &BTreeMap::new(), &Value::Null)
        .expect("the project reads");
    let listed = registry::handle(&c.projects, "GET", None, &BTreeMap::new(), &Value::Null).expect("the project list reads");
    let in_list = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["id"] == ids.workspace.as_str());
    let task = conversations::get(c, &ids.workspace, &ids.conversation)
        .expect("the task reads")
        .unwrap_or(Value::Null);
    let tasks = conversations::list(c, &ids.workspace, "include").expect("the task list reads");
    let m = manifest(c, ids);
    let ui = studio::handle(&c.projects, &m, "GET", "studio-ui-state", &BTreeMap::new(), &Value::Null)
        .expect("the drafts read");
    let draft = &ui["composerDrafts"][&ids.conversation];
    json!({
        "projectListed": in_list,
        "projectName": project["workspace"]["name"],
        "projectModel": project["studioModelPreference"]["modelId"],
        "projectEffort": project["studioModelPreference"]["reasoningEffort"],
        "taskListed": tasks.iter().any(|t| t["id"] == ids.conversation.as_str()),
        "taskTitle": task["title"],
        "taskModel": task["modelId"],
        "draftBody": draft["body"],
        "draftModel": draft["modelId"],
    })
}
