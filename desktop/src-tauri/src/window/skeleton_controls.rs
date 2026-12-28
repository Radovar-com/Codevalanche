//! Caption-only access for the shell's exact first-paint document.
use tauri::{Manager, Runtime, WebviewWindow};

pub const INITIALIZATION_SCRIPT: &str = include_str!("../../shell-assets/studio-skeleton-controls.js");

pub fn initialization_script() -> String {
    INITIALIZATION_SCRIPT.replace("__RENDERER_DRAWS_CONTROLS__", if super::controls::titlebar_plan(std::env::consts::OS).renderer_draws_controls { "true" } else { "false" })
}

fn is_skeleton_caption_caller(label: &str, url: &tauri::Url) -> bool {
    label == crate::MAIN_STUDIO_LABEL
        && super::is_shell_document(super::STUDIO_SKELETON_DOCUMENT, url)
}

pub(super) fn authorize_window_caption<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| crate::host_bridge::UNAUTHORIZED)?;
    if is_skeleton_caption_caller(window.label(), &url) { return Ok(()) }
    let state = window.try_state::<crate::commands::ShellState>().ok_or(crate::host_bridge::UNAUTHORIZED)?;
    crate::host_bridge::authorize_studio_caller(window, &state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regression_window_skeleton_caption_accepts_only_the_exact_main_first_document() {
        let url = super::super::shell_document_url(super::super::STUDIO_SKELETON_DOCUMENT).unwrap();
        assert!(is_skeleton_caption_caller(crate::MAIN_STUDIO_LABEL, &url));
        assert!(!is_skeleton_caption_caller("user-browser-child", &url));
        for suffix in ["?x=1", "#fragment"] {
            assert!(!is_skeleton_caption_caller(crate::MAIN_STUDIO_LABEL, &tauri::Url::parse(&format!("{url}{suffix}")).unwrap()));
        }
        let fatal = super::super::shell_document_url(super::super::STUDIO_FATAL_DOCUMENT).unwrap();
        assert!(!is_skeleton_caption_caller(crate::MAIN_STUDIO_LABEL, &fatal));
        for untrusted in ["https://example.test/studio-skeleton.html", "http://tauri.localhost:9/studio-skeleton.html", "http://tauri.localhost/other.html"] {
            assert!(!is_skeleton_caption_caller(crate::MAIN_STUDIO_LABEL, &tauri::Url::parse(untrusted).unwrap()));
        }
    }

    #[test]
    fn regression_window_skeleton_caption_script_is_its_own_statement() {
        // 27 Nov 2026, installed 1.1.76.1: "Uncaught TypeError: (intermediate value)… is not a function" on
        // every load outside probe mode. The bridge ended with "})()" and this script began with "(", so the
        // two were read as one call and this script never ran: the skeleton's caption buttons were dead.
        let script = initialization_script();
        let first_code = script
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with("//"))
            .expect("the script has code");
        assert!(first_code.starts_with(';'), "the script must begin with a semicolon, found: {first_code}");
        assert!(script.trim_end().ends_with(';'), "and end with one, for whatever is injected after it");
    }

    #[test]
    fn regression_window_skeleton_caption_script_has_no_unresolved_native_placeholder() {
        let script = initialization_script();
        assert!(!script.contains("__RENDERER_DRAWS_CONTROLS__"));
        assert!(script.contains("window_minimize") && script.contains("window_toggle_maximize") && script.contains("window_close"));
    }

    #[test]
    fn regression_window_skeleton_caption_capability_keeps_desktop_host_remote_only() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../../capabilities/studio-skeleton-controls.json")).unwrap();
        assert_eq!(capability["local"], true);
        assert_eq!(capability["windows"], serde_json::json!([crate::MAIN_STUDIO_LABEL]));
        assert_eq!(capability["webviews"], serde_json::json!([crate::MAIN_STUDIO_LABEL]));
        assert_eq!(capability["permissions"], serde_json::json!(["studio-skeleton-controls", "core:window:allow-start-dragging"]));
        let main: serde_json::Value = serde_json::from_str(include_str!("../../capabilities/main.json")).unwrap();
        assert_eq!(main["local"], false);
        let permission = include_str!("../../permissions/studio-skeleton-controls.toml");
        assert!(permission.contains("commands.allow = [\"window_close\", \"window_minimize\", \"window_toggle_maximize\"]"));
        assert!(!permission.contains("desktop-host"));
    }
}
