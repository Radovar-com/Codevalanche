//! Configured connections: the shell-private runtime authority and the managed
//! connection documents the connection routes read and write.
#[cfg(feature = "local-ai")]
pub mod authentication;
#[cfg(feature = "local-ai")]
pub mod verification;
#[cfg(feature = "connections")]
pub(crate) mod local_generation;
#[cfg(all(test, feature = "connections"))]
mod local_generation_tests;
/// L7c's own state machine of the runtime authority, kept only as the
/// Node-pinned reference model its scripted replay checks (frame answers in
/// Node's key order). The process runs one authority,
/// `connections_runtime::RuntimeAuthority`: runs, the feed, the reload door
/// and the verify and login routes all read it.
#[cfg(test)]
pub mod authority;
pub mod fsx;
#[cfg(feature = "local-ai")]
pub mod guard;
pub mod identity;
#[cfg(feature = "local-ai")]
pub mod managed;
pub mod observation;
pub mod ojson;
pub mod route;
pub mod runtime_view;
pub mod schema;

/// Whether `path` is a route of the configured connections served here.
#[cfg(feature = "local-ai")]
pub fn owns(path: &str) -> bool {
    #[cfg(feature = "connections")]
    if path == local_generation::PATH {
        return true;
    }
    managed::owns(path) || authentication::owns(path) || verification::owns(path)
}

#[cfg(test)]
mod runtime_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-runtime.rs"));
}

#[cfg(all(test, unix, feature = "local-ai"))]
mod configuration_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-configuration.rs"));
}

#[cfg(all(test, unix, feature = "local-ai"))]
mod authentication_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-authentication.rs"));
}

#[cfg(all(test, unix, feature = "local-ai"))]
mod verification_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-verification.rs"));
}

#[cfg(all(test, feature = "local-ai"))]
mod providers_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-providers.rs"));
}

#[cfg(all(test, unix, feature = "local-ai"))]
mod guard_replay {
    use super::guard::RunGuard;
    use crate::Context;
    use std::path::{Path, PathBuf};
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/configured-guard.rs"));
}
