use codevalanche_fs_atomic as primitive;
use codevalanche_fs_journal as journal;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex};

#[test]
fn journal_and_direct_clients_share_types_and_wire_errors() {
    let _: journal::FsLimits = primitive::FsLimits::DEFAULT;
    let _: primitive::atomic::AtomicWriteOptions = journal::atomic::AtomicWriteOptions::durable();
    let result: journal::FsResult<journal::SafeRelPath> =
        primitive::SafeRelPath::parse(Path::new("../outside"));
    let error: primitive::FsError = result.expect_err("escape refused");
    assert_eq!(error.code, journal::FsErrorCode::PathEscape);
    assert_eq!(serde_json::to_string(&error.code).unwrap(), r#""path_escape""#);
}

#[derive(Default)]
struct Events(Mutex<Vec<String>>);

impl primitive::io_scope::Observer for Events {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        _: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        operation(requested)
    }

    fn replaced(&self, _: &Path) {}

    fn operation(&self, phase: &str, name: &'static str) {
        self.0.lock().unwrap().push(format!("{phase}.{name}"));
    }
}

#[test]
fn both_paths_observe_one_thread_local_scope_and_restore_it() {
    let events = Arc::new(Events::default());
    let scope = journal::io_scope::Scope::new(events.clone(), "outer");
    journal::io_scope::Scope::run(Some(scope), || {
        primitive::io_scope::operation("direct");
        primitive::io_scope::Scope::phase("inner", || journal::io_scope::operation("journal"));
        journal::io_scope::operation("restored");
    });
    assert!(primitive::io_scope::Scope::current().is_none());
    assert_eq!(
        *events.0.lock().unwrap(),
        ["outer.direct", "inner.journal", "outer.restored"]
    );
}
