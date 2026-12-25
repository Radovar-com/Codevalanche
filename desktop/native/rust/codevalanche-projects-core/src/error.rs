/// Optional project diagnostics. HTTP publishes object members as additional
/// fields, while the in-process API also accepts other JSON values.
pub use serde_json::Value as ProjectsErrorDetails;

#[derive(Debug, Clone)]
pub struct ProjectsError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Option<ProjectsErrorDetails>,
}

pub type ProjectsResult<T> = Result<T, ProjectsError>;

impl ProjectsError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: ProjectsErrorDetails) -> Self {
        self.details = Some(details);
        self
    }
}

impl std::fmt::Display for ProjectsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ProjectsError {}

impl From<std::io::Error> for ProjectsError {
    fn from(error: std::io::Error) -> Self {
        let status = match error.kind() {
            std::io::ErrorKind::NotFound => 404,
            std::io::ErrorKind::PermissionDenied => 403,
            std::io::ErrorKind::AlreadyExists => 409,
            _ => 500,
        };
        Self::new(status, "io_error", error.to_string())
    }
}
impl From<serde_json::Error> for ProjectsError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(500, "invalid_json", error.to_string())
    }
}
