//! Projects domain handlers called in-process by an authenticated native host.

pub use codevalanche_projects_core::{answer_steps, error, fs};
pub(crate) use codevalanche_projects_core::file_identity;
pub mod bindings;
pub mod claude_trust;
pub mod compare;
pub mod context;
pub mod files;
pub mod folders;
pub mod git;
pub mod git_plain_words;
pub mod http;
pub mod identity_source;
pub(crate) mod manifest_validation;
pub mod notifications;
pub mod onboarding;
pub mod pages;
pub mod preferences;
mod project_folder;
pub mod readiness;
pub mod read_scope;
pub mod recovery;
mod refusal;
pub mod registry;
pub mod search;
pub mod snapshots;
pub mod studio;
pub mod test_changes;
pub use context::{OwnerUnboundAuthorization, ProjectsContext, WorkspaceAuthorization};
pub use error::{ProjectsError, ProjectsResult};
#[cfg(test)]
#[path = "zod_length_tests.rs"]
mod zod_length_tests;

#[cfg(all(test, windows))]
mod plain_windows_tests;
