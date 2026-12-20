#![allow(dead_code)]
use codevalanche_browser_consent::{CancellationToken, ConsentStore, ProfileContext};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Mutex,
};
const BROWSER_WORKING_DIRECTORY_ENV: &str = "CODEVALANCHE_DESKTOP_BROWSER_WORKING_DIRECTORY";
#[derive(Clone, Default)]
pub struct BrowserCancellation {
    pub(crate) consent: CancellationToken,
}
impl BrowserCancellation {
    pub fn cancel(&self) {
        self.consent.cancel();
    }
}
#[derive(Clone)]
pub struct BrowserSubject {
    pub tenant_id: String,
    pub user_id: String,
    pub roles: Vec<String>,
    pub disabled_actions: Vec<String>,
}
pub struct BrowserRequest {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub subject: BrowserSubject,
    pub app_origin: String,
}
#[derive(Debug)]
pub struct BrowserAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl BrowserAnswer {
    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&value).unwrap(),
        }
    }
}
pub struct BrowserAuthority {
    profile: ProfileContext,
    environment: HashMap<String, String>,
    consents: ConsentStore,
    granted_origins: Mutex<HashMap<String, HashSet<String>>>,
    run_cancellations: Mutex<HashMap<String, BrowserCancellation>>,
    open_requests: Mutex<HashMap<String, policy::PendingOpen>>,
}
impl BrowserAuthority {
    fn producer_generation(request: &BrowserRequest) -> Result<Option<String>, ()> {
        Ok(request
            .headers
            .iter()
            .find(|(name, _)| {
                name.eq_ignore_ascii_case("x-codevalanche-browser-producer-generation")
            })
            .map(|(_, value)| value.clone()))
    }
    fn producer_commit<T>(
        &self,
        _request: &BrowserRequest,
        cancel: &BrowserCancellation,
        commit: impl FnOnce() -> T,
    ) -> Result<T, ()> {
        if cancel.consent.is_cancelled() {
            Err(())
        } else {
            Ok(commit())
        }
    }
    fn register_run_token(
        &self,
        _request: &BrowserRequest,
        key: String,
        bound: bool,
        _input: &Value,
    ) -> BrowserCancellation {
        let mut runs = self.run_cancellations.lock().unwrap();
        let token = runs.entry(key).or_default();
        if !bound && token.consent.is_cancelled() {
            *token = BrowserCancellation::default();
        }
        token.clone()
    }
    fn profile_directory(&self) -> Option<PathBuf> {
        self.profile
            .settings_path
            .as_ref()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
    }
}
#[path = "../../../../desktop/native/rust/browser-runtime/src/policy.rs"]
mod policy;
#[cfg(test)]
#[path = "../policy_contract.rs"]
mod tests;
