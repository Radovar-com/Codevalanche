//! Conversation, attachment, import and voice services for an authenticated native owner.
pub use codevalanche_projects::{
    ProjectsContext, ProjectsError as Error, ProjectsResult as Result,
};
pub mod context;
pub use context::Context;
pub mod activity_context;
pub mod archive;
pub mod attachments;
pub mod canonical_turns;
pub mod conversation_http;
pub mod conversations;
mod copies;
pub mod dispatch;
pub mod goals;
pub mod host;
pub mod http;
pub mod imports;
pub mod messages;
pub mod projection;
pub mod projection_sources;
pub mod reactions;
pub mod routes;
pub mod search;
pub mod services;
mod transfer;
pub mod voice;
