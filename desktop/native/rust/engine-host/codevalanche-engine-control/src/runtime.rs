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
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
#[path = "runtime_env.rs"]
pub(crate) mod configured_environment;
#[path = "buffered_round_authority.rs"]
pub(crate) mod buffered_round_authority;
#[path = "local_thinking.rs"]
pub(crate) mod local_thinking;
#[path = "raw_round_authority.rs"]
pub(crate) mod raw_round_authority;
#[path = "raw_round_stream.rs"]
mod raw_round_stream;

use crate::catalog::CatalogEntry;
/// A backstop only. The engine host decides when a load has failed: it exits,
/// or its llama-server goes silent for a stall interval. Until then a load that
/// is still progressing keeps being waited for (Stop stays available), so this
/// must not be what ends a slow load.
const DEFAULT_HANDSHAKE_DEADLINE: Duration = Duration::from_secs(6 * 60 * 60);

/// Shared by cross-band fixtures that mutate the process-wide settings path.
#[cfg(test)]
pub(crate) fn settings_fixture_guard() -> std::sync::MutexGuard<'static, ()> {
    tests::context_env_lock()
}

#[cfg(test)]
pub(crate) fn fixture_ready_round(
    entry: &CatalogEntry,
    port: u16,
    token: &str,
    binding: &Value,
) -> (RuntimeSupervisor, RoundLease) {
    let runtime = RuntimeSupervisor::new();
    {
        let mut inner = runtime.inner.lock().unwrap();
        inner.phase = Phase::Ready;
        inner.tag = Some(entry.tag.clone());
        inner.token = Some(token.into());
        inner.host_port = port;
        inner.operation = binding["modelGeneration"].as_u64().unwrap();
        let context = binding["contextWindowTokens"].as_u64().unwrap();
        inner.applied_context = Some(AppliedModelContext {
            observation: None,
            context_window_tokens: context,
            kv_cache_type: "f16".into(),
        });
        let receipt = json!({"planId":binding["planVersion"],"artifactSha256":entry.sha256,"runtimeDescriptorSha256":"c".repeat(64),
            "accepted":{"contextPerSlot":context,"kvCacheType":"f16","batchSize":512,"ubatchSize":512},"observed":{"contextPerSlot":context}});
        inner.published_capacities.remember(&receipt);
        inner.execution_receipt = Some(receipt);
    }
    let round = runtime
        .round_lease_bound(
            entry,
            std::path::Path::new("unused-owned-models"),
            std::path::Path::new("unused-owned-engine"),
            binding["engineGeneration"].as_u64().unwrap(),
            &binding.to_string(),
        )
        .unwrap();
    (runtime, round)
}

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

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "runtime/stream_death_tests.rs"]
mod stream_death_tests;

#[cfg(test)]
#[path = "runtime_instance_lease_tests.rs"]
mod lot_c;

#[cfg(test)]
mod local_facade_repair_guards {
    use super::*;
    #[test]
    fn messages_context_wording_keeps_the_original_sentence_as_a_suffix() {
        let overflow = ContextWindowExceeded {
            requested_tokens: Some(12345),
            effective_tokens: Some(8192),
        };
        let message = overflow.messages_api_text();
        assert!(message.starts_with("prompt is too long: 12345 tokens > 8192 maximum"));
        assert!(message.ends_with(&overflow.message()));
        let unknown = ContextWindowExceeded {
            requested_tokens: None,
            effective_tokens: Some(8192),
        };
        assert!(unknown
            .messages_api_text()
            .starts_with("prompt is too long."));
    }
}

