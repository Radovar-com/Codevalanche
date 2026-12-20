//! The llama credential leaves this host only for the process it spawned.
use super::*;
use codevalanche_loopback_http::port_owner::Ownership;

/// A program that took the port in the gap between the host picking it and the
/// engine binding it: the spawned pid (here: this very process, standing for
/// "someone else" relative to a different pid) does not hold it.
#[test]
fn a_program_holding_the_port_is_never_the_spawned_engine() {
    const CHILD: &str = "CV_PORT_TEST_WAIT_FOR_STDIN";
    if std::env::var_os(CHILD).is_some() {
        let _ = std::io::stdin().read_line(&mut String::new());
        return;
    }
    let impostor = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = impostor.local_addr().unwrap().port();
    // A real, different process (a bare pid+1 can be one of this process's own threads).
    // Use this test binary on every OS. Closing the pipe releases the child
    // even if an assertion fails, and Windows does not need a Unix sleep.exe.
    let mut other = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "backing_port_tests::a_program_holding_the_port_is_never_the_spawned_engine"])
        .env(CHILD, "1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .expect("a second process");
    let spawned_pid = other.id();
    assert_eq!(backing_port_ownership(spawned_pid, port, Some("Bearer synthetic-credential")), Ownership::Foreign);
    // The holder itself is the engine: the credential may go.
    assert_eq!(backing_port_ownership(std::process::id(), port, Some("Bearer synthetic-credential")), Ownership::Owned);
    drop(impostor);
    // Nothing listening yet is "not ready", never a send.
    assert_eq!(backing_port_ownership(spawned_pid, port, Some("Bearer synthetic-credential")), Ownership::NotListening);
    assert!(other.wait().unwrap().success());
}

/// An engine without a credential sends no secret, so there is nothing to gate
/// (the fake engine of the test harnesses).
#[test]
fn an_engine_without_a_credential_is_not_gated() {
    assert_eq!(backing_port_ownership(1, 1, None), Ownership::Owned);
}
