//! `prepareCodevalanchePiProfile`: the empty vendor auth store of Pi's owned
//! profile. n10 NATIV (Pi V3): the app no longer writes an `-e` approval hook;
//! Pi runs its tools as its CLI does.
use serde_json::Value;
use std::{
    io::Write,
    path::Path,
};

pub(crate) fn private_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path)
    }
}
fn create_new(file: &Path, bytes: &[u8]) -> std::io::Result<bool> {
    match codevalanche_fs_journal::atomic::create_new_private_handle(file) {
        Ok(mut f) => f.write_all(bytes).map(|()| true),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}
/// A plain file with one link (`isFile`, not a symlink, `nlink === 1`).
fn plain_single(file: &Path) -> Option<std::fs::Metadata> {
    let meta = std::fs::symlink_metadata(file).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return None;
        }
    }
    Some(meta)
}

/// `prepareCodevalanchePiProfile(home)`: Pi's stored auth wins over the
/// environment, so the API-key route allows only a fresh, empty auth store.
pub fn prepare_profile(home: &Path) -> Result<(), &'static str> {
    let empty = "pi_auth_profile_not_empty";
    if !crate::acp_connections::node_is_absolute(&home.to_string_lossy()) {
        return Err("pi_owned_profile_required");
    }
    private_directory(home).map_err(|_| "pi_owned_profile_required")?;
    let own = home.join("pi");
    private_directory(&own).map_err(|_| "pi_owned_profile_required")?;
    let file = own.join("auth.json");
    create_new(&file, b"{}\n").map_err(|_| empty)?;
    let meta = plain_single(&file).ok_or(empty)?;
    if meta.len() > 262_144 {
        return Err(empty);
    }
    let value: Value = serde_json::from_slice(&std::fs::read(&file).map_err(|_| empty)?).map_err(|_| empty)?;
    match value.as_object() {
        Some(map) if map.is_empty() => Ok(()),
        _ => Err(empty),
    }
}
