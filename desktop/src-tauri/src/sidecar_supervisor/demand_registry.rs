//! The native blocking HTTP adapter shares the proxy's demand gate. Only weak
//! routing references live here; the supervisor remains the process owner.
use super::demand::{NodeDemand, RequestLease};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, Weak},
};

static DEMANDS: OnceLock<Mutex<HashMap<String, Weak<NodeDemand>>>> = OnceLock::new();
type SessionReader = Arc<dyn Fn() -> Option<String> + Send + Sync>;
static SESSIONS: OnceLock<Mutex<HashMap<String, (Weak<NodeDemand>, SessionReader)>>> =
    OnceLock::new();

pub fn register_session(origin: &str, demand: &Arc<NodeDemand>, reader: SessionReader) {
    if let Ok(mut sessions) = SESSIONS.get_or_init(Default::default).lock() {
        sessions.retain(|_, (owner, _)| owner.strong_count() > 0);
        sessions.insert(origin.to_owned(), (Arc::downgrade(demand), reader));
    }
}

pub fn session_matches(origin: &str, candidate: &str) -> bool {
    let Some(sessions) = SESSIONS.get() else {
        return true;
    };
    let Ok(sessions) = sessions.lock() else {
        return false;
    };
    let Some((owner, reader)) = sessions.get(origin) else {
        return true;
    };
    if owner.upgrade().is_none() {
        return false;
    }
    let reader = reader.clone();
    drop(sessions);
    reader().as_deref() == Some(candidate)
}

pub fn is_preparation(path: &str, private_factors: bool) -> bool {
    private_factors
        && matches!(
            path,
            "/api/codevalanche-desktop/backend-lifecycle/bootstrap"
                | "/api/codevalanche/auth/desktop/oidc"
                | "/api/codevalanche/auth/oidc/admit"
                | "/api/codevalanche/auth/oidc/session"
                | "/api/codevalanche/auth/logout"
                | "/api/codevalanche-desktop/node-lifecycle/ready"
        )
}

/// Node's own minute beat asks the shell for this wake. It is not demand: it
/// must neither wake a dormant Node nor extend the idle window. Queued work is
/// still seen by the residency observer.
pub fn is_node_initiated(path: &str, private_factors: bool) -> bool {
    private_factors && path == "/api/codevalanche-desktop/prompt-queue/tick"
}
/// The shell's own readiness probe runs inside the lease of the request it
/// proves, so on a running Node it is not demand. Before that it is ordinary
/// admission and wakes Node as before.
pub fn is_readiness_probe(path: &str, private_factors: bool) -> bool {
    private_factors && path == "/api/codevalanche-desktop/node-lifecycle/ready"
}
pub fn register(origin: &str, demand: &Arc<NodeDemand>) {
    if let Ok(mut demands) = DEMANDS.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        demands.retain(|_, value| value.strong_count() > 0);
        demands.insert(origin.to_owned(), Arc::downgrade(demand));
    }
}

pub fn acquire(origin: &str) -> Result<Option<RequestLease>, String> {
    acquire_for_request(origin, "", false)
}

pub fn registered(origin: &str) -> Option<Arc<NodeDemand>> {
    DEMANDS.get()?.lock().ok()?.get(origin)?.upgrade()
}

pub fn acquire_for_request(
    origin: &str,
    path: &str,
    private_factors: bool,
) -> Result<Option<RequestLease>, String> {
    // An idle observer is already inside the no-new-forwarding fence and may
    // make bounded read-only calls to the old process to complete its census.
    if super::demand::observation_in_progress() {
        return Ok(None);
    }
    let demand = DEMANDS
        .get()
        .and_then(|demands| demands.lock().ok()?.get(origin)?.upgrade());
    let Some(demand) = demand else {
        return Ok(None);
    };
    let lease = if is_node_initiated(path, private_factors) {
        demand.acquire_background()?
    } else if is_readiness_probe(path, private_factors) {
        demand.acquire_background().or_else(|_| demand.acquire())?
    } else {
        demand.acquire()?
    };
    // Only authenticated native preparation calls may contact the health-ready
    // process before its generation/session barrier completes. User operations
    // on every other direct native route wait exactly as proxy requests do.
    let preparing = is_preparation(path, private_factors);
    if !preparing {
        demand.wait_ready()?;
    }
    Ok(Some(lease))
}
