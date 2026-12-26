# codevalanche-local-ai

The default `local-ai` feature provides local engine ownership, model settings
and verified runtime packs. Start at `local_ai::LocalAiService` in `src/lib.rs`.
The caller supplies a `Context` and can inject a `LocalRuntime`. CLI activity is
observed through `qualification::CliActivity`. The process-wide replacement gate
is `qualification::UpdateLeaseGate::shared()`.

`codevalanche-ai-connections` forwards its features and reexports the same public
types for the desktop and agent runtime. Neither crate is a dependency here.
The metadata, manifest, generated catalog and settings sources retain their
original paths for the existing tools. They are read from this repository.

The shared process implementation (accounts/process.rs), pack preparation
(local_ai/runtime_packs.rs) and pack verification (qualification/packs.rs)
live under codevalanche-ai-connections/src and are compiled only by this
crate via Rust path attributes. Their public module paths remain unchanged.
Account selection and environment policy stay in the connections crate.

The built-in model and pack tests live with their owners. Public tests cover
executable leases, refused scripts and source boundaries. The cross-crate
admission and lease tests live in `codevalanche-ai-connections/tests/local_ai_boundary.rs`.
