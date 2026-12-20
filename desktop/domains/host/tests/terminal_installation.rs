use codevalanche_desktop_host_domain::terminal_installation::{
    edit_user_path, TerminalInstallation, UserPath,
};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

struct FilePath {
    file: PathBuf,
    fail_after_commit: Mutex<bool>,
}
impl UserPath for FilePath {
    fn read(&self) -> Result<String, String> {
        std::fs::read_to_string(&self.file).map_err(|_| "path read failed".into())
    }
    fn compare_exchange(&self, expected: &str, next: &str) -> Result<(), String> {
        if self.read()? != expected {
            return Err("path changed".into());
        }
        std::fs::write(&self.file, next).map_err(|_| "path write failed".to_string())?;
        let mut fail = self.fail_after_commit.lock().unwrap();
        if *fail {
            *fail = false;
            Err("lost response".into())
        } else {
            Ok(())
        }
    }
}
fn fixture() -> (tempfile::TempDir, Arc<FilePath>, TerminalInstallation) {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let profile = tempfile::tempdir_in(root).unwrap();
    let file = profile.path().join("test-user-path.txt");
    std::fs::write(&file, "Other;;%TOOLS%").unwrap();
    let executable = profile.path().join("native-console.exe");
    std::fs::write(&executable, b"test-owned-native-console").unwrap();
    let path = Arc::new(FilePath {
        file,
        fail_after_commit: Mutex::new(false),
    });
    let owner =
        TerminalInstallation::new(profile.path().to_path_buf(), executable, path.clone()).unwrap();
    (profile, path, owner)
}
#[test]
fn native_installation_launches_the_console_and_removes_only_receipted_files() {
    let (profile, path, owner) = fixture();
    assert_eq!(owner.state(), (false, true));
    owner.install().unwrap();
    assert_eq!(owner.state(), (true, true));
    let launcher =
        std::fs::read_to_string(profile.path().join("terminal-bin/codevalanche.cmd")).unwrap();
    assert!(launcher.contains("codevalanche-terminal.exe"));
    assert!(!launcher.contains("node"));
    assert!(launcher.contains("DisableDelayedExpansion"));
    assert!(path.read().unwrap().starts_with("Other;;%TOOLS%;"));
    owner.remove().unwrap();
    assert_eq!(path.read().unwrap(), "Other;;%TOOLS%");
    assert!(!profile.path().join("terminal-bin").exists());
}
#[test]
fn lost_registry_reply_rolls_back_only_the_confirmed_owned_files() {
    let (profile, path, owner) = fixture();
    *path.fail_after_commit.lock().unwrap() = true;
    assert!(owner.install().is_err());
    assert_eq!(path.read().unwrap(), "Other;;%TOOLS%");
    assert!(!profile.path().join("terminal-bin").exists());
}
#[test]
fn changed_or_foreign_installation_is_preserved() {
    let (profile, _, owner) = fixture();
    owner.install().unwrap();
    let launcher = profile.path().join("terminal-bin/codevalanche.cmd");
    std::fs::write(&launcher, "foreign replacement").unwrap();
    assert!(owner.remove().is_err());
    assert_eq!(
        std::fs::read_to_string(&launcher).unwrap(),
        "foreign replacement"
    );
}
#[test]
fn raw_path_edits_preserve_empty_segments_expansions_and_preexisting_ownership() {
    assert_eq!(
        edit_user_path("Other;;%TOOLS%", "C:\\Bin", true),
        "Other;;%TOOLS%;C:\\Bin"
    );
    assert_eq!(
        edit_user_path("A;\"c:\\Bin\\\"", "C:\\bin", true),
        "A;\"c:\\Bin\\\""
    );
    assert_eq!(edit_user_path("A;;C;B", "C", false), "A;;B");
    let (profile, path, owner) = fixture();
    let value = profile
        .path()
        .join("terminal-bin")
        .to_string_lossy()
        .to_uppercase();
    std::fs::write(&path.file, &value).unwrap();
    owner.install().unwrap();
    owner.remove().unwrap();
    assert_eq!(path.read().unwrap(), value);
}
