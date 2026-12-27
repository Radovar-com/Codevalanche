use super::raw::Json;
use crate::{Error, Result};
use codevalanche_conversation_import::engine::{bounded_state, ImportState};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

#[derive(Clone, Debug)]
pub struct StateStore {
    pub path: PathBuf,
}
impl StateStore {
    pub fn new(profile: &Path) -> Self {
        Self {
            path: profile.join("conversation-imports.json"),
        }
    }
    /// Hold the same mutex over load, all native sink effects, and replacement.
    pub fn transaction<T>(
        &self,
        operation: impl FnOnce(&mut ImportState) -> Result<T>,
    ) -> Result<T> {
        self.transaction_optional(|state| operation(state).map(|result| (result, true)))
    }
    pub fn transaction_optional<T>(
        &self,
        operation: impl FnOnce(&mut ImportState) -> Result<(T, bool)>,
    ) -> Result<T> {
        self.transaction_then(operation, |_| Ok(()))
    }
    pub fn transaction_then<T>(
        &self,
        operation: impl FnOnce(&mut ImportState) -> Result<(T, bool)>,
        after_save: impl FnOnce(&T) -> Result<()>,
    ) -> Result<T> {
        let lock = {
            let mut locks = LOCKS
                .get_or_init(Default::default)
                .lock()
                .map_err(|_| failure("Import state lock unavailable."))?;
            locks.entry(self.path.clone()).or_default().clone()
        };
        let _guard = lock
            .lock()
            .map_err(|_| failure("Import state lock unavailable."))?;
        // A file that is there but cannot be read now (held by another program) is not an empty
        // state: the import would run again from nothing and be saved over the real one.
        let (mut state, unreadable) = self.read_checked()?;
        let newer = self.written_by_a_newer_build();
        let (result, save) = operation(&mut state)?;
        if save {
            // FINAL-8b: a state a newer build wrote is never written over, and a file not read
            // whole is saved over only once its copy is kept.
            // Both refusals are the error a failed save already is (`io_error`).
            if newer {
                return Err(std::io::Error::from(std::io::ErrorKind::Unsupported).into());
            }
            if unreadable {
                self.keep_aside()?;
            }
            self.save(&state)?;
        }
        after_save(&result)?;
        Ok(result)
    }
    pub fn load(&self) -> ImportState {
        self.load_checked().0
    }
    /// The state, and whether the file held something this build left out: a file it cannot read
    /// at all, or a record it does not know. Ș6 (28 Nov 2026): one such record used to make the
    /// whole state read as empty, and the next import wrote over it, so every conversation
    /// imported before was imported again. Now only that record is left out, and the file as it
    /// was is kept beside the new one ([Self::keep_aside]) before the save.
    pub fn load_checked(&self) -> (ImportState, bool) {
        self.read_checked().unwrap_or_else(|_| (ImportState::default(), true))
    }
    fn read_checked(&self) -> std::io::Result<(ImportState, bool)> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((ImportState::default(), false)),
            Err(e) => return Err(e),
        };
        let Some(mut state) = serde_json::from_slice::<ImportState>(&bytes).ok().filter(|s| s.version == 1) else {
            return Ok((ImportState::default(), true));
        };
        let before = (state.conversations.len(), state.history.len());
        state.conversations.retain(|_, r| known_record(r));
        state.history.retain(known_run);
        let left_out = before != (state.conversations.len(), state.history.len());
        Ok((state, left_out))
    }
    /// Keeps the file as one copy beside it, `conversation-imports.json.corrupt`; an error when
    /// the copy could not be made, and the caller then does not save (FINAL-8b).
    fn keep_aside(&self) -> std::io::Result<()> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        codevalanche_fs_atomic::atomic::replace_file(&self.path.with_file_name("conversation-imports.json.corrupt"), &bytes)
            .map_err(std::io::Error::other)
    }
    /// The file says a version after the one this build writes.
    fn written_by_a_newer_build(&self) -> bool {
        std::fs::read(&self.path)
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .and_then(|v| v["version"].as_u64())
            .is_some_and(|v| v > 1)
    }
    pub fn save(&self, state: &ImportState) -> Result<()> {
        // Bounds affect only persisted clone. Live transaction dedupe stays complete.
        let raw =
            serde_json::to_string(&bounded_state(state)).map_err(|e| failure(&e.to_string()))?;
        let value: Json = serde_json::from_str(&raw).map_err(|e| failure(&e.to_string()))?;
        let mut bytes = value.stringify(true).into_bytes();
        bytes.push(b'\n');
        codevalanche_projects::fs::write_atomic(&self.path, &bytes)
    }
}
fn source(id: &str) -> bool {
    matches!(id, "zcode" | "t3-code") || super::sources::SOURCE_IDS.contains(&id)
}
fn known_record(r: &codevalanche_conversation_import::engine::ImportRecord) -> bool {
    source(&r.source_id)
        && !r.external_id.is_empty()
        && !r.workspace_id.is_empty()
        && !r.conversation_id.is_empty()
        && r.generation.is_none_or(|g| g > 0)
        && r.identity_version.is_none_or(|v| v == 2)
        && r.branches.iter().flatten().all(known_record)
}
fn known_run(r: &codevalanche_conversation_import::engine::ImportRun) -> bool {
    !r.id.is_empty() && source(&r.source_id) && matches!(r.mode.as_str(), "manual" | "autosync")
}
pub(crate) fn failure(message: &str) -> Error {
    Error::new(500, "", message)
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-import-state-private.rs"]
mod tests;
