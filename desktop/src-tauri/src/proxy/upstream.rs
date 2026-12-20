//! Bounded diagnostics and connection recovery for the proxy's sidecar hop.
//! Failure logs contain only fixed stage/category words; request and error
//! strings can hold credentials and never enter this module's log payload.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use http::Response;
use tokio::net::TcpStream;

use super::bodies::ProxyBody;
use super::{classify_unreachable, unreachable_refusal, ProxyContext, UnreachableSidecar};

/// How often a recovering request re-reads the supervisor's lock-free phase.
const SIDECAR_RESTART_POLL: Duration = Duration::from_millis(50);

#[derive(Clone, Copy)]
pub(super) enum UpstreamFailureStage {
    Connect,
    Handshake,
    Send,
}

impl UpstreamFailureStage {
    fn name(self) -> &'static str {
        match self {
            Self::Connect => "connect",
            Self::Handshake => "handshake",
            Self::Send => "send",
        }
    }
}

const UPSTREAM_FAILURE_LOG_INTERVAL: Duration = Duration::from_secs(30);
static UPSTREAM_FAILURE_LOGGED_AT: OnceLock<Mutex<HashMap<(&'static str, &'static str), Instant>>> =
    OnceLock::new();

fn classify_connect_failure(error: &std::io::Error) -> &'static str {
    if cfg!(target_os = "windows") && error.raw_os_error() == Some(10055) {
        return "no_buffer_space";
    }
    match error.kind() {
        std::io::ErrorKind::ConnectionRefused => "connection_refused",
        std::io::ErrorKind::ConnectionReset => "connection_reset",
        std::io::ErrorKind::TimedOut => "timeout",
        std::io::ErrorKind::AddrNotAvailable => "address_unavailable",
        std::io::ErrorKind::PermissionDenied => "permission_denied",
        _ => "other_io",
    }
}

pub(super) fn classify_http_failure(error: &hyper::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_canceled() {
        "canceled"
    } else if error.is_closed() {
        "closed"
    } else if error.is_incomplete_message() {
        "incomplete_message"
    } else if error.is_parse() {
        "invalid_http"
    } else if error.is_body_write_aborted() {
        "body_write_aborted"
    } else {
        "other_http"
    }
}

fn upstream_failure_log_fields(
    stage: UpstreamFailureStage,
    category: &'static str,
) -> serde_json::Value {
    serde_json::json!({ "stage": stage.name(), "category": category })
}

fn should_publish_upstream_failure(previous: Option<Instant>, now: Instant) -> bool {
    previous.is_none_or(|last| {
        now.checked_duration_since(last)
            .is_some_and(|elapsed| elapsed >= UPSTREAM_FAILURE_LOG_INTERVAL)
    })
}

pub(super) fn log_upstream_failure(stage: UpstreamFailureStage, category: &'static str) {
    let now = Instant::now();
    let key = (stage.name(), category);
    let should_log = UPSTREAM_FAILURE_LOGGED_AT
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .is_some_and(|mut logged_at| {
            if !should_publish_upstream_failure(logged_at.get(&key).copied(), now) {
                return false;
            }
            logged_at.insert(key, now);
            true
        });
    if should_log {
        crate::logging::warn(
            "proxy.upstream_failure",
            Some(upstream_failure_log_fields(stage, category)),
        );
    }
}

/// No request bytes have been sent when this runs. A failed connect may be
/// retried against the supervisor's replacement without replaying a request.
pub(super) async fn connect_to_sidecar(
    context: &ProxyContext,
    wants_document: Option<super::stopped_page::PageLanguage>,
) -> Result<TcpStream, Response<ProxyBody>> {
    let mut last_connect_category = match TcpStream::connect(context.sidecar_addr).await {
        Ok(stream) => return Ok(stream),
        Err(error) => {
            let category = classify_connect_failure(&error);
            let kind = classify_unreachable(context.sidecar_status.as_deref());
            if kind != UnreachableSidecar::Recovering {
                if kind == UnreachableSidecar::Unavailable {
                    log_upstream_failure(UpstreamFailureStage::Connect, category);
                }
                return Err(unreachable_refusal(kind, wants_document));
            }
            category
        }
    };

    let deadline = tokio::time::Instant::now() + context.restart_grace;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(SIDECAR_RESTART_POLL).await;
        let kind = classify_unreachable(context.sidecar_status.as_deref());
        match kind {
            UnreachableSidecar::Recovering => continue,
            UnreachableSidecar::Unavailable => {
                match TcpStream::connect(context.sidecar_addr).await {
                    Ok(stream) => return Ok(stream),
                    Err(error) => last_connect_category = classify_connect_failure(&error),
                }
            }
            UnreachableSidecar::Unrecoverable => {
                return Err(unreachable_refusal(kind, wants_document));
            }
        }
    }
    let kind = classify_unreachable(context.sidecar_status.as_deref());
    if kind == UnreachableSidecar::Unavailable {
        log_upstream_failure(UpstreamFailureStage::Connect, last_connect_category);
    }
    Err(unreachable_refusal(kind, wants_document))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upstream_failure_diagnostic_contains_only_bounded_stage_and_category() {
        let secret = "private-cookie-and-token-must-not-enter-main-log";
        let error = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, secret);
        let category = classify_connect_failure(&error);
        let fields = upstream_failure_log_fields(UpstreamFailureStage::Connect, category);
        assert_eq!(
            fields,
            serde_json::json!({
                "stage": "connect",
                "category": "connection_refused",
            })
        );
        assert!(!fields.to_string().contains(secret));
        #[cfg(target_os = "windows")]
        assert_eq!(
            classify_connect_failure(&std::io::Error::from_raw_os_error(10055)),
            "no_buffer_space"
        );

        let now = Instant::now();
        assert!(should_publish_upstream_failure(None, now));
        assert!(!should_publish_upstream_failure(
            Some(now),
            now + Duration::from_secs(1)
        ));
        assert!(should_publish_upstream_failure(
            Some(now),
            now + Duration::from_secs(31)
        ));
    }
}
