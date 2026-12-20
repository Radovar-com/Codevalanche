//! The persisted prompt answers.
//!
//! A prompt-gated permission is granted only when the user has answered this
//! product's own prompt and that answer is on disk. The store is small,
//! versioned, atomically written, and FAIL-CLOSED at every edge: a missing
//! file, an unreadable file, a corrupt file and a file from a future schema all
//! resolve to "nothing has been decided", which prompts rather than grants.
//!
//! The write side is guarded, not just the read side. `record` refuses a
//! subject that may not hold a durable decision (every user-browser child) and
//! a kind that has no prompt (an Electron-parity rule), so the store can never
//! become a second, unreviewed allowlist.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::permission::{
    is_prompt_gated_kind, PermissionKind, PersistedChoice, PersistedLookup, MAIN_STUDIO_SUBJECT_KEY,
};

/// Bumped only when the on-disk shape changes. A file written by a newer build
/// is not read: an older build must not reinterpret a record it does not
/// understand as a grant.
pub const PERMISSION_STORE_SCHEMA_VERSION: u32 = 1;

/// The prompt copy/behaviour generation. A future prompt that materially
/// changes what the user was told can bump this and stop honouring answers
/// given to the older prompt.
pub const PERMISSION_PROMPT_VERSION: u32 = 1;

