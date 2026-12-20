//! Projects domain handlers called in-process by an authenticated native host.

pub mod answer_steps;
pub mod bindings;
pub mod claude_trust;
pub mod compare;
pub mod context;
pub mod error;
pub mod files;
pub mod folders;
pub mod fs;
pub mod git;
pub mod git_plain_words;
pub mod http;
pub mod identity_source;
pub(crate) mod manifest_validation;
pub mod notifications;
pub mod onboarding;
pub mod pages;
pub mod preferences;
pub mod readiness;
pub mod read_scope;
pub mod recovery;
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
