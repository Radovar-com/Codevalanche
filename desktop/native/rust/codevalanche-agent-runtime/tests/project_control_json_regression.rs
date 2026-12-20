use codevalanche_projects_lead::journal::{ControlAppend, ControlJournal, ControlStore};
use serde_json::{json, Map, Value};
use std::{
    cell::RefCell,
    error::Error,
    panic::{self, AssertUnwindSafe},
};

#[derive(Default)]
struct InMemoryControlStore {
    events: RefCell<Vec<Value>>,
}

impl ControlStore for InMemoryControlStore {
    fn list(&self, _stream_id: &str) -> Result<Vec<Value>, String> {
        Ok(self.events.borrow().clone())
    }

    fn append(&self, event: &Value) -> Result<Value, String> {
        self.events.borrow_mut().push(event.clone());
        Ok(event.clone())
    }
}

fn creation(data: Map<String, Value>) -> ControlAppend {
    ControlAppend {
        operation_id: "create-fixture".into(),
        expected_revision: 0,
        expected_controller_term: 0,
        controller_term: None,
        data,
        lease_grant: None,
    }
}

#[test]
fn project_control_refuses_an_unrepresentable_number_before_append() -> Result<(), Box<dyn Error>> {
    const NOW: &str = "2026-11-30T08:00:00.000Z";
    const VALID_HASH: &str = "7cc13ab0aa1e199c2f8ec15bb8acbe77c082a649d0243f51c68f8338d742df90";
    let scope = json!({
        "tenantId": "tenant-fixture",
        "principalId": "principal-fixture",
        "projectId": "project-fixture",
    });

    let valid_store = InMemoryControlStore::default();
    let valid = serde_json::from_str(r#"{"z":7,"a":true}"#)?;
    let receipt = ControlJournal::new(&valid_store, &scope)?.append(&creation(valid), NOW)?;
    assert_eq!(receipt["requestHash"], VALID_HASH);
    assert_eq!(valid_store.events.borrow().len(), 1);
    assert_eq!(
        valid_store.events.borrow()[0]["payload"]["requestHash"],
        VALID_HASH,
    );

    let invalid: Map<String, Value> = serde_json::from_str(r#"{"limits":[1e400]}"#)?;
    let huge = &invalid["limits"][0];
    if !huge.is_number() || huge.as_f64().is_some() {
        return Err(
            "fixture requires serde_json arbitrary_precision and an out-of-range number".into(),
        );
    }
    let invalid_store = InMemoryControlStore::default();
    let journal = ControlJournal::new(&invalid_store, &scope)?;
    let request = creation(invalid);

    // This test target has one case. Suppress the caught panic's backtrace only
    // for the call so the exact libtest verifier reads the final assertion.
    let hook = panic::take_hook();
    panic::set_hook(Box::new(|_| {}));
    let result = panic::catch_unwind(AssertUnwindSafe(|| journal.append(&request, NOW)));
    panic::set_hook(hook);

    if let Err(payload) = &result {
        let message = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str));
        if message != Some("JSON number") {
            return Err("unexpected panic from ControlJournal::append".into());
        }
    }

    assert_eq!(
        result.ok(),
        Some(Err("project_control_data_not_json".into())),
        "ControlJournal::append must reject out-of-range JSON numbers without panicking",
    );
    assert_eq!(invalid_store.events.borrow().len(), 0);
    Ok(())
}
