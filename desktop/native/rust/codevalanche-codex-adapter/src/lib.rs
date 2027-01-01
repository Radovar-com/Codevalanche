//! Codex app-server transport and native event projection.
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

mod projection;
mod semantic;
pub use projection::{classify_activity, read_context_window, read_plan, TurnUsage};
pub use semantic::project_semantic;
mod protocol;
pub use protocol::{AdapterError, Protocol};

mod session;
pub use session::{Session, AGENT_HELPER_STOPPED, AGENT_START_TIMED_OUT, PROCESS_CLOSURE_UNCONFIRMED};
mod notification;
pub use notification::NotificationProjector;
mod subagent;
pub use subagent::SubagentForwarder;
mod coalescer;
mod delta_tail;
pub use coalescer::OutputCoalescer;
mod output;
pub use output::{ImageStoreResult, OutputProjector, SUBAGENT_THREAD_EVENT};

mod adapter;
pub use adapter::CodexEventAdapter;
mod notices;
pub use notices::{StartupNoticeFilter, StartupNoticeRegistry};
mod wire_json;
