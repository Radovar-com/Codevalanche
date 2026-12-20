//! Portable tests import the production authority and protocol client directly.
//! Only the shell logging macro and the (inactive) playlist mode hook are
//! replaced; no authority, filesystem, process,
//! queue, redactor, or workspace implementation is mocked. Native ConPTY itself
//! still requires Windows and is covered by the separate pty-host workspace.

#[macro_export]
macro_rules! shell_log {
    ($level:ident, $($arg:tt)*) => {{ let _ = format_args!($($arg)*); }};
}

pub extern crate platform;

/// The shell's playlist (QA test) mode is a Tauri module; since d04394aa0 the
/// PTY environment asks it to move an agent's USERPROFILE. It does so only
/// when the app was launched with --test-mode, which these tests never are, so
/// the production answer here is "leave the environment as it is".
pub mod playlist_mode {
    pub fn project_agent_user_profile(_: &mut std::collections::BTreeMap<String, String>) {}
}

#[path = "../../../../desktop/src-tauri/src/commands/authorities/host_process.rs"]
pub mod host_process;
// Use normal module resolution for pty/transcript_journal.rs.
#[path = "../../../../desktop/src-tauri/src/commands/authorities"]
mod authorities {
    pub use crate::{host_process, pty_env, pty_plan, pty_redaction, pty_replay, pty_transcripts, workspace_roots};
    pub mod pty;
}
pub use authorities::pty;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_env.rs"]
pub mod pty_env;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_plan.rs"]
pub mod pty_plan;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_redaction.rs"]
pub mod pty_redaction;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_replay.rs"]
pub mod pty_replay;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_transcripts.rs"]
pub mod pty_transcripts;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/workspace_roots.rs"]
pub mod workspace_roots;
