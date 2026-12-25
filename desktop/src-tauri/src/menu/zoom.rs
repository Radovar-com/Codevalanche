//! The Studio window's zoom: its stops, the menu state that holds it, and the
//! file that brings it back at the next launch.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

use super::{MenuState, ShellAction};
use crate::MAIN_STUDIO_LABEL;

/// The stops a browser's zoom moves through. One key press or one notch of
/// Ctrl+wheel is one stop, so 100% is always reached again exactly.
const ZOOM_LEVELS: &[f64] = &[
    0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
];

#[derive(Debug)]
pub(super) struct ZoomState {
    factor: f64,
    /// `<profile>/appearance/window-zoom.json`, once the profile is known.
    file: Option<PathBuf>,
}

impl ZoomState {
    /// Take a new factor and remember it; `false` when it is the current one.
    fn change_to(&mut self, next: f64) -> bool {
        if next == self.factor {
            return false;
        }
        self.factor = next;
        if let Some(file) = &self.file {
            if let Err(error) = codevalanche_fs_journal::atomic::replace_file(file, next.to_string().as_bytes()) {
                crate::logging::warn("window zoom will not be remembered", Some(serde_json::json!({ "error": error.to_string() })));
            }
        }
        true
    }
}

impl Default for MenuState {
    fn default() -> Self {
        Self {
            zoom: Mutex::new(ZoomState { factor: 1.0, file: None }),
        }
    }
}

impl MenuState {
    /// Apply a step and return the new factor, clamped.
    pub fn step_zoom(&self, action: ShellAction) -> f64 {
        let Ok(mut zoom) = self.zoom.lock() else {
            return 1.0;
        };
        let current = zoom.factor;
        let next = match action {
            ShellAction::ZoomIn => ZOOM_LEVELS.iter().copied().find(|level| *level > current),
            ShellAction::ZoomOut => ZOOM_LEVELS.iter().rev().copied().find(|level| *level < current),
            _ => Some(1.0),
        }
        .unwrap_or(current);
        zoom.change_to(next);
        next
    }

    /// The stop nearest to `factor`, when it is not the one already in use.
    fn follow_zoom(&self, factor: f64) -> Option<f64> {
        let nearest = ZOOM_LEVELS.iter().copied().min_by(|a, b| (a - factor).abs().total_cmp(&(b - factor).abs()))?;
        self.zoom.lock().ok()?.change_to(nearest).then_some(nearest)
    }

    /// The zoom the last session ended with, remembered from here on. A missing
    /// or damaged file, or a number that is not one of the stops, is 100%.
    fn restore_zoom(&self, user_data_path: &Path) -> f64 {
        let file = user_data_path.join("appearance").join("window-zoom.json");
        let saved = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| text.trim().parse::<f64>().ok())
            .filter(|factor| ZOOM_LEVELS.contains(factor))
            .unwrap_or(1.0);
        if let Ok(mut zoom) = self.zoom.lock() {
            *zoom = ZoomState { factor: saved, file: Some(file) };
        }
        saved
    }
}

/// How many logical pixels one CSS pixel of the Studio page covers now.
pub fn studio_zoom<R: Runtime>(app: &AppHandle<R>) -> f64 {
    app.try_state::<MenuState>()
        .and_then(|state| state.zoom.lock().ok().map(|zoom| zoom.factor))
        .unwrap_or(1.0)
}

/// Puts a Studio window that is still hidden at the zoom the person left it at.
pub fn restore_studio_zoom<R: Runtime>(window: &WebviewWindow<R>, user_data_path: &Path) {
    if let Some(menu) = window.try_state::<MenuState>() {
        let _ = window.set_zoom(menu.restore_zoom(user_data_path));
    }
}

/// The person zoomed a site in the built-in browser (Ctrl+wheel, Ctrl+plus):
/// the whole window takes that zoom, and the site keeps it as part of the window.
#[cfg(target_os = "windows")]
pub fn follow_browser_tab_zoom<R: Runtime>(app: &AppHandle<R>, factor: f64) {
    let changed = app.try_state::<MenuState>().and_then(|state| state.follow_zoom(factor));
    if let (Some(factor), Some(studio)) = (changed, app.get_webview_window(MAIN_STUDIO_LABEL)) {
        let _ = studio.set_zoom(factor);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_moves_through_the_browser_stops_and_clamps() {
        let state = MenuState::default();
        assert_eq!(state.step_zoom(ShellAction::ZoomIn), 1.1);
        assert_eq!(state.step_zoom(ShellAction::ZoomIn), 1.25);
        assert_eq!(state.step_zoom(ShellAction::ZoomOut), 1.1);
        assert_eq!(state.step_zoom(ShellAction::ZoomOut), 1.0);
        assert_eq!(state.step_zoom(ShellAction::ZoomOut), 0.9);
        assert_eq!(state.step_zoom(ShellAction::ActualSize), 1.0);

        for _ in 0..40 {
            state.step_zoom(ShellAction::ZoomIn);
        }
        assert_eq!(state.step_zoom(ShellAction::ZoomIn), 5.0);
        for _ in 0..80 {
            state.step_zoom(ShellAction::ZoomOut);
        }
        assert_eq!(state.step_zoom(ShellAction::ZoomOut), 0.25);
    }

    #[test]
    fn the_window_takes_the_zoom_of_a_browser_tab_once() {
        let state = MenuState::default();
        assert_eq!(state.follow_zoom(1.0), None);
        assert_eq!(state.follow_zoom(1.100_000_023), Some(1.1));
        assert_eq!(state.follow_zoom(1.1), None);
        assert_eq!(state.step_zoom(ShellAction::ZoomIn), 1.25);
    }

    #[test]
    fn zoom_comes_back_at_the_next_launch_and_a_damaged_file_is_100_percent() {
        let profile = tempfile::tempdir().expect("profile");
        let first = MenuState::default();
        assert_eq!(first.restore_zoom(profile.path()), 1.0);
        first.step_zoom(ShellAction::ZoomIn);
        first.step_zoom(ShellAction::ZoomIn);

        let second = MenuState::default();
        assert_eq!(second.restore_zoom(profile.path()), 1.25);
        assert_eq!(second.step_zoom(ShellAction::ZoomOut), 1.1);
        second.step_zoom(ShellAction::ActualSize);
        assert_eq!(MenuState::default().restore_zoom(profile.path()), 1.0);

        let file = profile.path().join("appearance").join("window-zoom.json");
        for damaged in ["", "NaN", "inf", "40", "-1", "{}"] {
            std::fs::write(&file, damaged).expect("write");
            assert_eq!(MenuState::default().restore_zoom(profile.path()), 1.0, "{damaged}");
        }
    }
}
