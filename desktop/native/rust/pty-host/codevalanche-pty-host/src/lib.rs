//! codevalanche-pty-host — Level 3 of the Rust adoption ladder ("PTY lifecycle").
//!
//! GROW-BESIDE, NOT REWRITE: this crate began beside the Electron shell's
//! TypeScript runtime (`pty-runtime.cjs`, deleted with the shell). Since the
//! Tauri cutover the packaged host is the product path: the shell's PTY
//! authority (`desktop/src-tauri/src/commands/authorities/pty.rs`) spawns it
//! per session, and no product code links it as a library. It exists to prove the
//! lifecycle guarantee the TS path cannot structurally make — that a session
//! leaves no surviving process even when NO cleanup code gets to run.

#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

#[cfg(windows)]
pub mod conpty;
#[cfg(any(windows, test))]
mod process_list;
pub mod registry;
pub mod ring;
pub mod platform;
#[cfg(windows)]
pub mod win;
