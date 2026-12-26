//! Native provider credentials and generation-bound reload, without loopback IPC.
use crate::{native_custody, Context, Request, Response};
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, RwLock,
    },
};
use subtle::ConstantTimeEq;

pub fn private_control(ctx: &Context, request: &Request) -> Result<(), Response> {
    let launch = ctx
        .env("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
        .unwrap_or("")
        .trim();
    let admission = ctx
        .env("CODEVALANCHE_DESKTOP_ADMISSION_SECRET")
        .unwrap_or("")
        .trim();
    if launch.is_empty() || admission.is_empty() {
        return Err(Response::json(
            503,
            json!({"ok":false,"reason":"admission_unconfigured"}),
        ));
    }
    let header = |name: &str| {
        request
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.trim())
            .unwrap_or("")
    };
    let presented_launch = header("x-codevalanche-desktop-launch-token");
    let presented_admission = header("x-codevalanche-desktop-admission");
    if !bool::from(launch.as_bytes().ct_eq(presented_launch.as_bytes()))
        || !bool::from(admission.as_bytes().ct_eq(presented_admission.as_bytes()))
    {
        return Err(Response::json(
            403,
            json!({"ok":false,"reason":"admission_rejected"}),
        ));
    }
    Ok(())
}

pub struct CredentialSnapshot {
    pub context: Context,
    generation: Arc<AtomicU64>,
    changes: Arc<BTreeMap<&'static str, AtomicU64>>,
    observed: u64,
}
impl CredentialSnapshot {
    /// The catalog watches every update. An admitted child watches the keys
    /// in its final environment and the source of a translated gateway key.
    /// Using the last change number also detects removal followed by restore.
    pub fn launch_generation(&self, uses: impl Fn(&str) -> bool) -> Option<u64> {
        let mut latest = 0;
        for (&name, change) in self.changes.iter() {
            let version = change.load(Ordering::Acquire);
            if version <= latest {
                continue;
            }
            if uses(name) {
                if version > self.observed {
                    return None;
                }
                latest = version;
            }
        }
        Some(latest)
    }

    pub fn generation_current(&self) -> bool {
        self.generation.load(Ordering::Acquire) == self.observed
    }
    pub fn is_current(&self) -> bool {
        self.generation_current()
            && self.context.secret_authority_current()
    }
}
/// The shell's list of what it put into the environment. A launch withholds
/// from an agent only the keys this marker names as the app's.
const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";

/// A key saved while the app runs is the app's, like one loaded at start.
fn mark_app_provided(environment: &mut BTreeMap<String, String>, name: &str) {
    let mut marker = environment
        .get(DELTA)
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .filter(|marker| marker["v"] == 1 && marker["added"].is_array())
        .unwrap_or_else(|| serde_json::json!({"v": 1, "added": [], "original": {}}));
    if let Some(added) = marker["added"].as_array_mut() {
        if !added.iter().any(|known| known == name) {
            added.push(name.into());
            environment.insert(DELTA.into(), marker.to_string());
        }
    }
}
pub struct SecretRuntime {
    environment: RwLock<BTreeMap<String, String>>,
    generation: Arc<AtomicU64>,
    changes: Arc<BTreeMap<&'static str, AtomicU64>>,
    invalidate: Arc<dyn Fn() + Send + Sync>,
}
impl SecretRuntime {
    pub fn new(environment: BTreeMap<String, String>) -> Self {
        Self::with_invalidator(environment, Arc::new(|| {}))
    }
    pub fn with_invalidator(
        environment: BTreeMap<String, String>,
        invalidate: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            environment: RwLock::new(environment),
            generation: Arc::new(AtomicU64::new(0)),
            changes: Arc::new(native_custody::secrets_store::PROVIDER_ENV_VARS
                .iter()
                .map(|&(_, name)| (name, AtomicU64::new(0)))
                .collect()),
            invalidate,
        }
    }
    pub fn snapshot(&self, base: &Context) -> CredentialSnapshot {
        let environment = self
            .environment
            .read()
            .unwrap_or_else(|error| error.into_inner());
        let observed = self.generation.load(Ordering::Acquire);
        let mut context = base.clone();
        for (_, name) in native_custody::secrets_store::PROVIDER_ENV_VARS {
            if let Some(value) = environment.get(*name) {
                context.env.insert((*name).into(), value.clone());
            } else {
                context.env.remove(*name);
            }
        }
        if let Some(marker) = environment.get(DELTA) {
            context.env.insert(DELTA.into(), marker.clone());
        }
        context.env.insert(
            "CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION".into(),
            observed.to_string(),
        );
        CredentialSnapshot {
            context,
            generation: self.generation.clone(),
            changes: self.changes.clone(),
            observed,
        }
    }
    pub fn apply(&self, provider_id: &str, value: &str) -> Result<&'static str, &'static str> {
        let name =
            native_custody::secrets_store::env_var_for(provider_id).ok_or("unknown_provider")?;
        if value.encode_utf16().count() > 8192 {
            return Err("secret_value_too_long");
        }
        let value = value.trim();
        let mut environment = self
            .environment
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let changed = environment.get(name).map(String::as_str).unwrap_or_default() != value;
        if value.is_empty() {
            environment.remove(name);
        } else {
            environment.insert(name.into(), value.into());
            mark_app_provided(&mut environment, name);
        }
        (self.invalidate)();
        let version = self.generation.fetch_add(1, Ordering::Release) + 1;
        if changed {
            self.changes[name].store(version, Ordering::Release);
        }
        Ok(if value.is_empty() { "cleared" } else { "set" })
    }
    pub fn handle(&self, ctx: &Context, request: &Request) -> Option<Response> {
        if crate::routes::lookup(&request.path)?.owner != "secrets" {
            return None;
        }
        if request.method != "POST" {
            return Some(Response::error(405, "method_not_allowed"));
        }
        if let Err(response) = private_control(ctx, request) {
            return Some(response);
        }
        let provider = request.body["providerId"].as_str().unwrap_or("");
        if native_custody::secrets_store::env_var_for(provider).is_none() {
            return Some(Response::json(
                400,
                json!({"ok":false,"reason":"unknown_provider"}),
            ));
        }
        let Some(value) = request.body["value"].as_str() else {
            return Some(Response::json(
                400,
                json!({"ok":false,"reason":"secret_value_invalid"}),
            ));
        };
        Some(match self.apply(provider, value) {
            Ok(state) => {
                Response::json(200, json!({"ok":true,"providerId":provider,"state":state}))
            }
            Err(reason) => Response::json(400, json!({"ok":false,"reason":reason})),
        })
    }
}
/// The shell's existing secret-change callback can attach this direct native
/// subscriber after its encrypted publication; no secret crosses a socket.
pub fn native_reloader(
    profile: PathBuf,
    runtime: Arc<SecretRuntime>,
) -> Arc<dyn Fn(&str, &str) -> bool + Send + Sync> {
    Arc::new(move |kind, provider| {
        let Some(name) = native_custody::secrets_store::env_var_for(provider) else {
            return false;
        };
        let value = match kind {
            "delete" => String::new(),
            "set" => match native_custody::read_provider_environment(&profile)
                .ok()
                .and_then(|mut values| values.remove(name))
            {
                Some(value) => value,
                None => return false,
            },
            _ => return false,
        };
        runtime.apply(provider, &value).is_ok()
    })
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/plugins/fn2-secrets.rs"
    ));
}
