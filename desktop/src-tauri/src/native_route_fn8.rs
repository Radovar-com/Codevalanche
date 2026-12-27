//! FN-8: native Studio boot diagnostics.
//!
//! The Studio posts its interactive signal on every boot. The shell's
//! per-process latch answers `marked` and then `already-marked`. The same
//! row delegates GET on this path to the native diagnostic reader.
use crate::native_route_extensions::rust_domains::{self, BOOT_TIMELINE};
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use http::Method;
use crate::proxy::http_ingress::domains::{info_object, ordered_json, wire, InfoNode};
use wire::{Field, Flag};

wire::tags! { Outcome { Marked => "marked", Already => "already-marked" } }
wire::record! { Signal {
    required ok: Flag<true> => "ok",
    required outcome: Outcome => "outcome",
}}
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_FN8_NODELESS_ROUTES";
/// Empty exactly when the payload carries no Node (`bootstrap::start`).
const NODE_EXECUTABLE: &str = "CODEVALANCHE_DESKTOP_NODE_EXECUTABLE";
/// Node reads no body; one the Studio never sends is still accepted up to this.
const MAX_SIGNAL_BODY: usize = 64 * 1024;

/// Whether the sidecar environment names no Node to run.
pub fn node_backend_absent(environment: &HashMap<&str, &str>) -> bool {
    environment.get(NODE_EXECUTABLE).is_none_or(|path| path.is_empty())
}

/// The process's latch: a reload is not a second boot.
fn process_latch() -> Arc<AtomicBool> {
    static LATCH: OnceLock<Arc<AtomicBool>> = OnceLock::new();
    LATCH.get_or_init(|| Arc::new(AtomicBool::new(false))).clone()
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let reader = rust_domains::build(environment)?;
    Some(Arc::new(BootTimeline { reader, latch: process_latch() }))
}

pub struct BootTimeline {
    reader: Arc<dyn ExtensionHandler>,
    latch: Arc<AtomicBool>,
}

impl BootTimeline {
    #[cfg(test)]
    pub fn with_latch(reader: Arc<dyn ExtensionHandler>, latch: Arc<AtomicBool>) -> Self {
        Self { reader, latch }
    }

    /// `{ ok: true, outcome: markCodevalancheDesktopStudioInteractive() }`.
    fn interactive(&self) -> ExtensionResponse {
        let outcome = if self.latch.swap(true, Ordering::SeqCst) { Outcome::Already } else { Outcome::Marked };
        ExtensionResponse {
            status: wire::status(200),
            headers: vec![("content-type".into(), "application/json".into())],
            body: ordered_json(Signal { ok: Flag, outcome }.members()),
        }
    }
}

impl ExtensionHandler for BootTimeline {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read"), ("POST", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == BOOT_TIMELINE
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        if *method == Method::POST { MAX_SIGNAL_BODY } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if *request.method == Method::POST {
            Ok(self.interactive())
        } else {
            self.reader.serve(request)
        }
    }
}

#[cfg(test)]
#[path = "native_route_fn8_tests.rs"]
mod tests;
