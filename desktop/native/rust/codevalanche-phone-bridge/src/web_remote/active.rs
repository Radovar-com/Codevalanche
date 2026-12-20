//! Port of `webRemoteActive.mjs`: `active.json` beside Web remote's private
//! state tells the phone bridge that Web remote is on, so old browser
//! pairings pause meanwhile. A dead pid counts as off; anything unreadable
//! counts as on (the pause is a refusal old browsers keep their pairing
//! through, so failing closed costs nothing).
use std::io::Write as _;
use std::path::Path;

const FILE: &str = "active.json";

/// Whether a process with this pid still runs. `None` when it cannot be told.
pub trait PidProbe {
    fn alive(&self, pid: u32) -> Option<bool>;
}

/// The running system.
pub struct SystemProbe;

impl PidProbe for SystemProbe {
    #[cfg(windows)]
    fn alive(&self, pid: u32) -> Option<bool> {
        // In Rust, Web remote and the phone bridge live in the same shell
        // process, so only this process's own pid marks Web remote as on; a
        // file left by an earlier run (another pid) is stale.
        Some(pid == std::process::id())
    }
    #[cfg(unix)]
    fn alive(&self, pid: u32) -> Option<bool> {
        Some(Path::new(&format!("/proc/{pid}")).exists())
    }
    #[cfg(not(any(windows, unix)))]
    fn alive(&self, _: u32) -> Option<bool> {
        None
    }
}

/// `markWebRemoteActive`: written atomically, owner-only where the OS allows.
pub fn mark_active(private_root: &Path, pid: u32) -> std::io::Result<()> {
    let target = private_root.join(FILE);
    let temporary = private_root.join(format!(".{FILE}.{}.tmp", super::codec::hex(&super::codec::random_bytes::<6>())));
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(format!(r#"{{"pid":{pid}}}"#).as_bytes())?;
        file.sync_all()?;
    }
    std::fs::rename(&temporary, &target).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

/// `clearWebRemoteActive`.
pub fn clear_active(private_root: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(private_root.join(FILE)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// `isWebRemoteActive`.
pub fn is_active(private_root: &Path, probe: &dyn PidProbe) -> bool {
    let text = match std::fs::read_to_string(private_root.join(FILE)) {
        Ok(text) => text,
        Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return true };
    let Some(pid) = super::codec::is_safe_integer(&value["pid"]).filter(|pid| *pid > 0) else { return true };
    let Ok(pid) = u32::try_from(pid) else { return true };
    probe.alive(pid).unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixed(Option<bool>);
    impl PidProbe for Fixed {
        fn alive(&self, _: u32) -> Option<bool> {
            self.0
        }
    }

    #[test]
    fn the_phone_bridge_reads_web_remote_state_from_the_shared_profile_folder() {
        let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
        assert!(!is_active(root.path(), &Fixed(Some(true))), "absent file is off");
        assert!(mark_active(root.path(), 1234).is_ok());
        assert!(is_active(root.path(), &Fixed(Some(true))));
        assert!(!is_active(root.path(), &Fixed(Some(false))), "a crashed server leaves a dead pid: off");
        assert!(is_active(root.path(), &Fixed(None)), "cannot tell: on");
        assert!(clear_active(root.path()).is_ok());
        assert!(!is_active(root.path(), &Fixed(Some(true))));
        assert!(clear_active(root.path()).is_ok(), "clearing twice is fine");
    }

    #[test]
    fn a_failing_check_pauses_old_browsers_instead_of_letting_them_through() {
        let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
        for text in ["not json", r#"{"pid":0}"#, r#"{"pid":"1"}"#, "{}"] {
            assert!(std::fs::write(root.path().join(FILE), text).is_ok());
            assert!(is_active(root.path(), &Fixed(Some(false))), "{text}");
        }
    }
}
