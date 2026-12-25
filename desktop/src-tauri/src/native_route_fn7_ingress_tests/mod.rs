//! FN-7's native ingress rows (the settings adapter, disk cleanup, terminal
//! gateway and their registration), moved here from the standalone
//! `tests/settings/fn7-ingress-native` harness once the proxy it compiled
//! needed the whole shell.
mod adapter;
mod disk_cleanup;
mod registration;
mod terminal_gateway;
