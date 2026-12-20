//! Ports of tests/agents/codevalanche-durable-file-io-regression.test.mts
//! (the publication path the registry uses) and the registry's own durable
//! save on the production path.
mod b_support;

use std::{
    cell::Cell,
    io,
    path::Path,
    time::{Duration, Instant},
};

use codevalanche_phone_bridge::registry::durable::*;
use codevalanche_phone_bridge::registry::{
    create_empty_device_registry, enrol_device, load_device_registry, registry_to_json, save_device_registry, OsEntropy,
};
use serde_json::json;

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

fn sharing_violation() -> io::Error {
    if cfg!(windows) {
        io::Error::from_raw_os_error(32)
    } else {
        io::Error::from(io::ErrorKind::PermissionDenied)
    }
}

#[test]
fn read_for_update_distinguishes_genuine_absence_from_uncertainty() {
    let dir = b_support::temp_dir("read");
    assert_eq!(read_file_for_update(&dir.path().join("missing.json")).unwrap(), None);
    assert_eq!(read_file_for_update(&dir.path().join("missing").join("deeper.json")).unwrap(), None);
    std::fs::write(dir.path().join("present.json"), "OLD").unwrap();
    assert_eq!(read_file_for_update(&dir.path().join("present.json")).unwrap().as_deref(), Some("OLD"));
    // A directory is not "absent": the uncertainty stays an error.
    assert!(read_file_for_update(dir.path()).is_err());
}

#[test]
fn nontransient_rename_failure_is_not_retried_and_preserves_the_original_error() {
    let attempts = Cell::new(0);
    let rename = |_: &Path, _: &Path| -> io::Result<()> {
        attempts.set(attempts.get() + 1);
        Err(io::Error::new(io::ErrorKind::CrossesDevices, "cross-device"))
    };
    let error = rename_with_transient_retry(Path::new("source"), Path::new("target"), DEFAULT_RENAME_BUDGET, &rename).unwrap_err();
    assert_eq!(error.to_string(), "cross-device");
    assert_eq!(attempts.get(), 1);
}

#[test]
fn persistent_contention_has_a_bounded_budget_and_cleans_only_its_own_temp() {
    let dir = b_support::temp_dir("budget");
    let target = dir.path().join("state.json");
    std::fs::write(&target, "OLD").unwrap();
    let rename = |_: &Path, _: &Path| -> io::Result<()> { Err(sharing_violation()) };
    let started = Instant::now();
    let options = DurableWriteOptions { budget: Duration::from_millis(50), rename: Some(&rename) };
    assert!(write_file_atomic_durable_with(&target, b"NEW", &options).is_err());
    assert!(started.elapsed() < Duration::from_secs(2), "bounded retry never waits indefinitely");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "OLD");
    assert_eq!(entries(dir.path()), ["state.json"]);
}

#[test]
fn general_state_writes_retry_windows_contention_past_100ms_and_preserve_bytes_on_posix_refusal() {
    let dir = b_support::temp_dir("retry");
    let target = dir.path().join("state.json");
    std::fs::write(&target, "OLD").unwrap();
    let attempts = Cell::new(0);
    let started = Instant::now();
    let rename = |from: &Path, to: &Path| -> io::Result<()> {
        attempts.set(attempts.get() + 1);
        if started.elapsed() < Duration::from_millis(180) {
            return Err(sharing_violation());
        }
        std::fs::rename(from, to)
    };
    let outcome = write_file_atomic_durable_with(&target, b"COMPLETE-NEW-BYTES", &DurableWriteOptions { rename: Some(&rename), ..Default::default() });
    if cfg!(windows) {
        outcome.unwrap();
        assert!(attempts.get() > 1, "contention reached {} rename attempts", attempts.get());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "COMPLETE-NEW-BYTES");
    } else {
        assert!(outcome.is_err());
        assert_eq!(attempts.get(), 1);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "OLD");
    }
    assert_eq!(entries(dir.path()), ["state.json"]);
}

#[test]
fn general_persistent_sharing_contention_stops_at_its_default_deadline_with_old_bytes_and_no_staging_residue() {
    let dir = b_support::temp_dir("deadline");
    let target = dir.path().join("state.json");
    std::fs::write(&target, "OLD").unwrap();
    let rename = |_: &Path, _: &Path| -> io::Result<()> { Err(sharing_violation()) };
    let started = Instant::now();
    assert!(write_file_atomic_durable_with(&target, b"NEW", &DurableWriteOptions { rename: Some(&rename), ..Default::default() }).is_err());
    assert!(started.elapsed() < Duration::from_millis(1500), "the default retry deadline remains bounded");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "OLD");
    assert_eq!(entries(dir.path()), ["state.json"]);
}

#[test]
fn a_publication_creates_its_folder_and_replaces_the_whole_file() {
    let dir = b_support::temp_dir("publish");
    let target = dir.path().join("profile").join("devices.json");
    write_file_atomic_durable(&target, b"FIRST").unwrap();
    write_file_atomic_durable(&target, b"SECOND").unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "SECOND");
    assert_eq!(entries(target.parent().unwrap()), ["devices.json"]);
}

#[test]
fn the_registry_save_round_trips_through_the_production_writer() {
    let dir = b_support::temp_dir("registry");
    let path = dir.path().join("devices.json");
    let enrolment = enrol_device(&create_empty_device_registry(), Some(&json!("Pixel")), None, None, 7, &OsEntropy);
    save_device_registry(&path, &enrolment.registry).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), registry_to_json(&enrolment.registry));
    assert_eq!(load_device_registry(&path), enrolment.registry);
    assert_eq!(entries(dir.path()), ["devices.json"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600, "owner-only");
    }
}
