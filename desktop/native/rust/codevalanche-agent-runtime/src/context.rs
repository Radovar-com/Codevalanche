/// Trusted native ingress context. The Projects owner ID identifies the actor,
/// independently of the run journal's append lease owner.
#[derive(Clone)]
pub struct AgentContext {
    pub projects: codevalanche_projects::ProjectsContext,
    pub request_id: String,
    pub now: String,
}
