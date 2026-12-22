//! Result and telemetry pairs commit together (tests for `claude.rs`).
use super::*;
use std::sync::Mutex;

struct Writer {
    records: Mutex<Vec<Value>>,
    prefix: usize,
    fail: bool,
}

impl ActorEventSink for Writer {
    fn commit(&self, event: Value) -> crate::AgentResult<()> {
        self.records.lock().unwrap().push(event);
        Ok(())
    }
    fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> crate::AgentResult<()> {
        assert_eq!(events.len(), 2);
        self.records.lock().unwrap().extend(events.into_iter().take(self.prefix));
        durable(self.prefix);
        if self.fail {
            return Err("writer_failed".to_owned().into());
        }
        Ok(())
    }
    fn result(&self, _: ActorResult) -> crate::AgentResult<()> {
        unreachable!()
    }
}

fn pair() -> Value {
    json!({"events":[
        {"type":"evidence","kind":"stream_json","content":{"type":"result"}},
        {"type":"evidence","kind":"artifact","content":{"format":codevalanche_claude_adapter::usage_rows::RUN_TELEMETRY_FORMAT}}
    ]})
}

#[test]
fn final_drain_skips_every_confirmed_record_even_on_a_failed_batch() {
    let snapshot = pair();
    for (prefix, fail) in [(0, true), (1, true), (2, true), (1, false)] {
        let mut writer = Writer { records: Mutex::default(), prefix, fail };
        let mut emitted = 0;
        assert!(commit_events(&snapshot, &mut emitted, &writer).is_err());
        assert_eq!(emitted, prefix);
        writer.fail = false;
        writer.prefix = 2;
        commit_events(&snapshot, &mut emitted, &writer).unwrap();
        assert_eq!(emitted, 2);
        assert_eq!(*writer.records.lock().unwrap(), *snapshot["events"].as_array().unwrap());
    }
}

#[test]
fn result_never_waits_for_missing_telemetry_or_groups_across_a_control() {
    let snapshot = pair();
    let result = &snapshot["events"][0];
    let telemetry = &snapshot["events"][1];
    let writer = Writer { records: Mutex::default(), prefix: 0, fail: true };
    let mut emitted = 0;
    commit_events(&json!({"events":[result]}), &mut emitted, &writer).unwrap();
    assert_eq!(emitted, 1);
    commit_events(&snapshot, &mut emitted, &writer).unwrap();
    assert_eq!(emitted, 2);
    let control = json!({"kind":"native_request"});
    let split = json!({"events":[result, control, telemetry]});
    commit_events(&split, &mut 0, &writer).unwrap();
    assert_eq!(
        json!(*writer.records.lock().unwrap()),
        json!([result, telemetry, result, control, telemetry])
    );
}
