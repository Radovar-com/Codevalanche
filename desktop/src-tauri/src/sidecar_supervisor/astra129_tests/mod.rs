//! Node residency on demand (Astra 129), moved from the
//! tests/rust/astra129-demand harness into the shell.
use std::{sync::Arc, time::Instant};

mod demand;
mod fn8a_pages;
mod mutation_cookie;
mod observation;
mod proxy;
mod readiness;
mod static_proxy;
mod supervisor;

/// The first instant after `earlier`, so that activity recorded from here on
/// is strictly later than it. A clock tick, never a fixed wait.
fn after(earlier: Instant) -> Instant {
    loop {
        let now = Instant::now();
        if now > earlier {
            return now;
        }
        std::hint::spin_loop();
    }
}

/// Reports each lifecycle event's readiness to `observe`.
fn observe_lifecycle(supervisor: &super::SidecarSupervisor, observe: Arc<dyn Fn(bool) + Send + Sync>) {
    supervisor
        .status()
        .set_native_lifecycle_observer(Arc::new(move |event| observe(event.ready)));
}
