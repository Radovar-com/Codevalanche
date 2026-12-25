//! FN-2 AI connections through the proxy and its services scope, moved from
//! the tests/rust/astra129-demand harness (tests/adapters/fn2-ingress.rs,
//! tests/plugins/fn2-services-scope.rs) into the shell.
mod ingress;
#[path = "services_scope_tests.rs"]
mod services_scope;
