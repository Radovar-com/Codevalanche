//! The person's Pause and Cancel of an update download, and the record that
//! keeps them across a restart. Split out of `service.rs`; it behaves the same.
use super::*;

impl NativeUpdateService {
    pub fn pause(&self) -> ActionResult {
        let recorded = {
            let mut inner = self.locked();
            if !inner.active
                || self.stop.load(Ordering::SeqCst) == 2
                || inner.state["status"] == "ready_to_install"
            {
                return ActionResult::err("no_active_download");
            }
            self.stop.store(1, Ordering::SeqCst);
            // Now, not when the transfer notices: a stalled connection may
            // keep it waiting until the app is closed.
            inner.state["status"] = json!("paused");
            self.record_person_stop(inner.candidate.as_ref(), "paused")
        };
        self.events.emit(self.snapshot());
        match recorded {
            Ok(()) => ActionResult::ok(),
            Err(code) => ActionResult::err(code),
        }
    }
    pub fn cancel(&self) -> ActionResult {
        let Ok(_operation) = self.operation.try_lock() else {
            return ActionResult::err("update_operation_in_progress");
        };
        let recorded = {
            let inner = self.locked();
            if inner.active {
                self.stop.store(2, Ordering::SeqCst);
            }
            self.record_person_stop(inner.candidate.as_ref(), "cancelled")
        };
        self.settle();
        let cleared = self.clear_locked(true);
        match recorded {
            Err(code) if cleared.ok => ActionResult::err(code),
            _ => cleared,
        }
    }
    /// What the automatic download may do next. `downloadInterrupted`: the kept
    /// bytes read "paused" although nobody paused them (the app closed, the
    /// connection dropped). `downloadCancelled`: the person cancelled this
    /// version. Each is present only while true.
    pub(super) fn set_download_flags(state: &mut Value, interrupted: bool, cancelled: bool) {
        for (key, on) in [
            ("downloadInterrupted", interrupted),
            ("downloadCancelled", cancelled),
        ] {
            if on {
                state[key] = json!(true);
            } else if let Some(state) = state.as_object_mut() {
                state.remove(key);
            }
        }
    }
    /// The person's last Pause or Cancel and the version it was for. It lives
    /// beside the version folders: Cancel removes those.
    fn person_stop_path(&self) -> PathBuf {
        self.config.staging_root.join("update-person-stop.json")
    }
    fn record_person_stop(&self, candidate: Option<&Candidate>, stop: &str) -> Result<(), String> {
        let Some(candidate) = candidate else {
            return Ok(());
        };
        storage::write_json(
            &self.person_stop_path(),
            &json!({"version":candidate.version,"stop":stop}),
        )
        .map_err(|_| "update_metadata_persist_failed".into())
    }
    pub(super) fn person_stop(&self, version: &str) -> Option<String> {
        let read = |path: PathBuf| storage::read_json(&path).ok().flatten();
        let record = read(self.person_stop_path()).filter(|record| record["version"] == version);
        if let Some(record) = record {
            return record["stop"].as_str().map(str::to_string);
        }
        // Versions before this record kept only the phase of the partial.
        read(self.config.staging_root.join(version).join("download.json"))
            .filter(|record| record["phase"] == "paused")
            .map(|_| "paused".into())
    }
    pub(super) fn forget_person_stop(&self, version: &str) -> Result<(), String> {
        storage::remove_file(&self.config.staging_root.join(version).join("download.json"))?;
        storage::remove_file(&self.person_stop_path())
    }
}
