//! Shared connection boundary. Profile and transport ownership stay with the caller.
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

// The generated route index and the transport oracle use the original source paths.
#[path = "../../codevalanche-ai-connections/src/transport_api.rs"]
mod sources;
pub use sources::{cancellation, json_compat, release_asset, routes, transport, wire};
pub use cancellation::Cancellation;

/// A string's length as zod 4 checks `.min`/`.max`/`.length`: in code points
/// (`[...value].length`), never UTF-16 units. An astral character counts once.
pub fn zod_len(value: &str) -> usize {
    value.chars().count()
}

/// ECMAScript String.trim whitespace, including BOM and excluding Unicode NEL.
pub fn trim_ecma(value: &str) -> &str {
    value.trim_matches(|character: char| {
        character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
    })
}

#[cfg(feature = "local-ai")]
/// Fixed words and numbers only: no path, no output of the program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexTrialFailure {
    /// `prepare`, `version`, `initialize` (the app-server's start included) or `model_list`.
    pub step: &'static str,
    pub code: String,
    pub step_ms: u64,
    /// Since the first program start: what `limit_ms` is compared with.
    pub trial_ms: u64,
    pub limit_ms: u64,
}

#[path = "../../codevalanche-ai-connections/src/lib.rs"]
mod messages;
pub use messages::{
    Context, HttpRequest, HttpResponse, HttpStreamResponse, Request, Response, TransportError,
};

/// Secret values have no Debug/Serialize implementation and never enter a Node adapter.
pub trait SecretCustody: Send + Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, plaintext: &str) -> Result<Vec<u8>, String>;
    fn decrypt(&self, ciphertext: &[u8]) -> Result<String, String>;
    /// Waits up to `timeout` for a save to need the person to unlock the
    /// system keyring: `true` once it does, `false` if no save needs that.
    fn wait_for_unlock_prompt(&self, timeout: std::time::Duration) -> bool {
        let _ = timeout;
        false
    }
}

pub trait HttpTransport: Send + Sync {
    /// The transport must validate all DNS answers, pin the socket and refuse redirects.
    /// Domains follow redirects only after re-admitting the next request.
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError>;
    fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        let response = self.execute(request)?;
        Ok(HttpStreamResponse {
            status: response.status,
            headers: response.headers,
            reader: Box::new(std::io::Cursor::new(response.body)),
        })
    }
    fn stream_cancellable(
        &self,
        request: HttpRequest,
        cancel: Cancellation,
    ) -> Result<HttpStreamResponse, TransportError> {
        if cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        let response = self.stream(request)?;
        if cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        Ok(response)
    }
}

impl Context {
    pub fn new(
        user_data: PathBuf,
        env: BTreeMap<String, String>,
        now_ms: i64,
        transport: Arc<dyn HttpTransport>,
        custody: Arc<dyn SecretCustody>,
    ) -> Result<Self, String> {
        if !user_data.is_absolute() {
            return Err("profile_path_invalid".into());
        }
        Ok(Self {
            user_data,
            env,
            now_ms,
            transport,
            custody,
            on_plan_reading: None,
            #[cfg(feature = "local-ai")]
            on_codex_trial_failed: None,
        })
    }
    pub fn env(&self, key: &str) -> Option<&str> {
        self.env.get(key).map(String::as_str)
    }
    pub fn secret_authority_current(&self) -> bool {
        let expected = self
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
            .map(trim_ecma)
            .filter(|value| !value.is_empty());
        let path = self
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH")
            .map(trim_ecma)
            .filter(|value| !value.is_empty());
        match (expected, path) {
            (None, None) => true,
            (Some(epoch), Some(path)) if !epoch.is_empty() && !path.is_empty() => {
                std::fs::read(path)
                    .ok()
                    .and_then(|bytes| crate::json_compat::from_slice(&bytes).ok())
                    .is_some_and(|value| {
                        value["version"] == 1 && value["epoch"].as_str() == Some(epoch)
                    })
            }
            _ => false,
        }
    }
}
