use super::*;
use std::{io::{Read,Write},sync::atomic::AtomicBool,time::{Duration,Instant}};

fn fixture(mode:&str)->Command {
    let mut command=Command::new(std::env::current_exe().unwrap());
    command.args(["--ignored","--exact","bounded_exchange::tests::probe_fixture","--nocapture"])
        .env("FN2_NATIVE_PROBE_FIXTURE",mode);
    command
}

#[test]
fn supervised_input_and_both_output_pipes_are_available_without_argv_secrets() {
    let mut command=fixture("echo");
    let output=run_with_input(&mut command,b"test-token",Duration::from_secs(3),8192,&AtomicBool::new(false)).unwrap();
    assert!(output.success);
    assert!(String::from_utf8_lossy(&output.stdout).contains("stdin-length:10"));
    assert!(String::from_utf8_lossy(&output.stderr).contains("status-on-stderr"));
}

#[test]
fn silent_child_is_killed_at_the_whole_exchange_deadline() {
    let mut command=fixture("silent");
    let start=Instant::now();
    assert_eq!(run_with_input(&mut command,&[],Duration::from_millis(150),8192,&AtomicBool::new(false)).unwrap_err(),ProbeError::TimedOut);
    assert!(start.elapsed()<Duration::from_secs(3));
}

#[test]
fn combined_pipe_budget_and_pre_cancel_are_enforced() {
    let mut command=fixture("echo");
    assert_eq!(run_with_input(&mut command,b"token",Duration::from_secs(3),4,&AtomicBool::new(false)).unwrap_err(),ProbeError::OutputLimit);
    let mut command=fixture("echo");
    assert_eq!(run_with_input(&mut command,b"token",Duration::from_secs(3),8192,&AtomicBool::new(true)).unwrap_err(),ProbeError::Cancelled);
}

#[test]
#[ignore = "Subprocess fixture: executed by the owning native process tests"]
fn probe_fixture() {
    match std::env::var("FN2_NATIVE_PROBE_FIXTURE").as_deref() {
        Ok("echo")=>{
            let mut input=Vec::new(); std::io::stdin().read_to_end(&mut input).unwrap();
            writeln!(std::io::stdout(),"stdin-length:{}",input.len()).unwrap();
            writeln!(std::io::stderr(),"status-on-stderr").unwrap();
        },
        Ok("silent")=>std::thread::sleep(Duration::from_secs(30)),
        _=>panic!("Fixture requires its isolated parent"),
    }
}
