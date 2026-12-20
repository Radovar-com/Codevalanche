//! Prepare a whole coordinator request before starting any member.
//! Keep each agent's original position through model and dependency refusals.
use super::{agent_brief, agent_json, attached_owner_words, coded, failure, made_by, start_outcome, with_owner_words, worktree_source};
use crate::dependencies::AfterRef;
use crate::engine::Missions;
use crate::models::AgentSpec;
use crate::text;
use serde_json::{json, Map, Value};

struct Prepared {
    spec: AgentSpec,
    steps: Vec<String>,
    files: Vec<String>,
}

type Refusal = (usize, String, String);

fn after_names(item: &Value) -> Option<Vec<String>> {
    match item.get("after") {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Array(names)) => names.iter().map(|n| n.as_str().map(str::to_owned)).collect(),
        _ => None,
    }
}

fn prepare(
    missions: &Missions, workspace_id: &str, item: &Value, index: usize,
    brief: (&str, &str), target: Option<Value>, owner: Option<&str>,
) -> Result<Prepared, Value> {
    let (title, instructions) = brief;
    let steps = crate::steps::parse_steps(item.get("steps")).map_err(failure)?;
    // Where it works (Maintainer, 16 Nov 2026, card option A: the
    // Coordinator's agents work like project threads): its own Git
    // copy by default (`default_copy`), the project folder with
    // "folder", its own copy always with "worktree".
    let source = match item.get("worktreeSource") {
        None | Some(Value::Null) => None,
        Some(Value::String(mode)) if mode == "commit" || mode == "local" => Some(mode.as_str()),
        Some(_) => return Err(failure("worktreeSource is \"commit\" or \"local\".")),
    };
    let isolation = match item.get("isolation") {
        None | Some(Value::Null) => source.map(|_| true),
        Some(Value::String(kind)) if kind == "worktree" => Some(true),
        Some(Value::String(kind)) if kind == "folder" => Some(false),
        Some(_) => return Err(failure("isolation is \"worktree\", \"folder\" or left out (its own copy when the app can make one).")),
    };
    if source.is_some() && isolation == Some(false) {
        return Err(failure("worktreeSource applies to an isolated copy."));
    }
    // n10-G2b: where in the project folder it works; left out is all of it.
    let zone = crate::zones::parse_zone(item.get("zone")).map_err(failure)?;
    // n10-G1b: the repository its own copy comes from, when the project has several.
    let given = match item.get("repo") {
        None | Some(Value::Null) => None,
        Some(Value::String(repo)) => Some(repo.as_str()),
        Some(_) => return Err(failure("repo must be text: a repository's path or its folder's name.")),
    };
    // Left out: its own copy when the app can tell where its work is.
    let (isolated, defaulted) = match (isolation, given) {
        (Some(isolated), _) => (isolated, None),
        // A repo named without isolation: refused as before (`repo_without_isolation`).
        (None, Some(_)) => (false, None),
        (None, None) => match missions.default_copy(workspace_id, &zone, instructions) {
            Some(repo) => (true, Some(repo)),
            None => {
                // Sol 24 Nov 2026, item 4: several repositories and no
                // choice: the Coordinator names one, so the agent gets
                // its own copy instead of sharing the folder.
                let listed = missions.repos_to_name(workspace_id, &zone);
                if !listed.is_empty() {
                    return Err(json!({"ok": false, "code": "repo_required", "repos": listed, "error": format!(
                        "This project holds several repositories: {}. Start each agent that changes files with repo set to the one its work is in, so it gets its own copy. Only for an agent that just reads, or works outside them, say isolation \"folder\".",
                        listed.join(", "))}));
                }
                (false, None)
            }
        },
    };
    let repo = match defaulted {
        Some(repo) => repo,
        None => match missions.resolve_agent_repo(workspace_id, given, isolated) {
            Ok(repo) => repo,
            Err(refusal) => return Err(json!({"ok": false, "code": refusal.code, "error": refusal.message, "repos": refusal.repos})),
        },
    };
    // n10 F4 (F4.2): files attached to the task, named in it and scanned at the end of its turns.
    let files: Vec<String> = match item.get("files") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(files)) if files.len() <= crate::injection::ATTACHED_MAX => {
            match files.iter().map(|f| f.as_str().map(str::trim).filter(|f| !f.is_empty() && f.len() <= 1024).map(str::to_owned)).collect::<Option<Vec<_>>>() {
                Some(files) => files,
                None => return Err(failure("files must be a list of file paths (text).")),
            }
        }
        Some(_) => return Err(failure("files must be a list of at most 20 file paths.")),
    };
    let mut instructions = instructions.to_owned();
    if !steps.is_empty() {
        instructions.push_str("\n\n");
        instructions.push_str(&crate::steps::steps_for_task(&steps));
    }
    if !files.is_empty() {
        instructions.push_str("\n\nFiles attached to the task: ");
        instructions.push_str(&files.join(", "));
    }
    let spec = AgentSpec {
        index,
        title: title.to_owned(),
        instructions: with_owner_words(instructions, owner),
        target,
        isolated,
        local_worktree_source: source == Some("local"),
        zone,
        repo,
    };
    Ok(Prepared { spec, steps, files })
}