#[cfg(test)]
mod local_stream_error_metadata_guard {
    use super::*;
    #[test]
    fn stream_failure_keeps_the_typed_host_name_detail_and_retry_clock() {
        let event = parse_openai_stream_payload(r#"{"error":"slot_wait_timeout","detail":"the backing slot is busy","done":true,"retryable":true,"retryAfterMs":250}"#).unwrap();
        let failure = event.error.unwrap();
        assert_eq!(failure.code, "slot_wait_timeout");
        assert!(failure.message.contains("slot_wait_timeout"));
        assert!(failure.message.contains("the backing slot is busy"));
        assert!(failure.retryable);
        assert_eq!(failure.retry_after_ms, Some(250));
        let native = parse_openai_stream_payload(
            r#"{"error":{"code":500,"type":"server_error","message":"decode failed"}}"#,
        )
        .unwrap()
        .error
        .unwrap();
        assert_eq!(native.code, "server_error");
    }
}

#[cfg(test)]
mod local_late_retry_metadata_guard {
    use super::*;
    #[test]
    fn late_retryable_refusals_keep_the_same_name_delay_and_api_vocabulary() {
        let failure = UpstreamFailure {
            status: Some(429),
            body: r#"{"error":"slot_queue_full","done":true,"retryable":true,"retryAfterMs":250}"#
                .into(),
            detail: "host refusal".into(),
        };
        for responses in [false, true] {
            let error = facade_late_stream_error(&failure, responses);
            assert_eq!(error["code"], "slot_queue_full");
            assert_eq!(error["retryable"], true);
            assert_eq!(error["retryAfterMs"], 250);
            assert_eq!(
                error["type"],
                if responses {
                    "server_error"
                } else {
                    "rate_limit_error"
                }
            );
        }
    }
}

#[cfg(test)]
mod astra41_characterization {
    use super::*;
    #[test]
    fn drain_guard_reopens_after_timed_out_switch() {
        let leases = Arc::new(Leases::default());
        let request = leases.acquire();
        assert!(!leases.begin_drain(Duration::ZERO));
        assert_eq!(leases.active(), 1);
        drop(DrainGuard { leases: &leases });
        let second = leases.acquire();
        assert_eq!(leases.active(), 2);
        drop(request);
        drop(second);
        assert_eq!(leases.active(), 0);
        assert!(leases.begin_drain(Duration::ZERO));
        leases.end_drain();
    }
    #[test]
    fn invalidated_request_drop_does_not_refresh_idle_clock() {
        let leases = Arc::new(Leases::default());
        let old = leases.acquire();
        leases.invalidate_rounds();
        let new = leases.acquire();
        assert_eq!(leases.active(), 2);
        drop(old);
        assert_eq!(leases.active(), 1);
        assert!(leases.state.lock().unwrap().last_activity.is_none());
        drop(new);
        assert_eq!(leases.active(), 0);
        assert!(leases.state.lock().unwrap().last_activity.is_some());
    }
}

#[path = "runtime/leases.rs"]
mod leases;
#[path = "runtime/lifecycle.rs"]
mod lifecycle;
#[path = "runtime/load_failure.rs"]
mod load_failure;
use lifecycle::*;
#[path = "runtime/launch.rs"]
mod launch;
#[path = "runtime/planning.rs"]
mod planning;
#[path = "runtime/transport.rs"]
mod transport;

#[cfg(test)]
mod astra41_poison_tests {
    use super::*;
    #[test]
    fn request_release_survives_poisoned_ledger() {
        let leases = Arc::new(Leases::default());
        let request = leases.acquire();
        let held = leases.clone();
        let _ = std::panic::catch_unwind(move || {
            let _guard = held.state.lock().unwrap();
            panic!("interrupted ledger reader");
        });
        drop(request);
        assert_eq!(leases.active(), 0);
        let request = leases.acquire();
        assert_eq!(leases.active(), 1);
        drop(request);
        assert_eq!(leases.active(), 0);
    }
}

#[path = "runtime/wire.rs"]
mod wire;

#[path = "runtime/refusals.rs"]
mod refusals;

#[path = "runtime/sse.rs"]
mod sse;

pub use leases::*;

pub use planning::*;

pub use transport::*;

pub use wire::*;

pub(crate) use refusals::*;

pub(crate) use sse::*;

pub(crate) use launch::*;

#[cfg(test)]
mod astra41_idle_poison_tests {
    use super::*;
    #[test]
    fn idle_revalidation_survives_poisoned_ledger_without_poisoning_switch_gate() {
        let runtime = RuntimeSupervisor::new();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut guard = runtime.leases.state.lock().unwrap();
            guard.last_activity = Some(Instant::now());
            panic!("interrupted ledger reader");
        }));
        assert!(!runtime.evict_if_still_idle(
            Duration::ZERO,
            IdleObservation {
                tag: None,
                operation: 0
            }
        ));
        assert!(runtime.switch_gate.try_lock().is_ok());
    }
    #[test]
    fn idle_ticker_survives_poisoned_ledger() {
        let runtime = RuntimeSupervisor::new();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = runtime.leases.state.lock().unwrap();
            panic!("interrupted idle reader");
        }));
        assert!(!runtime.stop_if_idle(Duration::ZERO));
    }
}