/// The store file, relative to the Codevalanche Desktop profile directory
/// (`%APPDATA%\Codevalanche Desktop` / `~/Library/Application Support/Codevalanche Desktop`).
/// It lives beside, never inside, the browser-engine data directories.
pub const PERMISSION_STORE_RELATIVE_PATH: &str = "browser/permission-decisions.json";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreWarning {
    /// The file exists but could not be read.
    Unreadable(String),
    /// The file exists but is not the JSON this schema describes.
    Corrupt(String),
    /// The file was written by a schema this build does not know.
    UnsupportedSchema { found: u32, supported: u32 },
    /// Individual entries were dropped (unknown kind, unknown choice, unknown
    /// prompt version, non-persistable subject).
    DroppedEntries(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordRefusal {
    /// The subject is not one that may hold a durable decision. In v1 the only
    /// persistable subject is the main Studio surface.
    NonPersistableSubject,
    /// The kind has no prompt, so there is no user answer to remember.
    NonPromptGatedKind,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredDecision {
    pub choice: PersistedChoice,
    pub decided_at_unix_ms: u64,
    pub prompt_version: u32,
}

#[derive(Serialize, Deserialize)]
struct WireFile {
    version: u32,
    entries: Vec<WireEntry>,
}

#[derive(Serialize, Deserialize)]
struct WireEntry {
    subject: String,
    kind: String,
    choice: String,
    #[serde(rename = "decidedAtUnixMs")]
    decided_at_unix_ms: u64,
    #[serde(rename = "promptVersion")]
    prompt_version: u32,
}

/// The in-memory store. `decide` only ever reads it.
#[derive(Clone, Debug, Default)]
pub struct PermissionDecisionStore {
    entries: BTreeMap<(String, PermissionKind), StoredDecision>,
}

/// The result of loading: always a usable store, plus anything that was wrong
/// with the file. A warning is never swallowed — the caller logs it — but it
/// also never becomes a grant.
#[derive(Debug)]
pub struct LoadOutcome {
    pub store: PermissionDecisionStore,
    pub warning: Option<StoreWarning>,
}

/// Only these subjects may hold a durable decision. User-browser children are
/// absent on purpose: they are denied unconditionally, so remembering anything
/// for them would be a decision nobody can act on.
fn is_persistable_subject(subject_key: &str) -> bool {
    subject_key == MAIN_STUDIO_SUBJECT_KEY
}

impl PermissionDecisionStore {
    pub fn empty() -> PermissionDecisionStore {
        PermissionDecisionStore::default()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Record one prompt answer. Refuses anything the decision function could
    /// not act on, so the store and the rule table cannot drift apart.
    pub fn record(
        &mut self,
        subject_key: &str,
        kind: PermissionKind,
        choice: PersistedChoice,
        decided_at_unix_ms: u64,
    ) -> Result<(), RecordRefusal> {
        if !is_persistable_subject(subject_key) {
            return Err(RecordRefusal::NonPersistableSubject);
        }
        if !is_prompt_gated_kind(kind) {
            return Err(RecordRefusal::NonPromptGatedKind);
        }
        self.entries.insert(
            (subject_key.to_string(), kind),
            StoredDecision {
                choice,
                decided_at_unix_ms,
                prompt_version: PERMISSION_PROMPT_VERSION,
            },
        );
        Ok(())
    }

    /// Forget one answer, so the next request prompts again.
    pub fn forget(&mut self, subject_key: &str, kind: PermissionKind) -> bool {
        self.entries
            .remove(&(subject_key.to_string(), kind))
            .is_some()
    }

    pub fn get(&self, subject_key: &str, kind: PermissionKind) -> Option<&StoredDecision> {
        self.entries.get(&(subject_key.to_string(), kind))
    }

    /// Read the store from disk. Every failure yields an EMPTY store plus a
    /// warning; none of them yields a grant.
    pub fn load(path: &Path) -> LoadOutcome {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return LoadOutcome {
                    store: PermissionDecisionStore::empty(),
                    warning: None,
                }
            }
            Err(error) => {
                return LoadOutcome {
                    store: PermissionDecisionStore::empty(),
                    warning: Some(StoreWarning::Unreadable(error.to_string())),
                }
            }
        };
        let parsed: WireFile = match serde_json::from_str(&raw) {
            Ok(parsed) => parsed,
            Err(error) => {
                return LoadOutcome {
                    store: PermissionDecisionStore::empty(),
                    warning: Some(StoreWarning::Corrupt(error.to_string())),
                }
            }
        };
        if parsed.version != PERMISSION_STORE_SCHEMA_VERSION {
            return LoadOutcome {
                store: PermissionDecisionStore::empty(),
                warning: Some(StoreWarning::UnsupportedSchema {
                    found: parsed.version,
                    supported: PERMISSION_STORE_SCHEMA_VERSION,
                }),
            };
        }

        let mut store = PermissionDecisionStore::empty();
        let mut dropped = 0usize;
        for entry in parsed.entries {
            let kind = PermissionKind::from_str_or_unknown(&entry.kind);
            let choice = PersistedChoice::parse(&entry.choice);
            // Each entry goes through the same write-side guards it would have
            // faced when it was recorded, so a hand-edited file cannot smuggle
            // in a subject or kind the decision function does not honour.
            match choice {
                Some(choice)
                    if is_persistable_subject(&entry.subject)
                        && is_prompt_gated_kind(kind)
                        && entry.prompt_version == PERMISSION_PROMPT_VERSION =>
                {
                    store.entries.insert(
                        (entry.subject, kind),
                        StoredDecision {
                            choice,
                            decided_at_unix_ms: entry.decided_at_unix_ms,
                            prompt_version: entry.prompt_version,
                        },
                    );
                }
                _ => dropped += 1,
            }
        }
        LoadOutcome {
            warning: (dropped > 0).then_some(StoreWarning::DroppedEntries(dropped)),
            store,
        }
    }

    /// Atomic write: a full temp file in the same directory, then a rename.
    /// A crash mid-write leaves the previous answers, never a truncated file
    /// that would load as "nothing decided" and re-prompt.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let wire = WireFile {
            version: PERMISSION_STORE_SCHEMA_VERSION,
            entries: self
                .entries
                .iter()
                .map(|((subject, kind), decision)| WireEntry {
                    subject: subject.clone(),
                    kind: kind.as_str().to_string(),
                    choice: decision.choice.as_str().to_string(),
                    decided_at_unix_ms: decision.decided_at_unix_ms,
                    prompt_version: decision.prompt_version,
                })
                .collect(),
        };
        let serialized = serde_json::to_string_pretty(&wire)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        codevalanche_fs_journal::atomic::replace_file(path, serialized.as_bytes())
            .map_err(io::Error::other)
    }
}

