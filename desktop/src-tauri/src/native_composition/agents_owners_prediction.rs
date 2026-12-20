//! FN-3's `prediction` owner: the read-only facts `composerPredictionService`
//! (`defaults`) reads, behind `PredictionNativeOwner`.
//!
//! - `preference`: `readPredictionPreference` over the Settings domain's own
//!   parser: any load that is not a readable, valid file is `false`, else
//!   `composer.nextMessageSuggestion ?? null`.
//! - `installed_tags`: FN-2's installed-model listing
//!   (`listCodevalancheManagedLocalEngineModels`).
//! - `engine`: `localPrediction`'s two loopback calls to the managed engine,
//!   authorized only by `engine.lock`'s token
//!   (`resolveCodevalancheManagedLocalEngineAuthHeaders`), sent only after the
//!   port proves it is the engine this app started (identity proof); never a
//!   launch, a weight load or a provider.
use codevalanche_agent_runtime::{
    http::prediction_service::{PredictionNativeOwner, ReadyPredictionEngine},
    AgentContext, AgentError, AgentResult,
};
use codevalanche_desktop_domain_api::settings;
use codevalanche_loopback_http::proof;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::Instant,
};

const TOKEN_HEADER: &str = "x-codevalanche-engine-token";
const DEFAULT_PORT: u16 = 11540;
/// The identity proof's own budget; the call's deadline still bounds it.
const PROOF_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1_500);

fn unavailable() -> AgentError {
    AgentError::new(503, "prediction_unavailable", "prediction_unavailable")
}

/// `readCodevalancheManagedEngineEnv`: the current name, then its `CREATOR_`
/// spelling, each trimmed and non-empty.
fn engine_env<'a>(values: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    let read = |key: &str| values.get(key).map(|s| s.trim()).filter(|s| !s.is_empty());
    read(name).or_else(|| name.strip_prefix("CODEVALANCHE_").and_then(|rest| read(&format!("CREATOR_{rest}"))))
}

/// `Number(raw)` for the spellings that can yield an integer: decimal (with
/// sign, fraction, exponent) and the unsigned `0x`/`0o`/`0b` literals.
fn js_number(raw: &str) -> Option<f64> {
    let lower = raw.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            return u128::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    let valid = !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b))
        && raw.bytes().any(|b| b.is_ascii_digit());
    if valid { raw.parse::<f64>().ok() } else { None }
}

/// `resolveCodevalancheManagedLocalEnginePort`.
pub(crate) fn engine_port(values: &BTreeMap<String, String>) -> u16 {
    engine_env(values, "CODEVALANCHE_MANAGED_ENGINE_PORT")
        .and_then(js_number)
        .filter(|n| n.fract() == 0.0 && (1.0..=65535.0).contains(n))
        .map_or(DEFAULT_PORT, |n| n as u16)
}

/// `readCodevalancheManagedLocalEngineLock(...)?.token`: every field present
/// and well typed, or no token at all.
pub(crate) fn lock_token(engine_root: &Path) -> Option<String> {
    let bytes = std::fs::read(engine_root.join("engine.lock")).ok()?;
    let record: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    let integer = |key: &str| record[key].as_f64().is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9007199254740991.0);
    let text = |key: &str| record[key].is_string();
    let token = record["token"].as_str().filter(|token| !token.is_empty())?;
    (["pid", "port", "generation", "processStartedAtMs"].into_iter().all(integer)
        && ["startedAt", "engineName", "script", "executable", "executableIdentity"].into_iter().all(text))
    .then(|| token.to_owned())
}

