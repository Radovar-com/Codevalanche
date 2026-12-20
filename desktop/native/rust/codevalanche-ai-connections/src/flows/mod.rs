//! The two flow services of the desktop's connections: `connections/native-setup`
//! (the five official sources) and `connections/login` (the managed `acct_*`
//! profiles). Both keep private durable records and a lease per target, change
//! them only under the target's source fence, and own the official login child.
pub mod store;
pub mod common;
pub mod setup;
pub mod setup_sources;
pub mod login;
pub mod login_profiles;
pub mod http;

#[cfg(all(test, unix))]
mod native_setup_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-native-setup.rs"));
}

#[cfg(all(test, unix))]
mod login_replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-connections-login.rs"));
}