/// Reject the first blocked member each time, as the order determines both
/// the error's list of failed prerequisites and the coordinator's note.
fn reject_blocked(group: &mut Vec<Prepared>, refused: &mut Vec<Refusal>, titles: &[String], after: &[Vec<AfterRef>]) {
    if refused.is_empty() { return; }
    let mut blocked = vec![false; titles.len()];
    for &(index, ..) in refused.iter() {
        blocked[index] = true;
    }
    loop {
        let missing = |r: &AfterRef| match r {
            AfterRef::InCall(i) if blocked[*i] => Some(titles[*i].as_str()),
            _ => None,
        };
        let Some(at) = group.iter().position(|p| after[p.spec.index].iter().find_map(missing).is_some()) else { break };
        let AgentSpec { index, title, .. } = group.remove(at).spec;
        let waits_for: Vec<_> = after[index].iter().filter_map(missing).collect();
        blocked[index] = true;
        refused.push((index, title, text::waits_for_unstarted(&waits_for)));
    }
}

fn results(places: &[usize], rows: &[Value], refused: &[Refusal]) -> (Vec<Value>, Option<String>) {
    let mut results: Vec<_> = places.iter().copied().zip(rows.iter().map(start_outcome::result)).collect();
    results.extend(refused.iter().map(|(index, title, error)| (*index, json!({"title": title, "status": "error", "error": error}))));
    results.sort_by_key(|(index, _)| *index);
    let note = (!refused.is_empty()).then(|| {
        let reasons: Vec<_> = refused.iter().map(|(_, t, e)| (t.as_str(), e.as_str())).collect();
        text::agents_not_started(rows.len(), &reasons)
    });
    (results.into_iter().map(|(_, row)| row).collect(), note)
}

pub(super) fn run(
    missions: &Missions, workspace_id: &str, run_id: Option<&str>, call_id: &str, arguments: &Map<String, Value>,
) -> Value {
    let Some(items) = arguments.get("agents").and_then(Value::as_array) else {
        return failure("Give agents: a list of {title, instructions}.");
    };
    let owner = match attached_owner_words(missions, workspace_id, arguments) {
        Ok(owner) => owner,
        Err(message) => return failure(message),
    };
    if items.len() > crate::engine::AGENTS_PER_CALL {
        return failure(format!("Give between 1 and {} agents.", crate::engine::AGENTS_PER_CALL));
    }
    // Validate all dependency shapes before resolving any model or repository.
    let Some(afters) = items.iter().map(after_names).collect::<Option<Vec<_>>>() else {
        return failure("after must be a list of agent ids or titles.");
    };
    let mut group = Vec::new();
    let mut titles = Vec::with_capacity(items.len());
    let mut refused = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let (title, instructions) = match agent_brief(item) {
            Ok(brief) => brief,
            Err(answer) => return answer,
        };
        titles.push(title.to_owned());
        // An agent's own model (`models.rs`); without one it runs on the coordinator's.
        let text_or_none = |key: &str| match item.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(value)) => Ok(Some(value.as_str())),
            Some(_) => Err(format!("{key} must be text.")),
        };
        let target = match (text_or_none("model"), text_or_none("effort")) {
            (Err(message), _) | (_, Err(message)) => return failure(message),
            (Ok(None), Ok(None)) => None,
            (Ok(None), Ok(Some(_))) => return failure("effort goes with model: name the model whose effort you mean (missions_list_models)."),
            (Ok(Some(model)), Ok(effort)) => match missions.resolve_model(workspace_id, model, effort) {
                Ok(target) => Some(target),
                Err(error) if error.code == "missions_model_unavailable" => {
                    refused.push((index, title.to_owned(), error.message));
                    continue;
                }
                Err(error) => return failure(error.message),
            },
        };
        match prepare(missions, workspace_id, item, index, (title, instructions), target, owner.as_deref()) {
            Ok(prepared) => group.push(prepared),
            Err(answer) => return answer,
        }
    }
    let mut after = match crate::dependencies::resolve_after(missions, workspace_id, &titles, &afters) {
        Ok(after) => after,
        Err(error) => return json!({"ok": false, "code": error.code, "error": error.message}),
    };
    reject_blocked(&mut group, &mut refused, &titles, &after);
    if group.is_empty() && !refused.is_empty() {
        let (results, note) = results(&[], &[], &refused);
        return json!({"ok": false, "error": note.unwrap_or_default(), "results": results, "agents": []});
    }
    let places: Vec<_> = group.iter().map(|p| p.spec.index).collect();
    let waits = places.iter().map(|&i| std::mem::take(&mut after[i])).collect();
    let (specs, details): (Vec<_>, Vec<_>) = group.into_iter().map(|p| (p.spec, (p.steps, p.files))).unzip();
    let agents = match missions.start_agents_after(workspace_id, &made_by(run_id, call_id), run_id, specs, waits) {
        Ok(agents) => agents,
        Err(error) => return coded(error),
    };
    for (agent, (steps, files)) in agents.iter().zip(details) {
        let _ = missions.set_agent_steps(workspace_id, &agent.agent_id, &steps);
        let _ = missions.attach_files(workspace_id, &agent.agent_id, &files);
    }
    let settings = missions.store.project(workspace_id).ok().flatten().map(|p| p.settings).unwrap_or_default();
    let rows: Vec<Value> = agents
        .iter()
        .map(|agent| {
            let mut row = agent_json(agent);
            if let Some(target) = settings.agent_targets.get(&agent.agent_id) {
                row["model"] = target["selectedModelId"].clone();
            }
            if let Some(zone) = settings.agent_zones.get(&agent.agent_id) {
                row["zone"] = json!(zone);
            }
            if let Some(repo) = settings.agent_repos.get(&agent.agent_id) {
                row["repo"] = json!(repo);
            }
            worktree_source(missions, agent, &mut row);
            row
        })
        .collect();
    let (results, note) = results(&places, &rows, &refused);
    let mut answer = json!({"ok": true, "agents": rows, "results": results});
    if let Some(note) = note {
        answer["note"] = json!(note);
    }
    answer
}
