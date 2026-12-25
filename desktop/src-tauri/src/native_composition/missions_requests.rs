use super::{Project, ShellPorts};
use serde_json::Value;

impl ShellPorts {
    /// The pending native requests of a waiting agent's run, as the attention
    /// items' inline cards (`views::request_cards`). `None`: the run could not
    /// be read, so what it waits on is not known.
    pub fn request_cards(&self, project: &Project, agent: &codevalanche_missions::Agent) -> Option<Vec<(u64, Value)>> {
        self.project_requests(project, agent, codevalanche_missions::views::request_cards).flatten()
    }

    pub(super) fn project_requests<T>(
        &self,
        project: &Project,
        agent: &codevalanche_missions::Agent,
        project_view: impl FnOnce(&[Value], &Value, &str, &dyn Fn(&str) -> String) -> T,
    ) -> Option<T> {
        let run = agent.run_id.as_deref()?;
        let view = self.runtime.hosted_run_view(run).ok().flatten()?;
        let events = self.runtime.store.read_run(run).ok()?;
        let root = match &agent.worktree_path {
            Some(folder) => folder.clone(),
            None => self.root(project).ok()?.display().to_string(),
        };
        Some(project_view(&events, &view.state, &root, &|text| codevalanche_agent_process::redaction::provider(text)))
    }
}
