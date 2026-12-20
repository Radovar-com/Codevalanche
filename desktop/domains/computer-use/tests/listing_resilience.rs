//! One window the app cannot read back (here a non-finite scale, which JSON
//! writes as null) is left out and journaled; the other windows still arrive.
mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use support::*;

#[derive(Default)]
struct Journal(Mutex<Vec<(String, BTreeMap<String, String>)>>);
impl RunJournal for Journal {
    fn record(&self, _: &str, event: &str, fields: BTreeMap<String, String>) {
        self.0.lock().unwrap().push((event.into(), fields));
    }
}

struct OneBadWindow;
fn windows() -> Vec<Target> {
    let mut bad = target();
    bad.id = "bad-window".into();
    bad.scale_factor = f64::NAN;
    vec![target(), bad]
}
impl ComputerUseBackend for OneBadWindow {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        Backend {
            effects: Default::default(),
        }
        .capabilities()
    }
    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        let mut app = app();
        app.windows = windows();
        Ok(vec![app])
    }
    fn list_windows(&mut self, _: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(windows())
    }
    fn launch_app(&mut self, _: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }
    fn observe(&mut self, _: &Target) -> Result<BackendObservation, ComputerUseError> {
        Err(error(ComputerUseErrorCode::Unavailable, "unused"))
    }
    fn act(&mut self, _: &Target, _: &ComputerUseAction) -> Result<(), ComputerUseError> {
        Err(error(ComputerUseErrorCode::Unavailable, "unused"))
    }
    fn release_inputs(&mut self) {}
}

#[test]
fn an_unreadable_window_is_skipped_and_journaled_not_fatal() {
    let journal = Arc::new(Journal::default());
    let host = NativeHost::with_backend(|| {
        Ok(ComputerUseHost::new(
            OneBadWindow,
            ComputerUseGrantStore::empty(std::path::PathBuf::new()),
        ))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators {
            activity: None,
            journal: Some(journal.clone()),
        },
    );
    r.bind_run_workspace("run", "workspace").unwrap();

    let listed = r.request(envelope("run", ComputerUseRequest::ListWindows { app_id: None }));
    let ComputerUseResponse::Windows { windows } = listed.response else {
        panic!("windows expected: {:?}", listed.response);
    };
    assert_eq!(
        windows.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(),
        ["window"]
    );

    let apps = r.request(envelope("run", ComputerUseRequest::ListApps));
    let ComputerUseResponse::Apps { apps } = apps.response else {
        panic!("apps expected: {:?}", apps.response);
    };
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].windows.len(), 1);

    let skipped: Vec<_> = journal
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(event, _)| event == "computer_use_native_entries_skipped")
        .map(|(_, fields)| fields["count"].clone())
        .collect();
    assert_eq!(skipped, ["1", "1"]);
}

/// Settings > Computer use: the status answer carries a rule (timestamps) and
/// the open apps (window rectangles). Before the fix both failed to read back
/// inside the app and Settings said Computer Use was unavailable.
#[test]
fn settings_status_is_ok_with_rules_and_open_windows() {
    let f = fixture(true);
    f.runtime.upsert_denied_rule("editor").unwrap();
    let reply = f
        .runtime
        .handle("POST", serde_json::json!({"action": "status", "request": null}), true);
    assert_eq!(reply.status, 200);
    let body = reply.body;
    assert_eq!(body["ok"], true);
    assert_eq!(body["apps"][0]["windows"][0]["bounds"]["width"], 100.0);
    assert_eq!(body["rules"].as_array().unwrap().len(), 1);
    assert!(body["rules"][0]["approvedAtMs"].as_u64().unwrap() > 0);
}
