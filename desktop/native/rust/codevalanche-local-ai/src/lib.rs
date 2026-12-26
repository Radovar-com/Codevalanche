//! Local engine, model catalog and verified runtime packs.
//! There is one storage writer, process identity implementation and swap gate
//! for both desktop connection routes and the local model owner.
pub use codevalanche_ai_transport::{
    json_compat, release_asset, routes, transport, trim_ecma, wire, Cancellation,
    Context, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport,
    Request, Response, SecretCustody, TransportError,
};

// The supervised command inventory identifies this launch site by source path.
#[path = "../../codevalanche-ai-connections/src/codex_metadata.rs"]
pub mod codex_metadata;
pub mod storage;
#[cfg(feature = "accounts")]
pub mod executable;
#[cfg(feature = "accounts")]
pub mod harness_environment;
#[cfg(any(feature = "models", feature = "local-ai"))]
#[path = "../../codevalanche-ai-connections/src/settings_document.rs"]
pub mod settings_document;
#[cfg(feature = "qualification")]
pub mod qualification;
#[cfg(feature = "local-ai")]
pub mod local_ai;

#[cfg(any(feature = "models", feature = "qualification"))]
pub mod models {
    pub mod catalog {
        /// The running app's version without its SemVer build metadata: test builds
        /// are `1.1.70-stable-<sha>+4`, and `+4` orders nothing (SemVer 2.0 §10).
        pub fn app_release_version(raw: &str) -> &str {
            raw.split_once('+').map_or(raw, |(release, _)| release)
        }
    }
}
