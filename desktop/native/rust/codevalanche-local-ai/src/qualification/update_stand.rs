//! Tests only: what a test signs and publishes itself, in place of the
//! authorities it cannot hold: the manifest key, npm's key, Authenticode, the
//! bundled Codex pin and, off Windows, the lease that denies replacement. Per thread, and compiled out of every product build.
use std::cell::RefCell;

#[derive(Clone)]
pub(crate) struct Stand {
    pub manifest_keys: Vec<String>,
    /// The npm registry key, as the base64 the product's own key is written in.
    pub npm_key: String,
    /// SHA-256 of the programs Authenticode would accept.
    pub signed_programs: Vec<String>,
    pub bundled_sha256: String,
}
thread_local! {
    static STAND: RefCell<Option<Stand>> = const { RefCell::new(None) };
}
#[allow(dead_code)] // called where the update tests run
pub(crate) fn hold(stand: Stand) {
    STAND.with(|cell| *cell.borrow_mut() = Some(stand));
}
pub(crate) fn held() -> Option<Stand> {
    STAND.with(|cell| cell.borrow().clone())
}

/// Enable plain reads for the synthetic cache test on this thread only.
#[cfg(target_os = "linux")]
pub(crate) fn scoped_empty_stand() -> impl Drop {
    // Restore on the same thread, including during unwinding.
    struct Restore(Option<Stand>, std::marker::PhantomData<std::rc::Rc<()>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            STAND.with(|cell| *cell.borrow_mut() = self.0.take());
        }
    }

    let empty = Stand {
        manifest_keys: Vec::new(),
        npm_key: String::new(),
        signed_programs: Vec::new(),
        bundled_sha256: String::new(),
    };
    let previous = STAND.with(|cell| cell.replace(Some(empty)));
    Restore(previous, std::marker::PhantomData)
}

/// The lease is a Windows one. There the update tests, the only ones that hold a
/// stand, take it as the product does; elsewhere they read through a plain handle.
pub(crate) fn open_for_lease(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    if cfg!(not(windows)) && held().is_some() {
        return std::fs::File::open(path);
    }
    codevalanche_engine_control::artifact_lease::open_immutable_read(path)
}
