//! Where Safe Reset may act.
use super::*;

/// The roots Safe Reset may act on, composed from what the shell resolved once.
///
/// ITEM 15. Two of these used to be computed here and nowhere else, and both
/// were wrong for a profile the product was actually running:
///
/// * `workspace_storage_root` was hardcoded to `<userData>/.creator-workspaces`
///   while the sidecar was given whatever
///   [`crate::sidecar::resolve_workspace_storage_root`] resolved, so an operator
///   override made the reset preview and delete a directory the running product
///   was not using — and silently leave the real one behind; and
/// * `legacy_settings` was always `None`, so a profile reading the
///   compatibility settings file kept every preference across a reset that told
///   the user everything had been cleared.
///
/// A function rather than an inline literal so the tests exercise the SHIPPED
/// rule instead of a second copy of it, which is the exact shape of the defect.
pub(super) fn safe_reset_roots(
    user_data_path: &Path,
    workspace_storage_root: &Path,
    settings_path: &Path,
    home_dir: Option<PathBuf>,
) -> safe_reset::SafeResetRoots {
    // The home directory, plus the workspace storage root when an override put
    // it outside the profile. Without the second entry the host refuses its own
    // storage root as "outside the state root" and Safe Reset offers nothing.
    let mut allowed_external_roots: Vec<PathBuf> = home_dir.into_iter().collect();
    if !workspace_storage_root.starts_with(user_data_path) && workspace_storage_root.is_absolute() {
        allowed_external_roots.push(workspace_storage_root.to_path_buf());
    }
    safe_reset::SafeResetRoots {
        state_root: user_data_path.to_path_buf(),
        workspace_storage_root: workspace_storage_root.to_path_buf(),
        allowed_external_roots,
        legacy_settings: legacy_settings_target(settings_path, user_data_path),
    }
}

/// The legacy settings file Safe Reset may also clear, and the one directory it
/// is allowed to clear it from.
///
/// ITEM 15. `SafeResetRoots::legacy_settings` was hardcoded to `None`, so a
/// profile whose settings live at the COMPATIBILITY location — the same file
/// the sidecar is pointed at through `CODEVALANCHE_DESKTOP_SETTINGS_PATH` —
/// kept every preference across a reset that told the user everything was
/// cleared.
///
/// The legacy file must differ from the profile's canonical path, the same test
/// [`crate::bootstrap::start`] uses to decide whether the override is needed at
/// all, so the two cannot disagree about which file is in play. The allowed
/// root is the file's own parent and nothing wider — a legacy path with a
/// broad allowed root would be an unbounded delete target.
pub(super) fn legacy_settings_target(
    settings_path: &Path,
    user_data_path: &Path,
) -> Option<(PathBuf, PathBuf)> {
    let profile_settings = codevalanche_desktop_domain_api::settings::SettingsEnvironment::user_data(user_data_path);
    if profile_settings.settings_path().as_deref() == Some(settings_path) {
        return None;
    }
    if !settings_path.is_absolute() {
        return None;
    }
    let parent = settings_path.parent()?;
    (parent.is_absolute() && parent != Path::new(""))
        .then(|| (settings_path.to_path_buf(), parent.to_path_buf()))
}