impl PersistedLookup for PermissionDecisionStore {
    fn lookup(&self, subject_key: &str, kind: PermissionKind) -> Option<PersistedChoice> {
        self.get(subject_key, kind).map(|decision| decision.choice)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permission::user_browser_subject_key;

    #[test]
    fn refuses_a_child_subject_and_a_non_prompt_kind() {
        let mut store = PermissionDecisionStore::empty();
        assert_eq!(
            store.record(
                &user_browser_subject_key("0123456789abcdef", "https://evil.example"),
                PermissionKind::Microphone,
                PersistedChoice::Allow,
                1,
            ),
            Err(RecordRefusal::NonPersistableSubject)
        );
        assert_eq!(
            store.record(
                MAIN_STUDIO_SUBJECT_KEY,
                PermissionKind::Camera,
                PersistedChoice::Allow,
                1,
            ),
            Err(RecordRefusal::NonPromptGatedKind)
        );
        assert_eq!(
            store.record(
                MAIN_STUDIO_SUBJECT_KEY,
                PermissionKind::Notifications,
                PersistedChoice::Allow,
                1,
            ),
            Err(RecordRefusal::NonPromptGatedKind)
        );
        assert!(store.is_empty());
    }

    #[test]
    fn round_trips_through_disk() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(PERMISSION_STORE_RELATIVE_PATH);
        let mut store = PermissionDecisionStore::empty();
        store
            .record(
                MAIN_STUDIO_SUBJECT_KEY,
                PermissionKind::Microphone,
                PersistedChoice::Allow,
                1_700_000_000_000,
            )
            .expect("record");
        store.save(&path).expect("save");

        let loaded = PermissionDecisionStore::load(&path);
        assert!(loaded.warning.is_none());
        assert_eq!(
            loaded.store.lookup(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone),
            Some(PersistedChoice::Allow)
        );
        // The temp file must not survive the rename.
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn overwrites_an_existing_store_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("permissions.json");
        let mut store = PermissionDecisionStore::empty();
        store
            .record(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone, PersistedChoice::Allow, 1)
            .expect("record");
        store.save(&path).expect("first save");
        store
            .record(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone, PersistedChoice::Block, 2)
            .expect("record");
        store.save(&path).expect("second save");
        let loaded = PermissionDecisionStore::load(&path);
        assert_eq!(
            loaded.store.lookup(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone),
            Some(PersistedChoice::Block)
        );
    }

    #[test]
    fn a_missing_file_is_an_empty_store_without_a_warning() {
        let dir = tempfile::tempdir().expect("tempdir");
        let loaded = PermissionDecisionStore::load(&dir.path().join("absent.json"));
        assert!(loaded.warning.is_none());
        assert!(loaded.store.is_empty());
    }

    #[test]
    fn corrupt_future_and_hostile_files_never_produce_a_grant() {
        let dir = tempfile::tempdir().expect("tempdir");

        let corrupt = dir.path().join("corrupt.json");
        fs::write(&corrupt, b"{not json").expect("write");
        let loaded = PermissionDecisionStore::load(&corrupt);
        assert!(matches!(loaded.warning, Some(StoreWarning::Corrupt(_))));
        assert!(loaded.store.is_empty());

        let future = dir.path().join("future.json");
        fs::write(&future, br#"{"version":99,"entries":[]}"#).expect("write");
        let loaded = PermissionDecisionStore::load(&future);
        assert_eq!(
            loaded.warning,
            Some(StoreWarning::UnsupportedSchema {
                found: 99,
                supported: 1
            })
        );
        assert!(loaded.store.is_empty());

        // A hand-edited file that tries to grant the camera to a child webview.
        let hostile = dir.path().join("hostile.json");
        fs::write(
            &hostile,
            br#"{"version":1,"entries":[
              {"subject":"ws:0123456789abcdef/https://evil.example","kind":"microphone","choice":"allow","decidedAtUnixMs":1,"promptVersion":1},
              {"subject":"studio","kind":"camera","choice":"allow","decidedAtUnixMs":1,"promptVersion":1},
              {"subject":"studio","kind":"microphone","choice":"allow","decidedAtUnixMs":1,"promptVersion":7}
            ]}"#,
        )
        .expect("write");
        let loaded = PermissionDecisionStore::load(&hostile);
        assert_eq!(loaded.warning, Some(StoreWarning::DroppedEntries(3)));
        assert!(loaded.store.is_empty());
    }

    #[test]
    fn forget_re_arms_the_prompt() {
        let mut store = PermissionDecisionStore::empty();
        store
            .record(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone, PersistedChoice::Allow, 1)
            .expect("record");
        assert!(store.forget(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone));
        assert!(!store.forget(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone));
        assert_eq!(
            store.lookup(MAIN_STUDIO_SUBJECT_KEY, PermissionKind::Microphone),
            None
        );
    }
}
