//! Restore only after verification, before migration or polling. Neither the
//! summary in the registry nor a prompt is proof of agent ownership.
use super::{coordinator_conversation, MISSIONS_RUN};
use codevalanche_agent_runtime::RuntimeStore;
use codevalanche_conversations::{conversations, Context};
use codevalanche_missions::restore::{VisibleAgent, VisibleMission};
use codevalanche_missions::{MissionsError, MissionsResult};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) fn store_seen(path: &std::path::Path) -> bool {
    // A missing primary can be an interrupted restore. If composition fails
    // or is disabled the runtime cannot safely infer a brand new profile.
    if path.try_exists().unwrap_or(true) {
        return true;
    }
    let sibling = |suffix: &str| {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        std::path::Path::new(&name).try_exists().unwrap_or(true)
    };
    codevalanche_store::backup_dir_for(path)
        .try_exists()
        .unwrap_or(true)
        || [
            ".restore-tmp",
            ".restore-generation-pending",
            "-wal",
            "-shm",
        ]
        .into_iter()
        .any(sibling)
}

struct Runs {
    coordinator: Option<String>,
    agents: BTreeMap<String, String>,
    earlier: BTreeMap<String, Vec<String>>,
}

#[derive(Eq, PartialEq, Ord, PartialOrd)]
struct Scope {
    tenant: String,
    owner: String,
    workspace: String,
}

fn pending<E>(_: E) -> MissionsError {
    MissionsError::conflict(
        "missions_restore_pending",
        "Recovery evidence is unavailable.",
    )
}

// Only server-issued run bindings, with matching run and conversation ids.
// First-seen journal order survives clock rollback. Ignore ordinary owner
// chats, even when their titles or content look like an agent's.
fn record(groups: &mut BTreeMap<Scope, Runs>, id: &str, first: &Value) {
    let payload = &first["payload"];
    let binding = &payload["nativeRunBinding"];
    let workspace = &payload["workspace"];
    let (Some(tenant), Some(owner), Some(ws), Some(chat)) = (
        binding["tenantId"].as_str(),
        binding["userId"].as_str(),
        workspace["id"].as_str(),
        workspace["conversationId"].as_str(),
    ) else {
        return;
    };
    if first["kind"] != "run.started"
        || first["runId"] != id
        || binding["runId"] != id
        || binding["workspaceId"] != ws
        || binding["conversationId"] != chat
        || [tenant, owner, ws, chat, id].iter().any(|v| v.is_empty())
    {
        return;
    }
    let coordinator = chat == coordinator_conversation(ws);
    let agent = id.strip_prefix(MISSIONS_RUN).is_some_and(|s| is_hex(s, 32))
        && chat
            .strip_prefix("cwc_idem_")
            .is_some_and(|s| is_hex(s, 48));
    let scope = Scope {
        tenant: tenant.to_owned(),
        owner: owner.to_owned(),
        workspace: ws.to_owned(),
    };
    if !coordinator
        && !agent
        && !groups
            .get(&scope)
            .is_some_and(|g| g.agents.contains_key(chat))
    {
        return;
    }
    let group = groups.entry(scope).or_insert_with(|| Runs {
        coordinator: None,
        agents: BTreeMap::new(),
        earlier: BTreeMap::new(),
    });
    if coordinator {
        group.coordinator = Some(id.to_owned());
    } else {
        if let Some(previous) = group.agents.insert(chat.to_owned(), id.to_owned()) {
            group
                .earlier
                .entry(chat.to_owned())
                .or_default()
                .push(previous);
        }
    }
}

fn is_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn collect(
    base: &ProjectsContext,
    journal: &RuntimeStore,
    answer: impl Fn(&str) -> MissionsResult<Option<String>>,
) -> MissionsResult<Vec<VisibleMission>> {
    journal.last_committed_head().map_err(pending)?;
    let mut groups = BTreeMap::new();
    for (id, event) in journal.first_events_for_wire().map_err(pending)? {
        record(&mut groups, &id, &event.try_value().map_err(pending)?);
    }
    let mut out = vec![];
    for (scope, mut runs) in groups {
        let Some(coordinator_run) = runs.coordinator else {
            continue;
        };
        let mut projects = base.clone();
        projects.tenant_id = scope.tenant;
        projects.owner_id = scope.owner;
        let ws = scope.workspace;
        let Ok(folder) = projects.workspace_dir(&ws) else {
            continue;
        };
        if !folder.try_exists().map_err(pending)?
            || folder
                .join("registry-removed.json")
                .try_exists()
                .map_err(pending)?
            || registry::is_being_deleted(&projects, &ws)
        {
            continue;
        }
        let manifest = match registry::read_manifest_raw(&projects, &ws) {
            Ok(m) => m,
            Err(e) if matches!(e.status, 403 | 404 | 410) => continue,
            Err(e) => return Err(pending(e)),
        };
        let coordinator = coordinator_conversation(&ws);
        let card = &manifest["coordinatorSummary"];
        if manifest["id"] != ws
            || manifest["tenantId"] != projects.tenant_id
            || manifest["ownerId"] != projects.owner_id
            || projects
                .authorize_workspace(&manifest, "workspace.read")
                .is_err()
            || matches!(card["lifecycle"].as_str(), Some("deleted" | "archived"))
            || card["coordinatorConversationId"]
                .as_str()
                .is_some_and(|c| c != coordinator)
        {
            continue;
        }
        let ctx = Context::new(projects.clone());
        // One authoritative, deletion-aware snapshot of the workspace. Do not
        // read and parse the whole index once per agent. A profile restored
        // from before an archive must not reopen an archived conversation.
        let visible: BTreeMap<String, String> = conversations::list(&ctx, &ws, "exclude")
            .map_err(pending)?
            .into_iter()
            .filter_map(|row| {
                Some((
                    row["id"].as_str()?.to_owned(),
                    row["title"].as_str().unwrap_or_default().to_owned(),
                ))
            })
            .collect();
        if !visible.contains_key(&coordinator) {
            continue;
        }
        let mut agents = Vec::new();
        for (conversation, run) in runs.agents {
            let Some(title) = visible.get(&conversation) else {
                continue;
            };
            agents.push(VisibleAgent {
                earlier_runs: runs.earlier.remove(&conversation).unwrap_or_default(),
                conversation,
                title: title.clone(),
                answer: answer(&run)?,
                run,
            });
        }
        out.push(VisibleMission {
            workspace: ws,
            tenant: projects.tenant_id,
            owner: projects.owner_id,
            coordinator,
            coordinator_run,
            goal: card["goal"].as_str().unwrap_or_default().to_owned(),
            agents,
        });
    }
    Ok(out)
}
#[cfg(test)]
#[path = "missions_restore_tests.rs"]
mod tests;
