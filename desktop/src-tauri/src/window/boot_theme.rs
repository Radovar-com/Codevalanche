//! Light or dark for the boot frame, when the person chose one in Appearance.
//!
//! The boot frame and the native background follow the system's theme. Someone who
//! keeps the app dark on a light system saw a white window at every start, until
//! Studio painted its own colours. The choice is already on disk: Studio's saved
//! interface state holds the appearance preference.

use std::path::Path;
use tauri::Theme;

const APPEARANCE_KEY: &str = "codevalanche-appearance-v1";

/// `None`: the system's theme, or a choice that cannot be read.
pub fn chosen(user_data_path: &Path) -> Option<Theme> {
    let environment = std::env::vars().collect();
    let state = crate::sidecar::resolve_workspace_storage_root(user_data_path, &environment)
        .join(".creator-private")
        .join("studio-ui-state.json");
    chosen_in(&std::fs::read_to_string(state).ok()?)
}

fn chosen_in(state: &str) -> Option<Theme> {
    let state: serde_json::Value = serde_json::from_str(state).ok()?;
    let appearance: serde_json::Value = serde_json::from_str(state["rendererPreferences"][APPEARANCE_KEY].as_str()?).ok()?;
    match appearance["preference"].as_str()? {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_boot_frame_takes_the_theme_the_person_chose_and_nothing_else() {
        let state = |appearance: &str| serde_json::json!({"rendererPreferences": {APPEARANCE_KEY: appearance}}).to_string();
        assert_eq!(chosen_in(&state(r#"{"preference":"dark"}"#)), Some(Theme::Dark));
        assert_eq!(chosen_in(&state(r#"{"preference":"light"}"#)), Some(Theme::Light));
        for other in [r#"{"preference":"system"}"#, "{}", "dark", ""] {
            assert_eq!(chosen_in(&state(other)), None, "{other}");
        }
        assert_eq!(chosen_in("{}"), None);
        assert_eq!(chosen_in("not json"), None);
    }

    #[test]
    fn a_new_profile_has_no_choice() {
        assert_eq!(chosen(tempfile::tempdir().unwrap().path()), None);
    }
}
