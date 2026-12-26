//! The helper's loop sleeps while its CLI is quiet and sees its end at once.
use super::*;
use std::time::Instant;

fn watch(cli: &Child, wake: &Arc<Wake>) -> io::Result<thread::JoinHandle<()>> {
    let wake = wake.clone();
    codevalanche_platform::child_exit::on_exit(cli, move || notify_wake(&wake))
}

/// A CLI that writes nothing and ends by itself after about two seconds.
fn quiet_cli() -> Child {
    let mut command = if cfg!(windows) { Command::new("ping") } else { Command::new("sleep") };
    command.args(if cfg!(windows) { &["-n", "3", "127.0.0.1"][..] } else { &["2"][..] });
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
}

/// Each idle agent cost about 4% of a core: its helper asked 20 times a
/// second whether the CLI had exited.
#[test]
fn a_quiet_cli_is_not_asked_whether_it_exited_and_its_exit_is_seen_at_once() {
    let (mut cli, wake) = (quiet_cli(), Arc::new(Wake::default()));
    let (started, mut passes) = (Instant::now(), 0);
    let status = until_the_cli_exits(&mut cli, &wake, |_| {
        passes += 1;
        Ok(false)
    })
    .unwrap();
    assert!(status.success());
    assert!(started.elapsed() < QUIET, "the exit waited for the safety net");
    assert!(passes <= 3, "{passes} passes while the CLI was quiet");
}

#[test]
fn a_cli_that_exited_before_the_watch_began_still_wakes_the_loop() {
    let (mut cli, wake) = (quiet_cli(), Arc::new(Wake::default()));
    cli.kill().unwrap();
    cli.wait().unwrap();
    watch(&cli, &wake).unwrap().join().unwrap();
    assert!(*wake.0.lock().unwrap(), "the watch ended without a wake");
}

/// Ending the CLI (Stop, or an owner that is gone) is a request like any
/// other: the loop sleeps until the request, then until the exit.
#[test]
fn a_cli_ended_on_request_is_seen_at_once_and_its_watch_ends() {
    let (mut cli, wake) = (quiet_cli(), Arc::new(Wake::default()));
    let watch = watch(&cli, &wake).unwrap();
    let (started, mut passes) = (Instant::now(), 0);
    until_the_cli_exits(&mut cli, &wake, |cli| {
        passes += 1;
        if passes == 1 {
            end_cli(cli);
        }
        Ok(false)
    })
    .unwrap();
    watch.join().unwrap();
    assert!(started.elapsed() < QUIET, "the exit waited for the safety net");
    assert!(passes <= 3, "{passes} passes");
}
