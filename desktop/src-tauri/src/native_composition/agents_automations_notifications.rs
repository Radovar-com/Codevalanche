//! What tells the interface that the automations changed.
use serde_json::json;

/// `publishStateNotification`: a random revision under the source's name,
/// written whole; never business data.
pub fn publish_state_notification(directory: &std::path::Path, source: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700));
    }
    let temporary = directory.join(format!("{source}.native.tmp"));
    codevalanche_fs_journal::atomic::write_scratch_file(
        &temporary,
        json!({"source": source, "revision": uuid::Uuid::new_v4().to_string()}).to_string().as_bytes(),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600));
    }
    codevalanche_fs_journal::atomic::move_entry(&temporary, &directory.join(format!("{source}.json")))
}
