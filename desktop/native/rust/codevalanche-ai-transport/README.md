# codevalanche-ai-transport

This crate shares the admitted request, response and cancellation types used by
`codevalanche-ai-connections` and `codevalanche-local-ai`. Its public entry is
`src/lib.rs`. Callers supply transport and custody through `Context::new`.
The optional `local-ai` feature enables the typed trial failure callback.

The source declarations in the sibling `codevalanche-ai-connections/src/transport_api.rs`
preserve the route generator and transport oracle paths. Only this crate compiles
those modules. It depends on neither caller. The isolated JSON implementation
stays separate from host values through `json_compat`.

The public tests in `tests/public_api.rs` exercise request cloning and cancellation
without sending traffic. The mixed service and wire oracles run in the connections crate.
