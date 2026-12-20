use super::{fail, start_effect_heartbeat, AgentResult};
use std::{sync::mpsc, time::Duration};

#[test]
fn one_signal_stops_and_joins_the_effect_heartbeat() {
    let wait = Duration::from_secs(5);
    let (started, ready) = mpsc::sync_channel(1);
    let finish = start_effect_heartbeat(move || {
        started.send(()).unwrap();
        Ok(|| Ok(()))
    });
    ready.recv_timeout(wait).unwrap();

    let (finished, result) = mpsc::sync_channel(1);
    let stopper = std::thread::spawn(move || {
        finished.send(finish()).unwrap();
    });
    assert!(result.recv_timeout(wait).unwrap().unwrap().is_ok());
    stopper.join().unwrap();
}

#[test]
fn stopping_the_effect_heartbeat_keeps_its_preparation_error() {
    let finish = start_effect_heartbeat(|| -> AgentResult<fn() -> AgentResult<()>> {
        Err(fail("fixture_heartbeat_preparation_failed"))
    });

    let error = finish().unwrap().unwrap_err();
    assert_eq!(error.code, "fixture_heartbeat_preparation_failed");
}
