//! Signed runtime selection and the one process-wide lease for CLI swaps.
// The signing authority oracle reads the single original source by path.
#[path = "../../../codevalanche-ai-connections/src/qualification/manifest.rs"]
pub mod manifest;
#[path = "../../../codevalanche-ai-connections/src/qualification/packs.rs"]
pub mod packs;
#[path = "../../../codevalanche-ai-connections/src/qualification/discovery.rs"]
mod trusted_codex;
pub use trusted_codex::discovery_messages;
pub use trusted_codex::{fnv, qualify_row_once, resolve_trusted_codex, verify_update_route, TrustedCodex};
#[cfg(test)]
pub(crate) mod update_stand;

// The gate and its wire validator have one implementation and one shared instance.
#[path = "../../../codevalanche-ai-connections/src/qualification/mod.rs"]
pub mod operations;
pub use operations::{cli, timestamp, CliActivity, UpdateLeaseGate};

pub use trusted_codex::credential_generation as gemini_credential_paths;
