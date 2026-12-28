// Replays tests/fixtures/fn7-l7c/owned-login-node.json: the frozen
// answers of Node's owned login control and writer registry with fake children. Each case retains one writer under one
// environment and asks the registry to stop or wait for the writers of another; the
// answer and whether the writer was asked to end must be Node's. A writer that obeys
// is a real child that ends when asked, one that ignores never closes, one that is
// closed has already ended. The children here only sleep.
use super::*;
use serde_json::Value;

const FIXTURE: &str = include_str!("../fixtures/fn7-l7c/owned-login-node.json");

fn scoped(env: &Value, tag: &str) -> std::collections::BTreeMap<String, String> {
    env.as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| {
            let v = v.as_str().unwrap();
            let moved = if v.trim().is_empty() {
                v.to_owned()
            } else if let Some(at) = v.find('/').filter(|at| v[..*at].trim().is_empty()) {
                format!("{}{tag}{}", &v[..at], &v[at..])
            } else if let Some(rest) = v.strip_prefix("rel/") {
                format!("rel{tag}/{rest}")
            } else {
                v.to_owned()
            };
            (k.clone(), moved)
        })
        .collect()
}

/// A writer that is never asked to end, or that does not listen, answers only after this.
const REFUSED: Duration = Duration::from_millis(50);

#[test]
fn every_recorded_stop_and_wait_answers_as_node_did() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (cases, results) = (fixture["cases"].as_array().unwrap(), fixture["results"].as_array().unwrap());
    assert_eq!((cases.len(), results.len()), (36, 36));
    for (index, (case, recorded)) in cases.iter().zip(results).enumerate() {
        // A home of its own per case, so a writer that never closed is not met by a later one.
        let tag = format!("/l7c-replay/case{index}");
        let source = Source::parse(case["source"].as_str().unwrap()).unwrap();
        let (spy, stop) = (case["spy"].as_str().unwrap(), case["op"] == "stop");
        let mut streams = None;
        let (control, close) = if spy == "obeys" {
            let (control, held) = OwnedLoginControl::spawn(Command::new("sh").args(["-c", "sleep 30"])).unwrap();
            streams = Some(held);
            (control, None)
        } else {
            let (control, close) = OwnedLoginControl::manual();
            (control, Some(close))
        };
        if spy == "closed" {
            close.as_ref().unwrap()(Some(0));
        }
        retain(source, &scoped(&case["a"], &tag), &control);
        let limit = if stop && spy == "obeys" { CLOSE_TIMEOUT } else { REFUSED };
        let value = barrier(source, &scoped(&case["b"], &tag), stop, limit);
        assert_eq!(serde_json::json!({"value": value, "asked": control.stop_requested()}), *recorded, "case {index}: {case}");
        // No writer outlives its case.
        match close {
            Some(close) => close(None),
            None => assert!(control.stop_owned(CLOSE_TIMEOUT)),
        }
        drop(streams);
    }
}

/// The recorded codes of a child that closed twice: the first one stands. Node's fractional and
/// non-numeric codes have no counterpart in an exit status.
#[test]
fn the_first_exit_code_stands_as_node_recorded_it() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for (index, given) in [(0, Some(0)), (1, Some(3)), (2, None)] {
        let (control, close) = OwnedLoginControl::manual();
        close(given);
        close(Some(9));
        assert_eq!(serde_json::json!(control.closed().unwrap()), fixture["exitCodes"][index]);
    }
}
