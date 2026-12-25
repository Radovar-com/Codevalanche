use serde_json::Value;
pub type AgentResult<T> = Result<T, AgentError>;
#[derive(Debug, Clone)]
pub struct AgentError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Option<Value>,
}
impl AgentError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }
}
impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for AgentError {}
impl From<std::io::Error> for AgentError {
    fn from(error: std::io::Error) -> Self {
        let status = match error.kind() {
            std::io::ErrorKind::NotFound => 404,
            std::io::ErrorKind::PermissionDenied => 403,
            std::io::ErrorKind::AlreadyExists => 409,
            _ => 500,
        };
        Self::new(status, "agent_io_error", error.to_string())
    }
}
impl From<String> for AgentError {
    fn from(error: String) -> Self {
        Self::new(
            if error.contains("lock_held") {
                409
            } else {
                500
            },
            error.clone(),
            error,
        )
    }
}
impl From<codevalanche_projects::ProjectsError> for AgentError {
    fn from(error: codevalanche_projects::ProjectsError) -> Self {
        Self {
            status: error.status,
            code: error.code,
            message: error.message,
            details: error.details,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::AgentError;
    use codevalanche_projects::{http::error_response, ProjectsError};
    use serde_json::json;

    #[test]
    fn project_fields_and_agent_delivery_receipts_keep_their_own_envelopes() {
        let details = json!({"ok":true,"error":"inner","code":"extra","receipt":{"received":true}});
        let project = ProjectsError::new(409, "conflict", "outer").with_details(details.clone());
        let reply = error_response(project.clone());
        assert_eq!(reply.status, 409);
        assert_eq!(reply.body, json!({"ok":false,"error":"outer","code":"conflict","receipt":{"received":true}}));
        let agent: AgentError = project.into();
        assert_eq!(agent.details.as_ref(), Some(&details));
        let reply = crate::http::runs::start::start_failure(agent);
        assert_eq!(reply.status, 409);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&reply.body).ok(), Some(details));
        let other = error_response(ProjectsError::new(400, "", "bad").with_details(json!(["ignored"])));
        assert_eq!(other.body, json!({"ok":false,"error":"bad"}));
    }

    #[test]
    fn io_conversion_preserves_each_domain_code() {
        let missing = std::io::ErrorKind::NotFound;
        let agent = AgentError::from(std::io::Error::from(missing));
        let project = ProjectsError::from(std::io::Error::from(missing));
        assert_eq!((agent.status, agent.code.as_str()), (404, "agent_io_error"));
        assert_eq!((project.status, project.code.as_str()), (404, "io_error"));
    }
}
