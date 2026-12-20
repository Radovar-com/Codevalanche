use codevalanche_desktop_shell::proxy::http_ingress::live_state::{
    names_live_state, register_for, LiveKey, LiveRead, LiveStateRegister, HEARTBEAT, LEASE,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

const GENERATION: &str = "4b1c8f0e-3f7a-4d55-9a57-6f1b2a0c9d11";
const PID: u32 = 4242;

fn fence(key: &str, seq: u64) -> Value {
    json!({"kind":"liveStateFence","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key,"seq":seq})
}
/// A settle Node sent as the generation started.
fn settle(key: &str, seq: u64, value: Value) -> Value {
    settle_at(key, seq, value, 0)
}
fn settle_at(key: &str, seq: u64, value: Value, sent_at_ms: u64) -> Value {
    json!({"kind":"liveStateSettle","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key,"seq":seq,"value":value,"sentAtMs":sent_at_ms})
}
/// A lease Node sent `sent` after the generation started.
fn lease(seqs: Value, sent: Duration) -> Value {
    json!({"kind":"liveStateLease","protocolVersion":1,"generation":GENERATION,"pid":PID,"seqs":seqs,"sentAtMs":sent.as_millis() as u64})
}
fn ok() -> (u16, Value) {
    (200, json!({"ok":true}))
}
fn extended(keys: &[&str]) -> (u16, Value) {
    (200, json!({"ok":true,"extended":keys}))
}
/// A register whose generation the shell installed at `now`.
fn current(now: Instant) -> LiveStateRegister {
    let register = LiveStateRegister::default();
    register.begin_generation_at(GENERATION, now);
    register
}
/// journalPreparation published as `ready` at seq 1.
fn published(now: Instant) -> LiveStateRegister {
    let register = current(now);
    assert_eq!(register.apply(&fence("journalPreparation", 1), now), ok());
    assert_eq!(
        register.apply(&settle("journalPreparation", 1, json!("ready")), now),
        ok()
    );
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now),
        Some(LiveRead {
            seq: 1,
            value: json!("ready")
        })
    );
    register
}

#[test]
fn fence_then_settle_then_read() {
    let now = Instant::now();
    let register = current(now);
    for key in LiveKey::ALL {
        assert_eq!(
            register.read(key, now),
            None,
            "{} starts unknown",
            key.name()
        );
    }
    assert_eq!(register.apply(&fence("journalPreparation", 1), now), ok());
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert_eq!(
        register.apply(&settle("journalPreparation", 1, json!("preparing")), now),
        ok()
    );
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now).unwrap(),
        LiveRead {
            seq: 1,
            value: json!("preparing")
        }
    );
    // A fence is in force the moment it is acknowledged.
    assert_eq!(register.apply(&fence("journalPreparation", 2), now), ok());
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert_eq!(
        register.apply(&settle("journalPreparation", 2, json!("ready")), now),
        ok()
    );
    assert_eq!(
        register
            .read(LiveKey::JournalPreparation, now)
            .unwrap()
            .value,
        "ready"
    );
    // Keys are independent.
    assert_eq!(
        register.read(LiveKey::PhoneCompanionRemoteDisabled, now),
        None
    );
    assert_eq!(
        register.apply(&fence("phoneCompanionRemoteDisabled", 1), now),
        ok()
    );
    assert_eq!(
        register.apply(&settle("phoneCompanionRemoteDisabled", 1, json!(true)), now),
        ok()
    );
    assert_eq!(
        register
            .read(LiveKey::PhoneCompanionRemoteDisabled, now)
            .unwrap()
            .value,
        true
    );
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now).unwrap().seq,
        2
    );
    // A settle retried after its answer was lost is the same answer.
    assert_eq!(
        register.apply(&settle("journalPreparation", 2, json!("ready")), now),
        ok()
    );
}

