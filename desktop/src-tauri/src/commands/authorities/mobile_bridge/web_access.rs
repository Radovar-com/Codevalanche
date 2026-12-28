//! Assemble browser access on the first authorized Enable only. A status
//! query must not provision the relay, start threads or open a socket.
use super::{bridge_log, registry_path, web_remote_dispatch, Engine, InProcessEngine, Origin, ShellOwnerGate, WEB_REMOTE_ORIGIN};
use crate::native_route_extensions::web_remote::WebRemoteService;
use codevalanche_phone_bridge::{
    compose::{audit_chain::SharedAudit, FileAuditChain},
    relay::{binding::prepare_owner_relay, owner::COMPANION_RELAY_PUBLIC_ORIGIN},
    web_remote::{
        account::AccountVerifierHttp, codec::SystemClock, native_http::NativeAccountHttp, native_link::BrowserCompanionLink,
        service::RelayConfig, BlockingService, OwnerService, ServiceConfig,
    },
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

fn create(profile: &Path) -> Option<BlockingService> {
    let owner = crate::fn7_auth::installed()?;
    owner.custody.as_ref()?.web_remote_owner()?;
    let config = &owner.config.values;
    if !crate::native_route_extensions::web_remote::feedback_service(config) {
        return None;
    }
    let base = config.get("CODEVALANCHE_SUPABASE_URL")?.trim().trim_end_matches('/');
    let endpoint = format!("{base}/functions/v1/codevalanche-account");
    let key = config.get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY")?.trim();
    let clock = Arc::new(SystemClock);
    let verifier = AccountVerifierHttp::new(&endpoint, key, Arc::new(NativeAccountHttp::new().ok()?), clock.clone()).ok()?;
    let relay = prepare_owner_relay(&registry_path(profile), COMPANION_RELAY_PUBLIC_ORIGIN)?;
    let expected = format!("{COMPANION_RELAY_PUBLIC_ORIGIN}/v1/companion-relay/{}", relay.room_id);
    if relay.url != expected {
        return None;
    }
    let root = profile.join("web-remote");
    let audit = SharedAudit(Arc::new(FileAuditChain::new(root.join("audit-log.jsonl"))));
    let engine: Arc<dyn Engine> = Arc::new(InProcessEngine { origin: Origin::Later(&WEB_REMOTE_ORIGIN) });
    let (policy, dispatch) = web_remote_dispatch(profile.to_path_buf(), engine, Some(audit), bridge_log());
    BlockingService::new(ServiceConfig {
        private_root: Some(root),
        relay: Some(RelayConfig { url: relay.url, room_id: relay.room_id, host_token: relay.host_token }),
        gate: Arc::new(ShellOwnerGate { profile: profile.to_path_buf() }),
        verifier: Some(Arc::new(verifier)),
        policy,
        dispatch,
        link: Arc::new(BrowserCompanionLink::default()),
        clock,
    }).ok()
}

pub(super) struct BrowserAccess {
    profile: PathBuf,
    running: Mutex<Option<Arc<BlockingService>>>,
}

impl BrowserAccess {
    pub(super) fn new(profile: &Path) -> Self {
        Self { profile: profile.to_path_buf(), running: Mutex::new(None) }
    }

    fn current(&self) -> Result<Arc<BlockingService>, String> {
        self.running.lock().unwrap_or_else(|e| e.into_inner()).clone().ok_or_else(|| "web_remote_off".into())
    }
}

impl WebRemoteService for BrowserAccess {
    fn session_busy(&self) -> bool {
        self.running.try_lock().map_or(true, |slot| {
            slot.as_ref().is_some_and(|service| service.session_busy())
        })
    }

    fn enable(&self) -> Result<Value, String> {
        let failed = || "web_remote_unavailable".to_owned();
        if !crate::feature_flags::web_remote_enabled_for(Some(&self.profile)) {
            return Err(failed());
        }
        let service = {
            let mut slot = self.running.lock().map_err(|_| failed())?;
            if slot.is_none() {
                *slot = Some(Arc::new(create(&self.profile).ok_or_else(failed)?));
            }
            slot.clone().ok_or_else(failed)?
        };
        service.enable()
    }

    fn disable(&self) {
        if let Ok(service) = self.current() {
            service.disable();
        }
    }

    fn state(&self) -> Value {
        self.current().map(|s| s.state()).unwrap_or_default()
    }

    fn open_pairing(&self) -> Result<Value, String> {
        self.current()?.open_pairing()
    }

    fn approve(&self, id: &str, code: &str) -> Result<(), String> {
        self.current()?.approve(id, code)
    }

    fn deny(&self, id: &str) {
        if let Ok(service) = self.current() {
            service.deny(id);
        }
    }

    fn revoke(&self, id: &str) {
        if let Ok(service) = self.current() {
            service.revoke(id);
        }
    }

    fn sign_out_all_browsers(&self) {
        if let Ok(service) = self.current() {
            service.sign_out_all_browsers();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_browser_access_has_no_side_effects() {
        let profile = std::env::temp_dir().join(format!("cv-inert-access-{}", std::process::id()));
        assert!(!profile.exists());
        let access = BrowserAccess::new(&profile);
        assert!(!access.session_busy());
        {
            let _changing = access.running.lock().unwrap();
            assert!(access.session_busy(), "an enable in progress is not idle");
        }
        assert!(access.state().is_null());
        assert!(access.open_pairing().is_err());
        assert!(access.approve("unknown", "000000").is_err());
        access.deny("unknown");
        access.revoke("unknown");
        access.sign_out_all_browsers();
        access.disable();
        assert!(access.current().is_err());
        assert!(!profile.exists());
    }
}
