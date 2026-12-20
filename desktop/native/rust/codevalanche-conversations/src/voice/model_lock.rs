use super::*;
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
fn released() -> &'static Mutex<BTreeSet<String>> {
    static R: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(BTreeSet::new()))
}
pub(super) struct ModelLock {
    root: PathBuf,
    path: PathBuf,
    nonce: String,
}
impl ModelLock {
    pub fn acquire(root: &Path, id: &str) -> Result<Self> {
        fs::ensure(root)?;
        let lock = fs::path(root, &format!(".locks/{id}.lock"), true)?;
        std::fs::create_dir_all(lock.parent().unwrap())?;
        let nonce = uuid::Uuid::new_v4().to_string();
        let candidate = lock.with_file_name(format!("{id}.lock.candidate.{nonce}"));
        let fingerprint = codevalanche_projects::recovery::process_fingerprint(std::process::id())
            .ok_or_else(|| {
                refusal(
                    "install-busy",
                    "codevalanche_process_generation_identity_unavailable",
                )
            })?;
        std::fs::create_dir(&candidate)?;
        codevalanche_projects::fs::write_atomic(&candidate.join("owner.json"),format!("{}\n",json!({"format":"codevalanche-process-generation-lock/v1","pid":std::process::id(),"processStartFingerprint":fingerprint,"nonce":nonce,"createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)})).as_bytes())?;
        let publish = || codevalanche_fs_journal::atomic::move_entry(&candidate, &lock);
        if publish().is_err() {
            if !lock.exists() {
                let _ = std::fs::remove_dir_all(&candidate);
                return Err(refusal("install-busy","Another Codevalanche window is already installing or removing this speech engine. Wait for it to finish."));
            }
            let owner = match std::fs::read(lock.join("owner.json")) {
                Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => {
                    let _ = std::fs::remove_dir_all(&candidate);
                    return Err(refusal("install-busy","Another Codevalanche window is already installing or removing this speech engine. Wait for it to finish."));
                }
            };
            let valid = owner.as_ref().is_some_and(|o| {
                o.as_object().is_some_and(|o| {
                    o.len() == 5
                        && o.keys().all(|key| {
                            [
                                "format",
                                "pid",
                                "processStartFingerprint",
                                "nonce",
                                "createdAt",
                            ]
                            .contains(&key.as_str())
                        })
                }) && matches!(
                    o["format"].as_str(),
                    Some(
                        "codevalanche-process-generation-lock/v1"
                            | "creator-process-generation-lock/v1"
                    )
                ) && o["pid"]
                    .as_u64()
                    .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
                    && o["nonce"]
                        .as_str()
                        .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
                    && o["processStartFingerprint"].as_str().is_some_and(|s| {
                        s.len() == 64
                            && s.bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    })
                    && o["createdAt"]
                        .as_str()
                        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
            });
            let stale = if let Some(o) = owner.as_ref().filter(|_| valid) {
                let pid = o["pid"].as_u64().unwrap() as u32;
                let own = pid == std::process::id()
                    && released()
                        .lock()
                        .unwrap()
                        .contains(o["nonce"].as_str().unwrap());
                own || codevalanche_projects::recovery::process_alive(pid) == Some(false)
                    || codevalanche_projects::recovery::process_fingerprint(pid)
                        .is_some_and(|p| Some(p.as_str()) != o["processStartFingerprint"].as_str())
            } else {
                true
            };
            if !stale {
                let _ = std::fs::remove_dir_all(&candidate);
                return Err(refusal("install-busy","Another Codevalanche window is already installing or removing this speech engine. Wait for it to finish."));
            }
            let suffix = owner
                .as_ref()
                .and_then(|o| o["nonce"].as_str())
                .unwrap_or(&nonce);
            let quarantine = lock.with_file_name(format!(
                "{id}.lock.{}.{}",
                if valid { "stale" } else { "corrupt" },
                suffix
            ));
            if codevalanche_fs_journal::atomic::move_entry(&lock, &quarantine).is_err() || publish().is_err() {
                let _ = std::fs::remove_dir_all(&candidate);
                return Err(refusal("install-busy","Another Codevalanche window is already installing or removing this speech engine. Wait for it to finish."));
            }
        }
        Ok(Self {
            root: root.into(),
            path: lock,
            nonce,
        })
    }
}
impl Drop for ModelLock {
    fn drop(&mut self) {
        let same = std::fs::read(self.path.join("owner.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v["nonce"] == self.nonce);
        if !same {
            return;
        }
        released().lock().unwrap().insert(self.nonce.clone());
        for attempt in 0..5 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            if codevalanche_projects::fs::assert_physical_directory(&self.root).is_ok()
                && std::fs::remove_dir_all(&self.path).is_ok()
            {
                released().lock().unwrap().remove(&self.nonce);
                break;
            }
        }
    }
}
