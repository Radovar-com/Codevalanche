//! Run the actual slot lifecycle with an in-memory process boundary. No
//! child processes, sockets or model files are needed to change owners.
use super::*;
use codevalanche_loopback_http::port_owner::Ownership;
use std::cell::Cell;

#[path = "residency.rs"]
mod subject;
use subject::{managed_slot_transport, Backing, ManagedPool, ResidentSlot};

struct HostConfig {
    backing: Backing,
    spawn_plan: Mutex<Option<SpawnPlan>>,
    dialect: &'static str,
}

struct SpawnPlan {
    starts: Cell<u32>,
    replacement: Ownership,
}

impl SpawnPlan {
    fn credential_secret(&self) -> Option<&str> {
        None
    }
}

struct ManagedBacking {
    child: u32,
    pid: u32,
    port: u16,
    chat_url: String,
    upstream_auth: Option<String>,
}

fn engine(pid: u32) -> ManagedBacking {
    ManagedBacking {
        child: pid,
        pid,
        port: 1000 + pid as u16,
        chat_url: format!("engine-{pid}"),
        upstream_auth: Some(format!("marker-{pid}")),
    }
}

thread_local! {
    static OWNER: Cell<Ownership> = const { Cell::new(Ownership::Owned) };
}

fn backing_port_ownership(pid: u32, port: u16, marker: Option<&str>) -> Ownership {
    assert_eq!(port, engine(pid).port);
    assert_eq!(marker, engine(pid).upstream_auth.as_deref());
    OWNER.get()
}

fn managed_health_answers(engine: &ManagedBacking) -> bool {
    backing_port_ownership(engine.pid, engine.port, engine.upstream_auth.as_deref()).is_owned()
}

fn kill_backing_tree(child: &mut u32) -> Result<(), String> {
    assert_eq!(*child, 1, "only the stale process may be cleaned up");
    Ok(())
}

fn spawn_backing_engine(plan: &SpawnPlan, _: &str) -> Result<(ManagedBacking, u64), String> {
    plan.starts.set(plan.starts.get() + 1);
    assert_eq!(plan.starts.get(), 1, "one launch at most");
    OWNER.set(plan.replacement);
    Ok((engine(2), 1))
}

fn host(replacement: Ownership) -> HostConfig {
    OWNER.set(Ownership::Owned);
    HostConfig {
        backing: Backing::Managed(ManagedPool {
            slots: vec![Mutex::new(ResidentSlot::new(engine(1), Instant::now()))],
            scheduler: Scheduler::new(1, 0),
            idle_evict: None,
        }),
        spawn_plan: Mutex::new(Some(SpawnPlan { starts: Cell::new(0), replacement })),
        dialect: "openai-compatible",
    }
}

fn expect_transport(host: &HostConfig, pid: u32) {
    let (url, marker) = managed_slot_transport(host, 0)
        .unwrap_or_else(|failure| panic!("transport {}: {}", failure.status(), failure.envelope()));
    assert_eq!(url, engine(pid).chat_url);
    assert_eq!(marker, engine(pid).upstream_auth);
}

#[test]
fn the_next_request_recovers_a_missing_idle_engine_and_reuses_the_replacement() {
    let host = host(Ownership::Owned);
    expect_transport(&host, 1);
    OWNER.set(Ownership::NotListening);
    expect_transport(&host, 2);
    expect_transport(&host, 2);
    assert_eq!(host.spawn_plan.lock().unwrap().as_ref().unwrap().starts.get(), 1);
}

#[test]
fn an_unknown_owner_refuses_transport_without_restarting() {
    let host = host(Ownership::Owned);
    OWNER.set(Ownership::Unobservable);
    let error = managed_slot_transport(&host, 0).unwrap_err();
    assert_eq!(error.envelope()["detail"], "backing_port_not_owned");
    assert_eq!(host.spawn_plan.lock().unwrap().as_ref().unwrap().starts.get(), 0);
}

#[test]
fn a_foreign_listener_is_never_returned_even_after_replacement() {
    let host = host(Ownership::Foreign);
    OWNER.set(Ownership::Foreign);
    let error = managed_slot_transport(&host, 0).unwrap_err();
    assert_eq!(error.envelope()["detail"], "backing_port_not_owned");
    assert_eq!(host.spawn_plan.lock().unwrap().as_ref().unwrap().starts.get(), 1);
}

#[test]
fn a_newly_started_slot_without_a_listener_is_not_started_twice() {
    let host = host(Ownership::NotListening);
    let Backing::Managed(pool) = &host.backing else { unreachable!() };
    *pool.slots[0].lock().unwrap() = ResidentSlot::cold(Instant::now());
    let error = managed_slot_transport(&host, 0).unwrap_err();
    assert_eq!(error.envelope()["detail"], "backing_port_not_owned");
    assert_eq!(host.spawn_plan.lock().unwrap().as_ref().unwrap().starts.get(), 1);
}

#[test]
fn replacing_a_leased_engine_preserves_the_pin_and_the_slot_lease() {
    use subject::ResidencyProtection;
    let host = host(Ownership::Owned);
    let Backing::Managed(pool) = &host.backing else { unreachable!() };
    let slot = pool.scheduler.acquire(Duration::from_secs(1)).unwrap();
    {
        let mut resident = pool.slots[slot].lock().unwrap();
        resident.set_pinned(true, "user_pin");
        resident.set_active(true, "chat_admitted");
    }
    OWNER.set(Ownership::NotListening);
    expect_transport(&host, 2);
    assert!(!pool.scheduler.try_acquire_specific(slot));
    let mut resident = pool.slots[slot].lock().unwrap();
    assert!(resident.is_resident() && !resident.is_degraded());
    assert_eq!(resident.residency_document_fields()["residencyState"], "busy");
    assert_eq!(resident.begin_evict("during_chat").err(), Some(ResidencyProtection::Active));
    let now = Instant::now();
    resident.mark_used(now);
    resident.set_active(false, "chat_finished");
    assert_eq!(resident.last_used(), now);
    assert!(!resident.idle_expired(now, pool.idle_evict.unwrap_or_default()));
    let reason = resident.begin_evict("after_chat").err().unwrap();
    assert_ne!(reason, ResidencyProtection::CleanupUnconfirmed);
    assert_eq!(reason, ResidencyProtection::Pinned);
    drop(resident);
    pool.scheduler.release(slot);
}

#[test]
fn transport_failure_after_dispatch_keeps_the_existing_retry_contract() {
    let mut host = host(Ownership::Owned);
    OWNER.set(Ownership::NotListening);
    let failure = subject::backing_failure_envelope(&host, Some(0), "unreachable");
    assert_eq!(failure["error"], "unreachable; backing_engine_respawned");
    assert_eq!(failure["retryAfterMs"], 1);
    expect_transport(&host, 2);
    host.backing = Backing::Proxy { chat_url: "external-marker".into() };
    let Backing::Proxy { chat_url } = &host.backing else { unreachable!() };
    let proxy = subject::backing_failure_envelope(&host, None, "unreachable");
    assert_eq!(proxy["retryAfterMs"], BACKING_UNREACHABLE_RETRY_AFTER_MS);
    assert!(!proxy.to_string().contains(chat_url));
}
