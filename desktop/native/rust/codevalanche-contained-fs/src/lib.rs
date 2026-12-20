//! `codevalanche-contained-fs` — file operations that are contained BY CONSTRUCTION.
//!
//! # What this is, and what it is deliberately not
//!
//! Codevalanche's shipped write path has one door: `codevalanche-workspace-kernel`, reached
//! through `codevalanche-native-host` only after the TypeScript boundary has checked a
//! `CodevalancheAuthorityGrant`. **This crate is not a second door.** It is the
//! systems-level containment primitive used inside that Rust host, and:
//!
//! * exactly one shipped executable reaches it: `codevalanche-native-host`. The old
//!   one-operation-per-process TypeScript broker and its packaged probe were
//!   retired when `codevalanche-workspace-kernel` became the sole mutation authority;
//! * the feature-gated probe remains test evidence only and is not packaged;
//! * with default features it builds a library and NO executable, so there is no
//!   binary a wiring change could accidentally point the product at;
//! * its grant is a *root + mode*, which is strictly WEAKER than an `AuthorityGrant`
//!   (actor, source label, capability id, risk key, expiry, event backing). It is
//!   therefore only ever safe below the authority boundary, never beside it or
//!   in front of it. This crate adds containment; it does not confer authority.
//!
//! # The containment model
//!
//! * [`FsGrant`] — explicit and typed. No ambient authority: no grant, unparsable
//!   grant, unknown version, unknown mode, or unusable root all deny.
//! * [`GrantMode`] — read-only vs read-write is ENFORCED at [`ContainedFs::resolve`],
//!   before any filesystem contact, not advisory.
//! * [`path_guard`] — lexical rejection first (shape), then resolved-target
//!   verification (proof). The proof `lstat`s every existing component and refuses
//!   reparse points (Windows symlinks AND junctions), refuses files with more than one
//!   directory entry (see [`hard_link`] — a hard link is invisible to both the reparse
//!   walk and the canonical-prefix check), then canonicalises the deepest existing
//!   ancestor and requires it to sit inside the canonical root.
//! * [`ContainedFs::stage_write`] and [`StagedWrite::commit`] — content is staged in the target's own directory,
//!   `sync_all`-ed, and published by rename. The target path never holds a partial file.
//!
//! # TOCTOU — the honest boundary
//!
//! Verification happens on the resolved path and is then followed by a separate
//! `open`/`rename` syscall. Between those two instants an attacker with write access to
//! the granted root could replace a verified directory component with a junction. Fully
//! closing that final syscall-width window requires `openat`-style
//! handle-relative opens (`NtCreateFile` with `FILE_OPEN_REPARSE_POINT` on a parent
//! handle), which `std` does not expose. What this crate does instead:
//!
//! * every operation re-runs the full verification immediately before its syscall, so
//!   the window is one syscall wide rather than "however long the caller held a path";
//! * a [`StagedWrite`] retains the validated target/staging components and re-verifies
//!   both on commit; abandon/drop cleanup also re-verifies and leaves uncertain residue
//!   untouched for recovery instead of risking a redirected delete;
//! * deletes ([`ContainedFs::remove_file`], the partial sweeps) open the file
//!   without following its final name, re-verify, prove the handle is the
//!   object behind the verified name, and delete ON THE HANDLE, so no swap can
//!   redirect them outside the root;
//! * [`ContainedFs::resolve`] is documented as a diagnostic, not a capability;
//! * the remaining diagnostic stale-path window and the refused staged-parent swap are
//!   both exercised by executing tests rather than argued away.

#![deny(unsafe_code)]

pub mod grant;
mod handle_delete;
pub mod hard_link;
pub mod inside;
pub mod ops;
pub mod path_guard;
pub mod refusal;

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod test_support;

pub use grant::{FsGrant, GrantMode, GRANT_VERSION};
pub use inside::resolve_inside_real;
pub use ops::{Access, ContainedFs, StagedWrite, PARTIAL_PREFIX};
pub use refusal::Refusal;

/// Version of the refusal-code vocabulary. Graders pin this.
pub const CONTAINED_FS_CONTRACT_VERSION: u32 = 1;

/// Every refusal code this build can emit, in a stable order. Exposed so a grader can
/// assert the taxonomy has not silently shrunk (a removed refusal is a removed check).
pub const REFUSAL_CODES: &[&str] = &[
    "grant.absent",
    "grant.unparsable",
    "grant.root_unavailable",
    "grant.read_only",
    "path.empty",
    "path.parent_traversal",
    "path.absolute",
    "path.unc_or_verbatim",
    "path.alternate_data_stream",
    "path.reserved_device_name",
    "path.illegal_character",
    "path.trailing_dot_or_space",
    "path.reparse_point",
    "path.hard_link",
    "path.escapes_root",
    "io.error",
];
