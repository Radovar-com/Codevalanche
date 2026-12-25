use super::*;
use std::sync::mpsc;

/// Looks again whenever the terminal prints, and at least every 50 ms.
fn wait_for_command(session: &PtySession, printed: &mpsc::Receiver<()>, running: bool) -> Vec<ProcessIdentity> {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        let command = session.running_command().expect("readable processes");
        if command.is_empty() != running {
            return command;
        }
        let _ = printed.recv_timeout(Duration::from_millis(50));
    }
    panic!("the command never got to running={running}");
}

#[test]
fn a_number_no_process_has_is_an_ended_process() {
    assert_eq!(process_created(u32::MAX - 3), Created::Ended);
    assert!(matches!(process_created(std::process::id()), Created::At(_)));
}

/// The processes alone tell two commands apart, with no line in between:
/// the second one may have been typed ahead of the Ctrl+C.
#[test]
fn the_forced_stop_kills_only_the_processes_the_ctrl_c_reached() {
    const COMMAND: &[u8] = b"ping -n 60 127.0.0.1\r";
    let env: Vec<_> = std::env::vars().filter(|(name, _)| !name.contains('=')).collect();
    let args = ["/d".to_owned(), "/k".to_owned()];
    let (print, printed) = mpsc::channel();
    let emit = Arc::new(move |_| {
        let _ = print.send(());
    });
    let session = spawn("s".into(), "cmd.exe", &args, None, 80, 25, &env, emit)
        .expect("a shell");

    assert!(session.write_bytes(COMMAND));
    let first = wait_for_command(&session, &printed, true);
    assert_eq!(session.running_command().as_ref(), Some(&first));
    assert!(session.interrupt());
    wait_for_command(&session, &printed, false);

    assert!(session.write_bytes(COMMAND));
    let second = wait_for_command(&session, &printed, true);
    assert_ne!(first, second);
    session.set_interrupted(Some(first));
    assert_eq!(session.terminate_foreground(), Some(0));
    // A plain Ctrl+C reached it instead.
    wait_for_command(&session, &printed, false);

    assert!(session.write_bytes(COMMAND));
    let third = wait_for_command(&session, &printed, true);
    session.set_interrupted(Some(third));
    assert!(session.terminate_foreground().is_some_and(|killed| killed >= 1));
    wait_for_command(&session, &printed, false);
    assert!(session.is_alive(), "the shell stays");
    session.close();
}

#[test]
fn containment_is_available_on_this_platform() {
    // Deliberately does NOT call establish_containment(): that would put
    // the TEST process into a kill-on-close job and closing the handle
    // would terminate the test runner. Creating the job proves the OS
    // support that establish_containment() depends on.
    let job = create_kill_on_close_job().expect("kill-on-close job must be creatable");
    // SAFETY: handle we just created and own; nothing has joined the job.
    unsafe { CloseHandle(job) };
}

#[test]
fn the_containment_flag_is_actually_set_in_the_limits() {
    // Pins the drill target: if the flag stops being set, this is the
    // cheapest thing that notices.
    let limits = kill_on_close_limits();
    assert_eq!(
        limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        "kill-on-job-close is the whole containment guarantee"
    );
}

#[test]
fn coord_conversion_preserves_console_dimensions() {
    let size = coord(120, 40);
    assert_eq!((size.X, size.Y), (120, 40));
}

fn pairs(entries: &[(&str, &str)]) -> Vec<(String, String)> {
    entries
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

fn decode_block(block: &[u16]) -> String {
    String::from_utf16(block).expect("blocks built here are valid UTF-16")
}

#[test]
fn the_empty_environment_builds_an_empty_block_not_an_inherit() {
    // Two NULs: a terminated block with zero entries. NEVER a NULL pointer
    // — a NULL lpEnvironment is a full inherit of the host's credentials.
    assert_eq!(build_environment_block(&[]), vec![0u16, 0u16]);
}

#[test]
fn the_block_carries_exactly_the_declared_pairs() {
    let block = build_environment_block(&pairs(&[("PATH", "C:\\bin"), ("B", "2")]));
    let decoded = decode_block(&block);
    assert_eq!(decoded, "B=2\0PATH=C:\\bin\0\0");
}

#[test]
fn the_block_is_sorted_case_insensitively_by_name() {
    // The environment-block contract: unsorted blocks make the child's
    // GetEnvironmentVariable lookups unreliable.
    let block = build_environment_block(&pairs(&[("b", "2"), ("A", "1"), ("C", "3")]));
    assert_eq!(decode_block(&block), "A=1\0b=2\0C=3\0\0");
}

#[test]
fn entries_no_block_can_represent_are_refused_not_mangled() {
    assert!(environment_entries_are_valid(&pairs(&[
        ("GOOD", "value"),
        ("ALSO_GOOD", "")
    ])));
    assert!(
        !environment_entries_are_valid(&pairs(&[("", "value")])),
        "an empty name is unparseable in a block"
    );
    assert!(
        !environment_entries_are_valid(&pairs(&[("BAD=NAME", "value")])),
        "a '=' inside a name makes the entry ambiguous"
    );
    assert!(
        !environment_entries_are_valid(&pairs(&[("NAME", "va\0lue")])),
        "an embedded NUL truncates the whole block"
    );
    assert!(
        !environment_entries_are_valid(&pairs(&[("NA\0ME", "value")])),
        "an embedded NUL in a name truncates the whole block"
    );
}

#[test]
fn spawn_refuses_a_malformed_environment_before_touching_the_os() {
    // The backstop inside spawn itself: no job, no pipe and no process may
    // exist by the time the refusal comes back.
    let sink: FrameSink = Arc::new(|_message| {});
    let result = spawn(
        "env-backstop".to_string(),
        "cmd.exe",
        &[],
        None,
        80,
        25,
        &pairs(&[("BAD=NAME", "value")]),
        sink,
    );
    assert_eq!(result.err(), Some(SpawnError::Spawn));
}
