use std::fmt;

/// A failure with a stable code (for routes and logs) and a plain sentence
/// (for the model, which reads tool answers). `status` is the HTTP status a
/// route answers with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissionsError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    /// Why, as a stable word a screen can show (`already_pushed`), when the
    /// code alone does not say it.
    pub reason: Option<&'static str>,
    /// Plan fundație B1: what still runs, named as the owner named it (agent
    /// titles; `coordinator` for the mission's coordinator).
    pub running: Vec<String>,
    /// B3/B4 (5 Dec 2026): on a conflict, the thing as it is now, so a
    /// screen reloads it instead of guessing what changed.
    pub current: Option<serde_json::Value>,
}

impl MissionsError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        MissionsError {
            status,
            code,
            message: message.into(),
            reason: None,
            running: Vec::new(),
            current: None,
        }
    }
    /// A refusal only the owner's screens read: they say it in the app's
    /// language from its code, so it carries no sentence of its own.
    pub fn refused(status: u16, code: &'static str) -> Self {
        Self::new(status, code, code)
    }
    pub fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(400, code, message)
    }
    pub fn because(mut self, reason: &'static str) -> Self {
        self.reason = Some(reason);
        self
    }
    pub fn still_running(mut self, running: Vec<String>) -> Self {
        self.running = running;
        self
    }
    pub fn with_current(mut self, current: serde_json::Value) -> Self {
        self.current = Some(current);
        self
    }
    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(409, code, message)
    }
    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(404, code, message)
    }
}

impl fmt::Display for MissionsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for MissionsError {}

impl From<codevalanche_store::StoreError> for MissionsError {
    fn from(error: codevalanche_store::StoreError) -> Self {
        MissionsError::new(500, "missions_store_failed", error.to_string())
    }
}

impl From<rusqlite::Error> for MissionsError {
    fn from(error: rusqlite::Error) -> Self {
        MissionsError::new(500, "missions_store_failed", error.to_string())
    }
}

pub type MissionsResult<T> = Result<T, MissionsError>;
