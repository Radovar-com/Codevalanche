use super::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

// An odd-sized field, present once in a checkpoint and absent from the projection.
// Only count its copies on the thread answering the request.
const MARKER: usize = 131_071;
thread_local! { static COPIES: Cell<usize> = const { Cell::new(0) }; }
struct Observer;
#[global_allocator]
static ALLOCATOR: Observer = Observer;

// SAFETY: allocation and deallocation use System unchanged. The observer only
// touches a non-allocating thread-local integer.
unsafe impl GlobalAlloc for Observer {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() == MARKER {
            let _ = COPIES.try_with(|n| n.set(n.get() + 1));
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[test]
fn one_snapshot_for_delivery_and_stop() {
    let bank = Bank::new();
    let rt = bank.open();
    let key = "receipt-cost";
    std::fs::write(bank.actor_ledger().with_extension("hold"), b"hold").unwrap();
    let (status, reply) = bank.send_json(&rt, key);
    assert_eq!(status, 200, "{reply}");
    let run = run_id(&reply);
    bank.assert_receipt(&reply, key, run);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !std::fs::read_to_string(bank.actor_ledger())
        .unwrap_or_default()
        .contains("received")
    {
        assert!(Instant::now() < deadline);
        std::thread::park_timeout(Duration::from_millis(5));
    }
    rt.store
        .append(
            run,
            "run.checkpointed",
            &json!({"sample":"z".repeat(MARKER)}),
            NOW,
        )
        .unwrap();
    COPIES.with(|n| n.set(0));
    let events = rt.store.read_run_for_wire(run).unwrap();
    assert_eq!(
        COPIES.with(Cell::get),
        1,
        "calibrate against one journal read"
    );
    // The original read cloned each owned event a second time. Compare
    // both paths on the same checkpoint, including the complete prefix.
    let reference: Vec<_> = events.iter().map(|e| e.try_value().unwrap()).collect();
    let old_copies = COPIES.with(Cell::get);
    COPIES.with(|n| n.set(0));
    let owned = rt.store.read_run(run).unwrap();
    let new_copies = COPIES.with(Cell::get);
    assert!(owned.starts_with(&reference));
    assert_eq!((old_copies, new_copies), (2, 1));
    println!("read_run field={MARKER} copies={old_copies} -> {new_copies}");
    let mut retries = Vec::new();
    for _ in 0..31 {
        COPIES.with(|n| n.set(0));
        let start = Instant::now();
        let facts = rt.drive_received_send(&bank.ctx, run).unwrap();
        retries.push((start.elapsed().as_micros(), COPIES.with(Cell::get)));
        assert_eq!(json!(facts.claim_seq), reply["receipt"]["claimSeq"]);
        assert!(facts.terminal_seq.is_none());
    }
    retries.sort_unstable();
    println!(
        "live dispatch replay n=31 p50_us={} p95_us={} copies={}",
        retries[15].0, retries[29].0, retries[15].1
    );
    let mut samples = Vec::new();
    for _ in 0..31 {
        COPIES.with(|n| n.set(0));
        let start = Instant::now();
        let receipt = bank.lookup(&rt, key);
        samples.push((start.elapsed().as_micros(), COPIES.with(Cell::get)));
        assert_eq!(receipt["runId"], run);
        assert!(receipt["claimSeq"].is_number() && receipt["stopRequestedSeq"].is_null());
        assert_eq!(receipt["claimSeq"], reply["receipt"]["claimSeq"]);
    }
    samples.sort_unstable();
    println!(
        "live receipt events={} marker={MARKER} n=31 p50_us={} p95_us={} copies={}",
        events.len(),
        samples[15].0,
        samples[29].0,
        samples[15].1
    );

    rt.cancel_with_outcome(&bank.ctx, run, "user")
        .unwrap()
        .result
        .unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    let stopped = loop {
        let receipt = bank.lookup(&rt, key);
        assert!(receipt["stopRequestedSeq"].is_number(), "{receipt}");
        if receipt["stopConfirmedSeq"].is_number() {
            break receipt;
        }
        assert!(receipt["terminalSeq"].is_null(), "{receipt}");
        assert!(Instant::now() < until, "{receipt}");
        std::thread::park_timeout(Duration::from_millis(5));
    };
    let stop = rt.stop_facts(&bank.ctx, run).unwrap();
    assert!(
        stop.requested_seq.is_some() && stop.confirmed_seq.is_some(),
        "{stopped}"
    );
    assert_eq!(stopped["stopRequestedSeq"], json!(stop.requested_seq));
    assert_eq!(stopped["stopConfirmedSeq"], json!(stop.confirmed_seq));
    assert_eq!(stopped["terminalSeq"], stopped["stopConfirmedSeq"]);
    let (_, replay) = bank.send_json(&rt, key);
    assert_eq!(
        replay["receipt"]["stopConfirmedSeq"],
        stopped["stopConfirmedSeq"]
    );
    assert_eq!(replay["receipt"]["claimSeq"], stopped["claimSeq"]);
    assert_eq!(
        std::fs::read_to_string(bank.actor_ledger())
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert!(
        retries.iter().all(|(_, copies)| *copies <= 2)
            && samples.iter().all(|(_, copies)| *copies == 1),
        "{samples:?}"
    );
}

#[test]
fn studio_send_moves_the_input_from_one_authorized_window() {
    let bank = Bank::new();
    let rt = bank.open();
    let run = "run_input_cost";
    let key = "receipt-input";
    let mut body = bank.send_body(key, false);
    let mut input = body["send"]["toolInput"].take();
    input["prompt"] = json!("p".repeat(MARKER));
    let payload = json!({
        "actor":{"id":bank.ctx.projects.owner_id,"kind":"local_user"},
        "workspace":body["workspace"],"permissionSnapshot":[],"engine":body["engine"],
        "nativeRunBinding":{"runId":run,"userId":bank.ctx.projects.owner_id,
            "tenantId":bank.ctx.projects.tenant_id},
        "sendAdmissionKey":key,"studioSendV1":{"prompt":DISPLAY,"input":input}
    });
    rt.store.append(run, "run.started", &payload, NOW).unwrap();
    let expected = json!({
        "action":"request_tool","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolCallId":format!("external_{run}"),"toolInput":input
    });

    COPIES.with(|n| n.set(0));
    let window = rt.store.read_window_for_wire(run, 0, 1).unwrap().unwrap();
    assert_eq!(COPIES.with(Cell::get), 1, "one copy for the owned window");
    drop(window);

    // Reading the command consumes only the private snapshot, never the journal.
    let mut counts = Vec::new();
    for _ in 0..2 {
        COPIES.with(|n| n.set(0));
        let request = rt.received_send(&bank.ctx, run).unwrap().unwrap();
        counts.push(COPIES.with(Cell::get));
        assert_eq!(request, expected);
        assert_eq!(request.to_string(), expected.to_string());
    }
    assert_eq!(counts, [1, 1], "the input must not be reserialized");
}

#[test]
fn legacy_send_requires_a_verified_receipt_and_keeps_its_own_tool_fields() {
    use codevalanche_agent_control::{canonical_json, sha256_text};

    let bank = Bank::new();
    let rt = bank.open();
    let run = "run_legacy";
    let key = "receipt-legacy";
    let hash = sha256_text(key);
    let binding = json!({
        "runId":run,"userId":bank.ctx.projects.owner_id,"tenantId":bank.ctx.projects.tenant_id
    });
    let command = json!({"send":{
        "capabilityId":"fixture.read","providerId":"fixture","toolInput":{"text":"Bună"}
    }});
    let payload = json!({
        "actor":{"id":bank.ctx.projects.owner_id,"kind":"local_user"},
        "workspace":bank.send_body(key, false)["workspace"],"permissionSnapshot":[],
        "nativeRunBinding":binding,"sendAdmissionKey":key,"admissionRequestId":format!("send_{hash}"),
        "admissionRequestHash":sha256_text(&canonical_json(&command))
    });
    rt.store.append(run, "run.started", &payload, NOW).unwrap();
    let dir = rt.store.journal_root().join("studio-send");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{hash}.json"));
    let mut record = json!({"binding":binding,"command":command,"received":false});
    let read = |record: &Value| {
        std::fs::write(&path, record.to_string()).unwrap();
        rt.received_send(&bank.ctx, run)
    };
    assert_eq!(read(&record).unwrap(), None);
    record["received"] = json!(true);
    let expected = json!({
        "action":"request_tool","capabilityId":"fixture.read","providerId":"fixture",
        "toolCallId":format!("external_{run}"),"toolInput":{"text":"Bună"}
    });
    assert_eq!(read(&record).unwrap().unwrap().to_string(), expected.to_string());
    record["command"]["send"]["toolInput"] = Value::Null;
    assert_eq!(read(&record).unwrap_err().code, "send_command_mismatch");
}
