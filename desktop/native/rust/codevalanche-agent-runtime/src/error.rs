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
