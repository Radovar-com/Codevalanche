//! Chromium native messaging and authenticated, per-user browser transport.
use std::hash::{DefaultHasher, Hash, Hasher};

mod broker;
#[path = "../../shared/chromium_settings.rs"]
mod chromium_settings;
mod host;
mod install;
#[cfg_attr(windows, path = "windows.rs")]
#[cfg_attr(unix, path = "unix.rs")]
mod ipc;
mod wire;

pub use broker::ExtensionBroker;
pub use host::try_host;

pub const HOST: &str = "com.codevalanche.browser";
pub const ORIGIN: &str = "chrome-extension://ddeibnjiopllmlakfchocghemffinakg/";

// Distinguish side-by-side installations. Access control is performed by the
// OS and the per-session capability, independently of this endpoint name.
fn installation_id() -> std::io::Result<u64> {
    let mut hash = DefaultHasher::new();
    std::env::current_exe()?.canonicalize()?.hash(&mut hash);
    Ok(hash.finish())
}
pub use install::{detect, install, open_extensions, uninstall};
