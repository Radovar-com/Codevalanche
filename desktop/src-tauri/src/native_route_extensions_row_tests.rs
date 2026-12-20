//! Ș5, 28 Nov 2026: asking whether one row answers builds only that row.
use super::builds_row;
use crate::proxy::http_ingress::extensions::{ExtensionHandler, Registration};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

static WANTED: AtomicUsize = AtomicUsize::new(0);
static OTHER: AtomicUsize = AtomicUsize::new(0);

fn wanted(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    WANTED.fetch_add(1, Ordering::SeqCst);
    None
}
fn other(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    OTHER.fetch_add(1, Ordering::SeqCst);
    None
}

#[test]
fn asking_for_one_row_does_not_build_the_others() {
    let rows = [
        Registration { name: "other", flag: "ROW_TEST_OTHER", build: other },
        Registration { name: "wanted", flag: "ROW_TEST_WANTED", build: wanted },
        Registration { name: "other", flag: "ROW_TEST_OTHER", build: other },
    ];
    let environment = HashMap::from([("ROW_TEST_OTHER", "1"), ("ROW_TEST_WANTED", "1")]);
    assert!(!builds_row(&rows, "wanted", &environment));
    assert_eq!(WANTED.load(Ordering::SeqCst), 1);
    assert_eq!(OTHER.load(Ordering::SeqCst), 0, "the other rows were built too");
    // A row whose flag is off is not built either.
    assert!(!builds_row(&rows, "wanted", &HashMap::new()));
    assert_eq!(WANTED.load(Ordering::SeqCst), 1);
}
