#![expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors."
)]
//! An agent asked for the windows of "notepad" and got an empty list while
//! Notepad was open: the filter only knew the opaque `app-…` ids. The app's
//! name is accepted too.

use codevalanche_computer_use_host::{
    BackendObservation, ComputerUseBackend, ComputerUseGrantStore, ComputerUseHost,
};
use codevalanche_computer_use_protocol::{
    Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ControlTier, Rect, Target,
};

struct Desktop(Vec<Application>);

fn app(id: &str, name: &str, windows: &[&str]) -> Application {
    Application {
        id: id.to_owned(),
        identity: ApplicationIdentity {
            canonical_id: format!("windows-executable:{name}"),
            digest: "sha256:00".to_owned(),
        },
        display_name: name.to_owned(),
        is_running: true,
        windows: windows
            .iter()
            .map(|window| Target {
                id: (*window).to_owned(),
                app_id: id.to_owned(),
                title: None,
                bounds: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 100.0,
                    height: 100.0,
                },
                scale_factor: 1.0,
                control_tier: ControlTier::Full,
            })
            .collect(),
    }
}

impl ComputerUseBackend for Desktop {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        Err(unused())
    }
    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        Ok(self.0.clone())
    }
    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(self
            .0
            .iter()
            .filter(|app| app_id.is_none_or(|id| id == app.id))
            .flat_map(|app| app.windows.clone())
            .collect())
    }
    fn launch_app(&mut self, _: &str) -> Result<(), ComputerUseError> {
        Err(unused())
    }
    fn observe(&mut self, _: &Target) -> Result<BackendObservation, ComputerUseError> {
        Err(unused())
    }
    fn act(&mut self, _: &Target, _: &ComputerUseAction) -> Result<(), ComputerUseError> {
        Err(unused())
    }
    fn release_inputs(&mut self) {}
}

fn unused() -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::Unavailable, "unused", false)
}

fn ids(windows: Vec<Target>) -> Vec<String> {
    windows.into_iter().map(|window| window.id).collect()
}

#[test]
fn windows_are_found_by_the_app_name_as_well_as_its_id() {
    let mut host = ComputerUseHost::new(
        Desktop(vec![
            app("app-1", "Notepad.exe", &["window-1", "window-2"]),
            app("app-2", "chrome.exe", &["window-3"]),
            app("app-3", "notepad++.exe", &["window-4"]),
        ]),
        ComputerUseGrantStore::empty(std::path::PathBuf::new()),
    );
    assert_eq!(
        ids(host.list_windows(Some("app-1")).unwrap()),
        ["window-1", "window-2"]
    );
    for name in ["notepad", "Notepad", "NOTEPAD.EXE", " notepad.exe "] {
        assert_eq!(
            ids(host.list_windows(Some(name)).unwrap()),
            ["window-1", "window-2"],
            "{name}"
        );
    }
    assert_eq!(ids(host.list_windows(Some("Chrome")).unwrap()), ["window-3"]);
    assert!(host.list_windows(Some("note")).unwrap().is_empty());
    assert!(host.list_windows(Some("app-9")).unwrap().is_empty());
    assert_eq!(host.list_windows(None).unwrap().len(), 4);
}

#[test]
fn an_app_id_with_no_windows_stays_empty_even_if_a_name_matches_it() {
    let mut host = ComputerUseHost::new(
        Desktop(vec![
            app("notepad", "Something.exe", &[]),
            app("app-2", "Notepad.exe", &["window-1"]),
        ]),
        ComputerUseGrantStore::empty(std::path::PathBuf::new()),
    );
    assert!(host.list_windows(Some("notepad")).unwrap().is_empty());
}
