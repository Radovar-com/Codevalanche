//! Where the work of each repository stands.
use super::*;

/// n10-G1b.4: where each repository's delivery stands, when the agents
/// deliver into more than one ("delivered in A; waiting in B"). Each
/// repository goes on its own: one that waits or failed takes nothing back
/// from another.
pub(super) fn delivery_by_repo(project: &crate::model::Project, agents: &[Agent]) -> Option<String> {
    let mut entries: Vec<(String, String)> = vec![];
    for agent in agents {
        let (Some(repo), Some(state)) = (
            project.settings.agent_repos.get(&agent.agent_id),
            project.settings.agent_merges.get(&agent.agent_id).and_then(|merge| merge["state"].as_str()),
        ) else {
            continue;
        };
        let entry = (state.to_owned(), repo.clone());
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    let repos: std::collections::BTreeSet<&String> = entries.iter().map(|(_, repo)| repo).collect();
    (repos.len() > 1).then(|| {
        let said: Vec<String> = entries.iter().map(|(state, repo)| format!("{state} in {repo}")).collect();
        format!("Delivery per repository: {}. Each repository goes on its own; one that waits or failed takes nothing back from another.", said.join("; "))
    })
}
