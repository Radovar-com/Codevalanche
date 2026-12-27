//! In-process automation domain. The ingress supplies an admitted identity;
//! Projects and agent execution remain native, typed collaborators.
mod model;
pub use model::*;
mod watch;
pub use watch::ChangeWatch;
mod storage;
pub use storage::*;
mod runtime;
pub use runtime::*;
mod request;
mod reply;
pub use reply::automation_response_contract;
mod routes;
pub use routes::*;
mod beat;
pub use beat::*;
pub mod retirement;
pub mod agent_tools;
mod mission_routines;
pub use mission_routines::*;
/// The scheduler authority store this domain mutates, for native owners that
/// retire a deleted project's schedules through the same locked store.
pub use codevalanche_automation_delivery as delivery;
