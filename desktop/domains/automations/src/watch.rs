//! An opt-in file condition. The baseline and open decision live with the
//! definition under its workspace lock, independently of bounded run history.
use crate::{is_mission_routine_id, iso, retry_default, Automation, DomainError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, io::Read, path::Path};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeWatch {
    pub file: String,
    pub(crate) digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pending_id: Option<String>,
    #[serde(default)]
    pub(crate) declined: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) result: Option<ChangeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolution: Option<Resolution>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChangeResult {
    checked_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_bytes: Option<u64>,
    bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Resolution {
    Stopped,
    Stale,
}

fn unavailable() -> DomainError {
    DomainError::new(400, "automation_watch_unavailable")
}

// Only ordinary, bounded files directly under the registered project. The
// native reader never accepts an arbitrary relative path or follows a link.
fn fingerprint(root: &str, file: &str) -> Option<(String, u64)> {
    const LIMIT: u64 = 8 * 1024 * 1024;
    if !matches!(
        file,
        "README.md" | "CHANGELOG.md" | "package.json" | "Cargo.toml"
    ) || !Path::new(root).is_absolute()
    {
        return None;
    }
    let path = Path::new(root).join(file);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        } // reparse point
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let handle = options.read(true).open(path).ok()?;
    let before = handle.metadata().ok()?;
    if !before.is_file() || before.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    (&handle).take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    let after = handle.metadata().ok()?;
    if bytes.len() as u64 != before.len()
        || before.len() != after.len()
        || before.modified().ok()? != after.modified().ok()?
    {
        return None;
    }
    Some((
        codevalanche_fs_journal::meta::hash_bytes(&bytes),
        before.len(),
    ))
}

impl ChangeWatch {
    fn configure(root: &str, input: &Value) -> Result<Option<Self>> {
        if input.is_null() {
            return Ok(None);
        }
        let file = input.as_str().ok_or_else(unavailable)?;
        let (digest, bytes) = fingerprint(root, file).ok_or_else(unavailable)?;
        Ok(Some(Self {
            file: file.into(),
            digest,
            baseline_bytes: Some(bytes),
            result: None,
            resolution: None,
            pending_id: None,
            declined: false,
        }))
    }

    pub(crate) fn verify(&self, root: &str) -> Result<()> {
        let (digest, _) = fingerprint(root, &self.file).ok_or_else(unavailable)?;
        if digest != self.digest {
            return Err(DomainError::new(409, "automation_watch_stale"));
        }
        Ok(())
    }

    pub(crate) fn dismiss(&mut self, stopped: bool) -> bool {
        if self.pending_id.take().is_none() {
            return false;
        }
        self.result = None;
        self.resolution = Some(if stopped {
            Resolution::Stopped
        } else {
            Resolution::Stale
        });
        true
    }

    pub(crate) fn check(&mut self, root: &str, id: &str, now: i64) -> Result<bool> {
        let (digest, bytes) = fingerprint(root, &self.file).ok_or_else(unavailable)?;
        // A later beat must not replace the first observation awaiting review.
        if self.digest == digest {
            return Ok(false);
        }
        self.result = Some(ChangeResult {
            checked_at: iso(now)?,
            previous_bytes: self.baseline_bytes.replace(bytes),
            bytes,
        });
        self.resolution = None;
        self.digest = digest;
        self.pending_id = Some(id.into());
        self.declined = false;
        Ok(true)
    }
}

impl Automation {
    pub(crate) fn configure_watch(&mut self, input: &Value) -> Result<()> {
        if let Some(file) = input.get("watchFile") {
            if !file.is_null() && (self.kind != "agent" || is_mission_routine_id(&self.id)) {
                return Err(unavailable());
            }
            if file.is_null() || !self.watch.as_ref().is_some_and(|watch| file == &watch.file) {
                self.watch = ChangeWatch::configure(&self.workspace_root, file)?;
            }
        }
        if self.watch.is_some() {
            self.retry_policy = retry_default();
        }
        Ok(())
    }

    // Public responses expose the selected file and decision, not file hashes.
    pub(crate) fn public_view(&self) -> Value {
        let mut automation = serde_json::json!(self);
        if let Some(fields) = automation.get_mut("watch").and_then(Value::as_object_mut) {
            fields.remove("digest");
            fields.remove("baselineBytes");
        }
        automation
    }
}
