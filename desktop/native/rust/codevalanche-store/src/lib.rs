//! `codevalanche-store` — the one local database of the desktop app.
//!
//! One SQLite file (engine compiled in, same version on every OS) replaces the
//! many hand-rolled JSON/JSONL stores, leases and journals. The guarantees:
//!
//! * **Durable commits.** WAL journal with `synchronous=FULL`: when
//!   [`Store::write`] returns `Ok`, the transaction is on disk and survives a
//!   process kill or a power cut. A transaction is all-or-nothing.
//! * **One writer.** All writes go through one thread that owns the only
//!   read-write connection, so there is no lock contention to reason about.
//!   Reads run on a pool of read-only connections and see consistent snapshots
//!   without blocking the writer. An OS file lock keeps a second process (or a
//!   second `Store` in this one) from opening the same file.
//! * **Forward-only schema.** `PRAGMA user_version` + transactional migrations
//!   ([`schema`]); a database from a newer build is refused, never downgraded.
//! * **Checked at open.** `PRAGMA quick_check` runs on every open. A corrupt
//!   file is renamed aside (never deleted) and the newest valid backup is
//!   restored; the [`OpenReport`] says exactly what happened.
//! * **Rotating backups.** SQLite's online backup API, written to a temp file,
//!   fsynced, then renamed; the newest `keep_backups` are kept.
//!
//! Data model, generic on purpose so later lots need no new storage engine:
//! typed key-value [`Document`]s per `domain` (with revisions for optimistic
//! writes) and an append-only [`Event`] log with a global `seq` and a dense
//! per-stream `stream_seq`. Secrets never go in here; they stay in the OS
//! credential store.

mod backup;
mod error;
mod first_creation;
mod fsutil;
pub mod import;
#[cfg(test)]
mod n10_a1a_tests;
#[cfg(test)]
mod n10_a1_migration_tests;
#[cfg(test)]
mod n10_stage6_migration_tests;
#[cfg(test)]
mod n10_e1_migration_tests;
#[cfg(test)]
mod n10_reguli_tests;
#[cfg(test)]
mod n10_i3_migration_tests;
pub mod pre_migration;
mod recovery;
pub mod schema;
mod store;
mod text_usage;

pub use backup::{backup_dir_for, list_backups};
pub use error::{Result, StoreError};
pub use pre_migration::{
    list_pre_migration_copies, restore_pre_migration_copy, MigrationHold, MigrationHoldCode,
    PreMigrationBackup, RestoreReport,
};
pub use store::{
    Document, Event, Expect, IntegrityStatus, OpenReport, ReadView, RecoveryCode, RecoveryReport,
    Store, StoreHealth, StoreOptions, WriteTxn,
};
pub use text_usage::{TextUsage, TextUsageTotal};
