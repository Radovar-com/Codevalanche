//! The macOS marshalling layer.
//!
//! **Nothing in this module decides anything.** Each file pulls primitives out
//! of an Objective-C object, calls a pure function from the platform-neutral
//! modules, and turns the answer back into whatever WebKit expects. A reviewer
//! auditing what Codevalanche allows should read `permission.rs`,
//! `isolation.rs` and `downloads.rs`; this module only has to be right about
//! marshalling.
//!
//! # Honest evidence limit
//!
//! This module is `#[cfg(target_os = "macos")]` and behind the `macos-delegate`
//! feature. It has **not been compiled or run** — the fleet host is Windows and
//! there is no Mac available (fleet mandate: "macOS work lands as code + unit
//! evidence, runtime proof deferred to the Mac"). The `Mac-deferred checklist`
//! in `docs/superpowers/specs/2026-08-29-codevalanche-tauri-cutover-design.md`
//! lists exactly what has to be proven on hardware before this counts as
//! working. Do not read a green Windows `cargo test` as evidence for this file.

pub mod quarantine;
pub mod ui_delegate;
pub mod website_data_store;
