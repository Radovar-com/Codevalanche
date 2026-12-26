//! In-process AI connection domains. HTTP admission belongs to the shell ingress.
//! Callers provide the admitted profile, native custody and governed transport.
pub use serde_json as json;
pub use codevalanche_ai_transport::{
    cancellation, release_asset, routes, transport, trim_ecma, zod_len, Cancellation, Context,
    HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, Request, Response,
    SecretCustody, TransportError,
};

pub mod antigravity_policy;
pub mod compatible_cloud;
pub mod text_models;
pub use codevalanche_local_ai::{codex_metadata, storage};
pub mod connection_state_vector;
pub mod connections_runtime;
pub mod defaults;
#[cfg(any(feature = "models", feature = "local-ai"))]
use codevalanche_local_ai::settings_document;
/// The harness registry and driver tables (`codevalanche-harness-registry`).
pub use codevalanche_harness_registry as harness;
pub mod image_proxy;
pub mod json_compat {
    pub use codevalanche_ai_transport::json_compat::*;
    #[cfg(test)]
    use serde_json::Value;

    #[cfg(test)]
    mod tests {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-json-numbers.rs"
        ));
    }
    #[cfg(test)]
    mod boundary_tests {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-json-boundaries.rs"
        ));
    }
    #[cfg(test)]
    mod depth_tests {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-json-depth.rs"
        ));
    }
}
pub mod locale;
pub mod native_custody;
pub mod next_methods;
pub mod plugin_mcp_health;
pub mod secrets;
pub mod wire {
    pub use codevalanche_ai_transport::wire::*;

    #[cfg(test)]
    mod tests {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../tests/adapters/fn2-wire.rs"
        ));
    }
}
#[cfg(feature = "connections")]
pub mod domain;
#[cfg(feature = "gemini")]
pub mod gemini;
#[cfg(feature = "usage")]
pub mod usage;

#[cfg(feature = "accounts")]
pub mod accounts;
#[cfg(feature = "accounts")]
pub mod configured;
#[cfg(feature = "connections")]
pub mod feed;
#[cfg(feature = "local-ai")]
pub mod flows;
#[cfg(feature = "local-ai")]
pub use codevalanche_local_ai::local_ai;
#[cfg(feature = "models")]
pub mod models;
#[cfg(feature = "qualification")]
#[path = "qualification/providers.rs"]
pub mod qualification;
#[cfg(feature = "services")]
pub mod services;