/// One authorized loopback engine, read only.
pub(crate) struct LoopbackEngine {
    base: String,
    port: u16,
    token: String,
}
impl LoopbackEngine {
    fn send(&self, path: &str, body: Option<&Value>, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value> {
        let remaining = deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero());
        let Some(remaining) = remaining.filter(|_| !cancelled.load(Ordering::Acquire)) else {
            return Err(unavailable());
        };
        // The token goes only to the engine this app started: its port first
        // answers a fresh challenge with the per-launch key's proof. A port
        // nobody here started an engine on, or one that cannot answer, gets
        // nothing (no key is the same refusal as a wrong one).
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], self.port));
        proof::prove_registered(address, &crate::sidecar::random_secret_hex(), remaining.min(PROOF_TIMEOUT)).map_err(|_| unavailable())?;
        let remaining = deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()).ok_or_else(unavailable)?;
        // `createCodevalancheOutboundFetch("loopback_runtime")`: redirects
        // are an error, never followed.
        let agent = ureq::AgentBuilder::new().redirects(0).timeout(remaining).build();
        let url = format!("{}{path}", self.base);
        let request = match body {
            Some(_) => agent.post(&url).set("content-type", "application/json"),
            None => agent.get(&url),
        }
        .set(TOKEN_HEADER, &self.token);
        let response = match body {
            Some(body) => request.send_string(&serde_json::to_string(body).map_err(|_| unavailable())?),
            None => request.call(),
        }
        .map_err(|_| unavailable())?;
        if !(200..300).contains(&response.status()) {
            return Err(unavailable());
        }
        let mut bytes = Vec::new();
        response.into_reader().read_to_end(&mut bytes).map_err(|_| unavailable())?;
        // `Response.json()`: UTF-8 with the BOM dropped.
        let text = String::from_utf8_lossy(&bytes);
        serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).map_err(|_| unavailable())
    }
}
impl ReadyPredictionEngine for LoopbackEngine {
    fn status(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value> {
        self.send("/api/runtime/status", None, cancelled, deadline)
    }
    fn infer_ready(&self, body: &Value, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value> {
        self.send("/v1/chat/completions", Some(body), cancelled, deadline)
    }
}

pub struct ShellPrediction {
    settings: settings::SettingsEnvironment,
    models: codevalanche_ai_connections::Context,
    engine_root: PathBuf,
    port: u16,
}
impl PredictionNativeOwner for ShellPrediction {
    fn preference(&self, _: &AgentContext) -> AgentResult<Option<bool>> {
        // `loadCodevalancheDesktopSettings`: no path is `defaults_unprobed`,
        // and missing, unreadable or invalid files carry an error.
        let Some(path) = self.settings.settings_path() else {
            return Ok(Some(false));
        };
        let Ok(bytes) = std::fs::read(path) else {
            return Ok(Some(false));
        };
        Ok(match settings::parse_settings(&String::from_utf8_lossy(&bytes)) {
            Ok(parsed) => parsed.settings["composer"]["nextMessageSuggestion"].as_bool(),
            Err(_) => Some(false),
        })
    }
    fn installed_tags(&self, _: &AgentContext) -> AgentResult<Vec<String>> {
        Ok(codevalanche_ai_connections::local_ai::installed_tags(&self.models))
    }
    fn engine(&self, _: &AgentContext) -> AgentResult<Option<Arc<dyn ReadyPredictionEngine>>> {
        Ok(lock_token(&self.engine_root).map(|token| {
            Arc::new(LoopbackEngine { base: format!("http://127.0.0.1:{}", self.port), port: self.port, token }) as Arc<dyn ReadyPredictionEngine>
        }))
    }
}

/// The model listing reads the profile only; nothing here sends or decrypts.
struct NoTransport;
impl codevalanche_ai_connections::HttpTransport for NoTransport {
    fn execute(
        &self,
        _: codevalanche_ai_connections::HttpRequest,
    ) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        Err(codevalanche_ai_connections::TransportError::Upstream)
    }
}
struct NoCustody;
impl codevalanche_ai_connections::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

/// The owner over the sidecar's environment (`getEnvironment()`), or `None`
/// without an absolute profile: the agent ingress itself needs one.
pub fn prediction_owner(values: &BTreeMap<String, String>) -> Option<Arc<ShellPrediction>> {
    let profile = values
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && Path::new(s).is_absolute())
        .map(PathBuf::from)?;
    let mut environment = settings::SettingsEnvironment {
        platform: std::env::consts::OS.into(),
        ..Default::default()
    };
    for key in ["CODEVALANCHE_DESKTOP_SETTINGS_PATH", "CODEVALANCHE_DESKTOP_USER_DATA_DIR", "LOCALAPPDATA", "APPDATA", "HOME", "USERPROFILE"] {
        if let Some(value) = values.get(key) {
            environment.values.insert(key.into(), value.clone());
        }
    }
    let models = codevalanche_ai_connections::Context::new(profile.clone(), values.clone(), 0, Arc::new(NoTransport), Arc::new(NoCustody)).ok()?;
    Some(Arc::new(ShellPrediction {
        settings: environment,
        models,
        engine_root: profile.join("codevalanche-engine"),
        port: engine_port(values),
    }))
}

pub fn prediction(values: &BTreeMap<String, String>) -> Option<Arc<codevalanche_agent_runtime::http::prediction_service::PredictionService>> {
    let owner = prediction_owner(values)?;
    Some(Arc::new(codevalanche_agent_runtime::http::prediction_service::PredictionService { owner }))
}

#[cfg(test)]
#[path = "agents_owners_prediction_tests.rs"]
mod tests;