#[test]
fn a_stale_seq_is_ignored() {
    let now = Instant::now();
    let register = published(now);
    let stale = |answer: (u16, Value)| {
        assert_eq!(answer.0, 409, "{answer:?}");
        assert_eq!(answer.1, json!({"ok":false,"error":"live_state_seq_stale"}));
    };
    // An old fence, settle or lease never moves a settled value.
    stale(register.apply(&fence("journalPreparation", 1), now));
    stale(register.apply(&settle("journalPreparation", 1, json!("failed")), now));
    stale(register.apply(&settle("journalPreparation", 2, json!("failed")), now));
    assert_eq!(
        register
            .read(LiveKey::JournalPreparation, now)
            .unwrap()
            .value,
        "ready"
    );
    // A settle of another seq than the fence in force is refused.
    assert_eq!(register.apply(&fence("journalPreparation", 5), now), ok());
    stale(register.apply(&settle("journalPreparation", 4, json!("failed")), now));
    stale(register.apply(&settle("journalPreparation", 6, json!("failed")), now));
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    // A fence repeated while it is still in force is acknowledged again.
    assert_eq!(register.apply(&fence("journalPreparation", 5), now), ok());
    assert_eq!(
        register.apply(&settle("journalPreparation", 5, json!("failed")), now),
        ok()
    );
    // A retried settle cannot change the value it settled.
    stale(register.apply(&settle("journalPreparation", 5, json!("ready")), now));
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now).unwrap(),
        LiveRead {
            seq: 5,
            value: json!("failed")
        }
    );
    // A lease for an old seq does not extend the current value.
    let later = LEASE - Duration::from_millis(1);
    assert_eq!(
        register.apply(&lease(json!({"journalPreparation":1}), later), now + later),
        extended(&[])
    );
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now + LEASE),
        None
    );
}

#[test]
fn a_lease_keeps_a_value_readable_and_its_expiry_forgets_it() {
    let now = Instant::now();
    let register = published(now);
    let edge = now + LEASE;
    assert!(register
        .read(LiveKey::JournalPreparation, edge - Duration::from_millis(1))
        .is_some());
    assert_eq!(register.read(LiveKey::JournalPreparation, edge), None);
    let heartbeat = now + LEASE / 3;
    assert_eq!(
        register.apply(
            &lease(json!({"journalPreparation":1}), LEASE / 3),
            heartbeat
        ),
        extended(&["journalPreparation"])
    );
    assert!(register.read(LiveKey::JournalPreparation, edge).is_some());
    assert_eq!(
        register.read(LiveKey::JournalPreparation, heartbeat + LEASE),
        None,
        "a lease expiry forces unknown"
    );
    // A lease never revives an expired value: Node may have waited it out.
    let expired = heartbeat + LEASE;
    assert_eq!(
        register.apply(
            &lease(json!({"journalPreparation":1}), expired - now),
            expired
        ),
        extended(&[]),
        "Node is told, and settles the key again"
    );
    assert_eq!(register.read(LiveKey::JournalPreparation, expired), None);
    // Nor does a retried settle.
    assert_eq!(
        register
            .apply(&settle("journalPreparation", 1, json!("ready")), expired)
            .0,
        409
    );
    assert_eq!(register.read(LiveKey::JournalPreparation, expired), None);
    // Nor does it settle a fenced key.
    let register = published(now);
    assert_eq!(register.apply(&fence("journalPreparation", 2), now), ok());
    assert_eq!(
        register.apply(&lease(json!({"journalPreparation":2}), Duration::ZERO), now),
        extended(&[])
    );
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
}

#[test]
fn rotation_exit_and_absence_of_a_generation_force_unknown() {
    let now = Instant::now();
    // Node dormant (demand mode): no generation, nothing readable, nothing accepted.
    let register = LiveStateRegister::default();
    let refused = register.apply(&fence("journalPreparation", 1), now);
    assert_eq!(refused.0, 403);
    assert_eq!(refused.1["error"], "backend_generation_stale");
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);

    // A generation rotation.
    let register = published(now);
    register.begin_generation("0f2d7c4e-8a51-4c3b-b6a2-1d9e5f7a3c20");
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    let stale = register.apply(&settle("journalPreparation", 1, json!("ready")), now);
    assert_eq!(stale.0, 403);
    assert_eq!(stale.1["error"], "backend_generation_stale");

    // A supervisor exit or spawn ends the current generation.
    let register = published(now);
    register.end_generation("0f2d7c4e-8a51-4c3b-b6a2-1d9e5f7a3c20");
    assert!(
        register.read(LiveKey::JournalPreparation, now).is_some(),
        "an older generation's end leaves the current one alone"
    );
    register.end_generation(GENERATION);
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert_eq!(register.apply(&fence("journalPreparation", 2), now).0, 403);

    // The same generation installed again starts from nothing.
    register.begin_generation(GENERATION);
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert_eq!(register.apply(&fence("journalPreparation", 1), now), ok());
}

