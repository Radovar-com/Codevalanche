//! Owner-only discovery of the existing proxy; no new token is minted.
use std::{fs, io::Write, path::{Path, PathBuf}};
use codevalanche_fs_journal::atomic::{create_new_handle, move_entry};
use crate::commands::authorities::private_acl::secure_private_path;

pub struct TerminalSession { path: PathBuf, origin: String, token: String }
impl TerminalSession {
    pub fn publish(profile: &Path, origin: &str, proxy_origin: &str, token: &str) -> Result<Self, String> {
        let parent = profile.join("auth");
        fs::create_dir_all(&parent).map_err(|_| "terminal_directory_unavailable")?;
        secure_private_path(&parent, true).map_err(|_| "terminal_permissions_unavailable")?;
        let path = parent.join("terminal-session.json");
        let temporary = parent.join(format!("terminal-session-{}.tmp", std::process::id()));
        let result = (|| {
            let mut file = create_new_handle(&temporary).map_err(|_| "terminal_record_unavailable")?;
            secure_private_path(&temporary, false).map_err(|_| "terminal_permissions_unavailable")?;
            let bytes = serde_json::to_vec(&serde_json::json!({"origin":origin,"proxyOrigin":proxy_origin,"token":token})).map_err(|_| "terminal_record_invalid")?;
            file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|_| "terminal_record_unwritable")?;
            drop(file);
            // rename replaces atomically on POSIX; Windows requires retiring the previous launch.
            if path.exists() { fs::remove_file(&path).map_err(|_| "terminal_record_unwritable")?; }
            move_entry(&temporary, &path).map_err(|_| "terminal_record_unwritable")?;
            Ok(Self { path, origin: proxy_origin.to_owned(), token: token.to_owned() })
        })();
        if result.is_err() { let _ = fs::remove_file(temporary); }
        result
    }
}
impl Drop for TerminalSession {
    fn drop(&mut self) {
        super::terminal::unregister(&self.origin);
        // Do not remove the descriptor of a newer launch using the same profile.
        let ours = fs::read(&self.path).ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok()).is_some_and(|value| value["token"].as_str() == Some(&self.token));
        if ours { let _ = fs::remove_file(&self.path); }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn descriptor_is_private_and_removed_on_shutdown() {
        let profile = tempfile::tempdir().unwrap();
        let record=profile.path().join("auth/terminal-session.json");
        let guard=TerminalSession::publish(profile.path(),"http://127.0.0.1:3000","http://127.0.0.2:3001","synthetic-token").unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&fs::read(&record).unwrap()).unwrap()["token"],"synthetic-token");
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; assert_eq!(fs::metadata(&record).unwrap().permissions().mode() & 0o777, 0o600); }
        drop(guard); assert!(!record.exists());
    }
}
