//! The theme an installation starts on when the person has not chosen one.
//!
//! Maintainer, 22 Dec 2026: new users start on Onyx. Everyone who already uses the
//! app keeps what they see. The renderer cannot tell the two apart: it saves
//! the appearance only after a change, so a long-used profile whose owner never
//! opened Appearance looks exactly like a new one. The profile folder can: on a
//! first launch it does not exist yet, or is empty.
//!
//! The answer is written once, before anything else writes in the profile, and
//! read at every later start, so it also holds across restarts and accounts.
//! A profile without the file predates the change and stays on Codevalanche.
//! The renderer reads the global in `lib/ui/codevalancheInstallDefaultTheme.ts`
//! and `lib/theme-script-source.ts`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const MARKER: &str = "{\"schema\":\"codevalanche.default-theme@1\",\"theme\":\"onyx\"}\n";
/// Defines the global, and gives the boot frame Onyx's light title bar (its
/// dark one is the same colour), so the bar does not change when Studio opens.
const ONYX_SCRIPT: &str = include_str!("default_theme.js");

static STARTS_ON_ONYX: AtomicBool = AtomicBool::new(false);

fn marker_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join("appearance").join("default-theme.json")
}

/// Missing or empty. A folder that cannot be read is not called new. Test mode
/// opens its action log in the profile before this runs; nobody else has one.
fn is_new_profile(user_data_path: &Path) -> bool {
    match std::fs::read_dir(user_data_path) {
        Ok(mut entries) => entries.all(|entry| {
            entry.is_ok_and(|entry| entry.file_name().to_string_lossy().starts_with("playlist-actions-"))
        }),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn resolve(user_data_path: &Path) -> bool {
    if is_new_profile(user_data_path) {
        // Unsaved, the next start would answer differently: keep the old default.
        return codevalanche_fs_journal::atomic::replace_file(&marker_path(user_data_path), MARKER.as_bytes()).is_ok();
    }
    std::fs::read_to_string(marker_path(user_data_path)).is_ok_and(|text| text.trim() == MARKER.trim())
}

/// Call before anything creates a file in the profile, main.log included.
pub fn settle_at_launch(user_data_path: &Path) {
    STARTS_ON_ONYX.store(resolve(user_data_path), Ordering::Release);
}

/// For every window that draws the app's theme. Empty on an older profile.
pub fn initialization_script() -> &'static str {
    if STARTS_ON_ONYX.load(Ordering::Acquire) { ONYX_SCRIPT } else { "" }
}

/// What runs before the Studio page, this module's script last. Each one is its own statement: joined
/// with a bare newline, one that starts with "(" is read as a call of the one before it (27 Nov 2026:
/// a TypeError on every load outside probe mode, and the skeleton's caption script never ran).
pub fn studio_scripts(bridge: &str, playlist: &str) -> String {
    format!("{bridge}\n;{playlist}\n;{}", initialization_script())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Profile(PathBuf);
    impl Profile {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("cv-default-theme-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            Self(path)
        }
    }
    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_first_launch_starts_on_onyx_and_later_launches_agree() {
        for (name, created) in [("missing", false), ("empty", true), ("test-mode", true)] {
            let profile = Profile::new(name);
            if created {
                std::fs::create_dir_all(&profile.0).unwrap();
            }
            if name == "test-mode" {
                std::fs::write(profile.0.join("playlist-actions-1.jsonl"), "").unwrap();
            }
            assert!(resolve(&profile.0), "{name}");
            std::fs::write(profile.0.join("settings.json"), "{}").unwrap();
            assert!(resolve(&profile.0), "{name}: the second launch");
        }
    }

    #[test]
    fn a_profile_used_before_this_version_keeps_codevalanche() {
        for left in ["settings.json", "logs", ".creator-workspaces"] {
            let profile = Profile::new(left.trim_start_matches('.'));
            std::fs::create_dir_all(&profile.0).unwrap();
            std::fs::write(profile.0.join(left), "").unwrap();
            assert!(!resolve(&profile.0), "{left}");
            assert!(!marker_path(&profile.0).exists(), "an old profile is never marked");
        }
    }

    #[test]
    fn a_profile_that_cannot_keep_the_answer_stays_on_the_old_default() {
        let profile = Profile::new("blocked");
        std::fs::write(&profile.0, "a file where the folder should be").unwrap();
        assert!(!resolve(&profile.0));
        let _ = std::fs::remove_file(&profile.0);
    }
}