#[test]
fn an_unprocessable_message_forces_unknown() {
    let now = Instant::now();
    let mut broken = Vec::new();
    let mut extra = fence("journalPreparation", 2);
    extra["path"] = json!("power.publishActivity");
    broken.push(extra);
    broken.push(json!({"kind":"liveStateFence"}));
    broken.push(
        json!({"kind":"liveStateUnknown","protocolVersion":1,"generation":GENERATION,"pid":PID}),
    );
    let mut version = fence("journalPreparation", 2);
    version["protocolVersion"] = json!(2);
    broken.push(version);
    broken.push(fence("unknownKey", 2));
    broken.push(fence("journalPreparation", 0));
    let mut negative = fence("journalPreparation", 2);
    negative["seq"] = json!(-1);
    broken.push(negative);
    let mut fractional = fence("journalPreparation", 2);
    fractional["seq"] = json!(2.5);
    broken.push(fractional);
    let mut pid = fence("journalPreparation", 2);
    pid["pid"] = json!(0);
    broken.push(pid);
    broken.push(settle("journalPreparation", 2, json!("not_configured")));
    broken.push(settle("phoneCompanionRemoteDisabled", 2, json!("true")));
    broken.push(settle("icuProfile", 2, json!([])));
    broken.push(lease(json!({"unknownKey":1}), Duration::ZERO));
    broken.push(lease(json!([1]), Duration::ZERO));
    // A value-holding message without its send time, or sent in the shell's future.
    let mut untimed = settle("journalPreparation", 2, json!("ready"));
    untimed.as_object_mut().unwrap().remove("sentAtMs");
    broken.push(untimed);
    let mut untimed = lease(json!({"journalPreparation":1}), Duration::ZERO);
    untimed.as_object_mut().unwrap().remove("sentAtMs");
    broken.push(untimed);
    broken.push(lease(json!({"journalPreparation":1}), Duration::from_millis(1)));
    let mut fenced_time = fence("journalPreparation", 2);
    fenced_time["sentAtMs"] = json!(0);
    broken.push(fenced_time);
    for message in &broken {
        let register = published(now);
        let answer = register.apply(message, now);
        assert_eq!(answer.0, 400, "{message}");
        assert_eq!(
            answer.1,
            json!({"ok":false,"error":"live_state_message_invalid"})
        );
        assert_eq!(
            register.read(LiveKey::JournalPreparation, now),
            None,
            "{message}"
        );
    }

    // The lifecycle lane hands a body to the register only when it names live state.
    let register = published(now);
    assert_eq!(
        register.handle_callback(br#"{"action":"operation","request":{}}"#, now),
        None
    );
    assert_eq!(
        register.handle_callback(
            br#"{"action":"spawnProcess","request":{"argv":["liveState"]}}"#,
            now
        ),
        None
    );
    assert_eq!(
        register.handle_callback(br#"{"action":"spawnProcess","note":"liveStateFence"}"#, now),
        None
    );
    assert!(register.read(LiveKey::JournalPreparation, now).is_some());
    let body = serde_json::to_vec(&fence("journalPreparation", 2)).unwrap();
    assert_eq!(register.handle_callback(&body, now), Some(ok()));
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    // Not JSON at all, but it names a live-state kind: forget and let the
    // lifecycle lane refuse it.
    let register = published(now);
    assert_eq!(
        register.handle_callback(br#"{"kind":"liveStateSettle","seq":"#, now),
        None
    );
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert!(names_live_state(br#"{"kind":"liveStateLease""#));
    assert!(!names_live_state(br#"{"action":"operation"}"#));
    let register = published(now);
    register.invalidate_all();
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
}

#[test]
fn an_invalidation_never_brings_back_an_older_seq() {
    let now = Instant::now();
    let register = published(now);
    assert_eq!(register.apply(&fence("journalPreparation", 2), now), ok());
    register.invalidate_all();
    // Replaying an older fence and settle must not resurrect seq 1 or 2.
    for seq in [1, 2] {
        assert_eq!(
            register.apply(&fence("journalPreparation", seq), now).0,
            409
        );
        assert_eq!(
            register
                .apply(&settle("journalPreparation", seq, json!("ready")), now)
                .0,
            409
        );
    }
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    assert_eq!(register.apply(&fence("journalPreparation", 3), now), ok());
    assert_eq!(
        register.apply(&settle("journalPreparation", 3, json!("failed")), now),
        ok()
    );
    assert_eq!(
        register.read(LiveKey::JournalPreparation, now).unwrap().seq,
        3
    );
}

#[test]
fn a_second_publisher_process_forces_unknown() {
    let now = Instant::now();
    let register = published(now);
    let mut other = fence("journalPreparation", 2);
    other["pid"] = json!(PID + 1);
    let answer = register.apply(&other, now);
    assert_eq!(answer.0, 403);
    assert_eq!(answer.1["error"], "live_state_pid_stale");
    assert_eq!(register.read(LiveKey::JournalPreparation, now), None);
    // The first publisher stays bound for the generation.
    assert_eq!(register.apply(&fence("journalPreparation", 2), now), ok());
    // A new generation binds whichever process speaks first.
    register.begin_generation("0f2d7c4e-8a51-4c3b-b6a2-1d9e5f7a3c20");
    let mut next = fence("journalPreparation", 1);
    next["generation"] = json!("0f2d7c4e-8a51-4c3b-b6a2-1d9e5f7a3c20");
    next["pid"] = json!(PID + 1);
    assert_eq!(register.apply(&next, now), ok());
}

#[test]
fn a_fresh_read_counts_from_the_latest_send_not_the_lease() {
    let now = Instant::now();
    let register = published(now);
    let max_age = HEARTBEAT * 2;
    let key = LiveKey::JournalPreparation;
    let stale = now + max_age;
    assert!(register
        .read_fresh(key, stale - Duration::from_millis(1), max_age)
        .is_some());
    // The lease still holds the value; a fresh read no longer does.
    assert!(register.read(key, stale).is_some());
    assert_eq!(register.read_fresh(key, stale, max_age), None);
    // A heartbeat counts from its own send.
    assert_eq!(
        register.apply(&lease(json!({"journalPreparation":1}), HEARTBEAT), stale),
        extended(&["journalPreparation"])
    );
    let renewed = now + HEARTBEAT + max_age;
    assert!(register
        .read_fresh(key, renewed - Duration::from_millis(1), max_age)
        .is_some());
    assert_eq!(register.read_fresh(key, renewed, max_age), None);
    // A bound at or past the lease is the lease.
    for bound in [LEASE, LEASE * 2] {
        assert_eq!(
            register.read_fresh(key, renewed, bound),
            register.read(key, renewed)
        );
    }
}

#[test]
fn the_frozen_wire_examples_are_accepted() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/astra131/live-state-messages.json"
    ))
    .unwrap();
    assert_eq!(
        LEASE,
        Duration::from_millis(fixture["leaseMs"].as_u64().unwrap())
    );
    assert_eq!(
        HEARTBEAT,
        Duration::from_millis(fixture["heartbeatMs"].as_u64().unwrap())
    );
    let now = Instant::now();
    let register = current(now);
    let example = |kind: &str| {
        let mut message = fixture["messages"][kind]["example"].clone();
        message["generation"] = json!(GENERATION);
        message
    };
    assert_eq!(register.apply(&example("liveStateFence"), now), ok());
    assert_eq!(register.apply(&example("liveStateSettle"), now), ok());
    let mut phone = example("liveStateFence");
    phone["key"] = json!("phoneCompanionRemoteDisabled");
    phone["seq"] = json!(3);
    assert_eq!(register.apply(&phone, now), ok());
    phone["kind"] = json!("liveStateSettle");
    phone["value"] = json!(false);
    phone["sentAtMs"] = json!(0);
    assert_eq!(register.apply(&phone, now), ok());
    let heartbeat = now + LEASE / 2;
    assert_eq!(
        example("liveStateLease")["sentAtMs"],
        (LEASE / 2).as_millis() as u64
    );
    assert_eq!(
        register.apply(&example("liveStateLease"), heartbeat),
        extended(&["journalPreparation", "phoneCompanionRemoteDisabled"])
    );
    let edge = now + LEASE;
    assert_eq!(
        register.read(LiveKey::JournalPreparation, edge).unwrap(),
        LiveRead {
            seq: 7,
            value: json!("ready")
        }
    );
    assert_eq!(
        register
            .read(LiveKey::PhoneCompanionRemoteDisabled, edge)
            .unwrap(),
        LiveRead {
            seq: 3,
            value: json!(false)
        }
    );
    // Every value the fixture lists for a key is accepted.
    let register = current(now);
    for (key, values) in fixture["keys"].as_object().unwrap() {
        let mut seq = 10;
        let values = match values["values"].as_array() {
            Some(values) => values.clone(),
            None => vec![json!({"icu":"fixture"})],
        };
        for value in values {
            seq += 1;
            assert_eq!(register.apply(&fence(key, seq), now), ok(), "{key}");
            assert_eq!(
                register.apply(&settle(key, seq, value.clone()), now),
                ok(),
                "{key} {value}"
            );
        }
    }
}

#[test]
fn one_register_per_proxy_origin() {
    let origin = "http://127.0.0.1:41399";
    let first = register_for(origin);
    let second = register_for(origin);
    assert!(Arc::ptr_eq(&first, &second));
    assert!(!Arc::ptr_eq(
        &first,
        &register_for("http://127.0.0.1:41398")
    ));
    first.begin_generation(GENERATION);
    let now = Instant::now();
    assert_eq!(second.apply(&fence("journalPreparation", 1), now), ok());
    assert_eq!(
        first.apply(&settle("journalPreparation", 1, json!("ready")), now),
        ok()
    );
    assert!(register_for(origin)
        .read(LiveKey::JournalPreparation, now)
        .is_some());
    drop((first, second));
    assert_eq!(
        register_for(origin).read(LiveKey::JournalPreparation, now),
        None,
        "a register nobody holds is gone"
    );
}

/// Loom-style loop: after a fence is acknowledged no read, however it is
/// interleaved, returns the value from before that fence.
#[test]
fn no_read_returns_the_pre_fence_value_after_the_fence_ack() {
    const ROUNDS: u64 = 10_000;
    let started_at = Instant::now();
    let register = Arc::new(current(started_at));
    let acked = Arc::new(AtomicU64::new(0));
    let reads = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let reader = {
        let (register, acked, reads, done) =
            (register.clone(), acked.clone(), reads.clone(), done.clone());
        thread::spawn(move || {
            let (mut unsettled, mut settled) = (0u64, 0u64);
            while !done.load(Ordering::SeqCst) {
                let fenced = acked.load(Ordering::SeqCst);
                match register.read(LiveKey::PhoneCompanionRemoteDisabled, Instant::now()) {
                    Some(read) => {
                        assert!(
                            read.seq >= fenced,
                            "read seq {} after the ack of fence {fenced}",
                            read.seq
                        );
                        assert_eq!(read.value, json!(read.seq % 2 == 0));
                        settled += 1;
                    }
                    None => unsettled += 1,
                }
                reads.fetch_add(1, Ordering::SeqCst);
            }
            (unsettled, settled)
        })
    };
    // Each step waits for two whole reads, so every state is observed.
    let observe = || {
        let start = reads.load(Ordering::SeqCst);
        while reads.load(Ordering::SeqCst) < start + 2 {
            std::hint::spin_loop();
            thread::yield_now();
        }
    };
    for seq in 1..=ROUNDS {
        let now = Instant::now();
        assert_eq!(
            register.apply(&fence("phoneCompanionRemoteDisabled", seq), now),
            ok()
        );
        acked.store(seq, Ordering::SeqCst);
        observe();
        assert_eq!(
            register.apply(
                &settle_at(
                    "phoneCompanionRemoteDisabled",
                    seq,
                    json!(seq % 2 == 0),
                    (now - started_at).as_millis() as u64
                ),
                now
            ),
            ok()
        );
        observe();
    }
    done.store(true, Ordering::SeqCst);
    let (unsettled, settled) = reader.join().unwrap();
    assert!(
        unsettled >= ROUNDS && settled >= ROUNDS,
        "both states were read: {unsettled} unsettled, {settled} settled"
    );
}

/// A message Node gave up on may land at any time: the value it carries is
/// held only for a lease from when Node sent it, so after Node waited that
/// lease out it can never be answered natively.
#[test]
fn a_late_settle_or_lease_holds_nothing_past_its_send_time_lease() {
    let now = Instant::now();
    let register = current(now);
    assert_eq!(register.apply(&fence("journalPreparation", 1), now), ok());
    // Sent one second in, delivered after the lease Node counts from then.
    let landed = now + Duration::from_secs(1) + LEASE;
    assert_eq!(
        register.apply(
            &settle_at("journalPreparation", 1, json!("ready"), 1_000),
            landed
        ),
        ok()
    );
    assert_eq!(register.read(LiveKey::JournalPreparation, landed), None);
    // A lease landing in its own lease extends only up to it.
    let register = published(now);
    let sent = Duration::from_secs(4);
    assert_eq!(
        register.apply(
            &lease(json!({"journalPreparation":1}), sent),
            now + sent + Duration::from_secs(5)
        ),
        extended(&["journalPreparation"])
    );
    let until = now + sent + LEASE;
    assert!(register
        .read(LiveKey::JournalPreparation, until - Duration::from_millis(1))
        .is_some());
    assert_eq!(register.read(LiveKey::JournalPreparation, until), None);
    // An older lease landing after a newer one never shortens it.
    assert_eq!(
        register.apply(&lease(json!({"journalPreparation":1}), Duration::from_secs(2)), now + sent),
        extended(&["journalPreparation"])
    );
    assert!(register
        .read(LiveKey::JournalPreparation, until - Duration::from_millis(1))
        .is_some());
}

/// After any invalidation, the next lease tells Node which keys the shell no
/// longer holds, so native answers come back instead of relaying for good.
#[test]
fn a_lease_names_the_keys_it_extended() {
    let now = Instant::now();
    let register = published(now);
    assert_eq!(register.apply(&fence("phoneCompanionRemoteDisabled", 1), now), ok());
    assert_eq!(
        register.apply(&settle("phoneCompanionRemoteDisabled", 1, json!(false)), now),
        ok()
    );
    let both = json!({"journalPreparation":1,"phoneCompanionRemoteDisabled":1});
    assert_eq!(
        register.apply(&lease(both.clone(), Duration::ZERO), now),
        extended(&["journalPreparation", "phoneCompanionRemoteDisabled"])
    );
    register.invalidate_all();
    assert_eq!(
        register.apply(&lease(both.clone(), Duration::ZERO), now),
        extended(&[])
    );
    // Node fences and settles the keys again, and the next lease holds them.
    assert_eq!(register.apply(&fence("journalPreparation", 2), now), ok());
    assert_eq!(
        register.apply(&settle("journalPreparation", 2, json!("ready")), now),
        ok()
    );
    assert_eq!(
        register.apply(
            &lease(json!({"journalPreparation":2,"phoneCompanionRemoteDisabled":1}), Duration::ZERO),
            now
        ),
        extended(&["journalPreparation"])
    );
    assert!(register.read(LiveKey::JournalPreparation, now).is_some());
    // A register is read by a proxy only once one says so.
    assert!(!register.read_by_proxy());
    register.mark_read_by_proxy();
    assert!(register.read_by_proxy());
}
