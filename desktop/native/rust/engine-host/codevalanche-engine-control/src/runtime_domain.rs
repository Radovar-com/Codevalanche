//! Runtime supervision (WO-RUST-LOCAL-ENGINE-R1, slice R1-C3).
//!
//! The control plane owns ONE `codevalanche-engine-host` child and answers the
//! sidecar contract's runtime lifecycle with the child's OBSERVED state — the
//! same "readiness is observable, not declared" law the host itself follows:
//! ready means the host printed its startup line, which the host only does
//! after its socket is bound AND its backing engine answered health.
//!
//! Two spawn shapes, selected fail-closed:
//!   - GENERIC (test seam, the fake-engine idiom): when
//!     `CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE` is set, the host supervises that
//!     executable (`--spawn-engine-exe`), which is how the conformance grader
//!     proves the whole lifecycle against a real process without weights.
//!   - LLAMA (production): the host supervises the real llama-server with the
//!     model artifact from THIS store and an EngineLoadPlan built from the
//!     GENERATED template (`engine-load-plan-template.generated.json`) — the
//!     same TypeScript builders' output, with the per-launch credential minted
//!     here from the OS CSPRNG and the per-model context size from the same
//!     catalog-driven resolver. Autotune overrides (batch size, GPU layers,
//!     memory budget) are DELIBERATELY absent from this plan: the host derives
//!     GPU fields from measured hardware for fields the plan leaves at policy
//!     "auto" (its documented seam), and autotune parity is recorded follow-up
//!     R1-C6 in the work order, not silently skipped.
//!
//! Fail-closed refusals are typed and carry the child's stderr tail — the
//! 0.1.34 lesson (an opaque dead child) applied at this seam from birth.

use codevalanche_engine_control::contained_spawn::{Child, ChildStdout, ContainmentJob};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
#[path = "local_thinking.rs"]
mod local_thinking;


use crate::catalog::CatalogEntry;
/// A backstop only. The engine host decides when a load has failed: it exits,
/// or its llama-server goes silent for a stall interval. Until then a load that
/// is still progressing keeps being waited for (Stop stays available), so this
/// must not be what ends a slow load.
const DEFAULT_HANDSHAKE_DEADLINE: Duration = Duration::from_secs(6 * 60 * 60);

/// How often a start that is waiting for the startup line looks up from the
/// pipe to ask the two questions the pipe cannot answer: did the child die, and
/// was this operation cancelled. It is not a poll of the handshake itself —
/// that arrives on a channel the instant it is read.
const HANDSHAKE_POLL: Duration = Duration::from_millis(25);

/// How long a model SWITCH waits for the requests already in flight against
/// the held model to finish before it gives up (F-02). Bounded on purpose: an
/// unbounded wait would hand one long generation the power to block every
/// later request forever, and a zero wait is exactly the defect being closed —
/// killing somebody's active turn to load a different model. When the deadline
/// passes the switch is REFUSED, retryable; the active turn is never killed.
const DEFAULT_SWITCH_DRAIN: Duration = Duration::from_secs(180);

/// The shutdown budget (LAI-04). The polite request and the child wait run in
/// PARALLEL — the host reaps its own backing engine on /shutdown, so waiting
/// for the HTTP call to return before starting to watch the child spent the
/// two timeouts back to back (measured 6,742 ms with a model loaded, against a
/// 5 s requirement). Kill is the backstop after the whole budget, and the job
/// object still closes over anything either step missed.
const POLITE_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(1_500);
const SHUTDOWN_BUDGET: Duration = Duration::from_millis(2_500);

include!("runtime_types.rs");

#[path = "runtime_env.rs"]
pub(crate) mod configured_environment;
#[path = "runtime/launch.rs"]
mod launch;
#[path = "runtime/leases.rs"]
mod leases;
#[path = "runtime/lifecycle.rs"]
mod lifecycle;
#[path = "runtime/load_failure.rs"]
mod load_failure;
#[path = "runtime/planning.rs"]
mod planning;
pub(crate) use launch::*;
pub use leases::*;
pub use planning::*;

/// The load plan a model would get under an explicit environment, read
/// without a runtime. The desktop app no longer runs a second engine in its
/// own process (check of 1.1.56, 11 Nov 2026: that copy and engine-control's
/// both bound the engine port, and a conversation's engine failed to start);
/// the one engine is engine-control's, and Settings only asks this question.
pub fn planned_context_in(
    environment: std::collections::BTreeMap<String, String>,
    entry: &CatalogEntry,
    store: &std::path::Path,
    _engine: &std::path::Path,
) -> Option<(u64, String)> {
    let _guard = configured_environment::enter(Arc::new(environment));
    launch::ModelPreview::capture()?.window(entry, store)
}

/// One status operation uses one settings snapshot, the already observed
/// hardware and the same store inventory that supplied its installed models.
pub fn planned_contexts_in(
    environment: std::collections::BTreeMap<String, String>,
    inventory: &crate::store::ModelInventory<'_>,
    hardware: &crate::hardware::HardwareProfile,
    entries: &[CatalogEntry],
) -> Vec<Option<u64>> {
    let _guard = configured_environment::enter(Arc::new(environment));
    let preview = launch::ModelPreview::capture_with_hardware(|| hardware.clone());
    entries.iter().map(|entry| {
        let artifact = inventory.preview_path(entry)?;
        preview.as_ref()?.window_at(entry, inventory.root(), &artifact).map(|(n, _)| n)
    }).collect()
}
#[cfg(test)]mod fn2_tests{include!(concat!(env!("CARGO_MANIFEST_DIR"),"/../../../../../tests/local-models/fn2-engine.rs"));}
