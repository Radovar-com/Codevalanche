//! The one owner of credential custody: the provider secret store, the AI
//! connections store, the OSCrypt/DPAPI custody and the owner-only ACLs. The
//! desktop shell and the native domains use this crate's API; none of them
//! compiles these sources a second time.
pub mod secrets_store;
pub mod connections_store;
mod inventory_display;
pub mod secrets_custody;
pub mod private_acl;
pub mod platform;
