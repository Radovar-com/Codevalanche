#![expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
use super::*;

#[test]
fn unavailable_os_entropy_refuses_admission_and_id_allocation() {
    let mut host = ComputerUseHost::new(
        UnavailableBackend::new(),
        ComputerUseGrantStore::empty(PathBuf::from("synthetic-unused-rules.json")),
    );
    host.host_epoch = None;
    let error = host
        .begin_session("run", "turn", "app", "window", "grant")
        .unwrap_err();
    assert_eq!(error.code, ComputerUseErrorCode::Unavailable);
    assert_eq!(
        error.message,
        "Computer Use could not establish a fresh host identity."
    );
    assert!(host.sessions.is_empty());
    assert!(host.mint_id("session").is_err());
    assert_eq!(host.next_id, 1);
}
