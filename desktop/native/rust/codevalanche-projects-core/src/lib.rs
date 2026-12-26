//! Project files and answer timing. This layer has no repository or Git dependency.
pub mod answer_steps;
pub mod error;
pub mod file_identity;
pub mod fs;

pub use error::{ProjectsError, ProjectsResult};
