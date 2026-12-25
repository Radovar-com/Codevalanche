use super::*;

fn send(at: &Value, mut intent: Value) -> Value {
    intent["conversationId"] = json!("default");
    intent["expectedGeneration"] = at["queueGeneration"].clone();
    intent["expectedSequence"] = at["sequence"].clone();
    intent
}

#[test]
fn edit_keeps_place_files_and_stop_until_one_corrected_claim() {
    let (_temp, c, m) = fixture();
    let owner = Arc::new(Owners::default());
    let service = runtime(owner.clone());
    let read = || workspace::queue::read(&c, &m, "default").unwrap();
    let post = |at: &Value, intent: Value| {
        service.dispatch(&c, request(&m, "POST", "prompt-queue", send(at, intent)))
    };
    let mut payload = pause_reason_payload(&c, "draft");
    payload["body"] = json!("hello\n\ncontext");
    payload["displayBody"] = json!("hello");
    payload["attachments"] = json!([{"id":"image1","localId":"l1","batchId":"b1","fileName":"pic.png","mimeType":"image/png","kind":"image","sizeBytes":5,"previewUrl":null,"status":"ready","error":null}]);
    payload["attachmentBatchId"] = json!("b1");
    let start = pause_reason_step(
        &c,
        &m,
        &owner,
        &read(),
        json!({"kind":"enqueue","idempotencyKey":"q1","priority":"back","payload":payload}),
    );
    let at = pause_reason_step(
        &c,
        &m,
        &owner,
        &start,
        json!({"kind":"enqueue","idempotencyKey":"q2","priority":"back","payload":pause_reason_payload(&c,"next")}),
    );
    let row = &at["rows"][0]["rowId"];
    let claim = json!({"kind":"claim","idempotencyKey":"claim","rowId":row,"claimId":"claim1","claimantId":"client"});
    let begin =
        json!({"kind":"begin_edit","idempotencyKey":"begin","rowId":row,"expectedRowRevision":1});
    owner.occupied.store(true, Ordering::SeqCst);
    let clock = std::time::Instant::now();
    let result = post(&at, begin.clone());
    println!(
        "confirm edit {:?}, status {}",
        clock.elapsed(),
        result.status
    );
    assert_eq!(result.status, 200, "{}", result.body);
    let editing = read();
    assert_eq!(editing["rows"][0]["editing"], true);
    assert_eq!(editing["rows"][0]["revision"], 2);
    owner.occupied.store(false, Ordering::SeqCst);
    assert_ne!(post(&at, claim.clone()).status, 200);
    assert_ne!(post(&editing, claim.clone()).status, 200);
    let mut bypass = claim.clone();
    bypass["rowId"] = editing["rows"][1]["rowId"].clone();
    assert_ne!(post(&editing, bypass).status, 200);
    let steer = send(
        &editing,
        json!({"kind":"reserve_steer","idempotencyKey":"steer","rowId":row,"promptId":"draft","runId":"r","deliveryId":"d","steerId":"s"}),
    );
    assert!(workspace::queue::apply(&c, &m, "default", &steer, owner.as_ref()).is_err());
    // Another window must not release this edit using an older or missing row revision.
    for command in [
        json!({"kind":"cancel_edit","rowId":row,"expectedRowRevision":1,"idempotencyKey":"stale"}),
        json!({"kind":"remove","rowId":row,"idempotencyKey":"legacy-remove"}),
        json!({"kind":"save_edit","rowId":row,"expectedRowRevision":2,"payload":"  ","idempotencyKey":"empty"}),
        json!({"kind":"save_edit","rowId":row,"expectedRowRevision":2,"payload":payload,"idempotencyKey":"forged"}),
        json!({"kind":"edit","rowId":row,"expectedRowRevision":2,"payload":payload,"idempotencyKey":"legacy-edit"}),
    ] {
        assert_ne!(post(&editing, command).status, 200);
        assert_eq!(read(), editing);
    }
    let paused = pause_reason_step(
        &c,
        &m,
        &owner,
        &editing,
        json!({"kind":"pause","idempotencyKey":"stop"}),
    );
    let save = json!({"kind":"save_edit","idempotencyKey":"save","rowId":row,"expectedRowRevision":2,"payload":"corrected"});
    assert_ne!(post(&editing, save.clone()).status, 200);
    let mut denied = c.clone();
    denied.authorization = Some(Arc::new(DenyWrites));
    let attempt = send(&paused, save.clone());
    assert_eq!(
        service
            .dispatch(
                &denied,
                request(&m, "POST", "prompt-queue", attempt.clone())
            )
            .status,
        403
    );
    let mut wrong = attempt;
    let other = workspace::queue::read(&c, &m, "other").unwrap();
    wrong["conversationId"] = json!("other");
    wrong["expectedSequence"] = other["sequence"].clone();
    wrong["expectedGeneration"] = other["queueGeneration"].clone();
    assert_ne!(
        service
            .dispatch(&c, request(&m, "POST", "prompt-queue", wrong))
            .status,
        200
    );
    assert_eq!(workspace::queue::read(&c, &m, "other").unwrap(), other);
    assert_eq!(read(), paused);
    assert_eq!(post(&paused, save.clone()).status, 200);
    let saved = read();
    assert_eq!(saved["dispatchPauseReason"], "stopped");
    assert_eq!(saved["rows"][0]["rowId"], *row);
    assert_eq!(
        saved["rows"][0]["payload"]["attachments"],
        payload["attachments"]
    );
    assert_eq!(saved["rows"][0]["payload"]["displayBody"], "corrected");
    assert_eq!(saved["rows"][0]["payload"]["body"], "corrected\n\ncontext");
    assert_ne!(
        saved["rows"][0]["snapshotSha256"],
        at["rows"][0]["snapshotSha256"]
    );
    assert_eq!(post(&paused, save).status, 200);
    assert_eq!(read(), saved);
    assert_ne!(post(&saved, claim.clone()).status, 200);
    assert_ne!(
        post(
            &saved,
            json!({"kind":"remove","idempotencyKey":"old","rowId":row,"expectedRowRevision":2})
        )
        .status,
        200
    );
    let active = pause_reason_step(
        &c,
        &m,
        &owner,
        &saved,
        json!({"kind":"resume","idempotencyKey":"resume"}),
    );
    assert_eq!(post(&active, claim.clone()).status, 200);
    assert_eq!(post(&active, claim).status, 200);
    let taken = read();
    assert_eq!(taken["claims"].as_array().unwrap().len(), 1);
    assert_eq!(
        taken["claims"][0]["payload"]["body"],
        "corrected\n\ncontext"
    );
    assert_ne!(
        post(
            &taken,
            json!({"kind":"begin_edit","idempotencyKey":"late","rowId":row,"expectedRowRevision":4})
        )
        .status,
        200
    );
    assert_ne!(post(&taken,json!({"kind":"remove","idempotencyKey":"late-remove","rowId":row,"expectedRowRevision":4})).status,200);
    assert_eq!(read(), taken);
}

#[test]
fn two_windows_race_to_edit_or_claim_and_withdraw_is_durable() {
    for kind in ["begin_edit", "remove"] {
        let (_temp, c, m) = fixture();
        let owner = Owners::default();
        let read = || workspace::queue::read(&c, &m, "default").unwrap();
        let at = pause_reason_step(
            &c,
            &m,
            &owner,
            &read(),
            json!({"kind":"enqueue","idempotencyKey":"new","priority":"back","payload":pause_reason_payload(&c,"first")}),
        );
        let row = &at["rows"][0]["rowId"];
        let left = send(
            &at,
            json!({"kind":kind,"idempotencyKey":"left","rowId":row,"expectedRowRevision":1}),
        );
        let right = send(
            &at,
            json!({"kind":"claim","idempotencyKey":"right","rowId":row,"claimantId":"client","claimId":"claim"}),
        );
        let barrier = std::sync::Barrier::new(2);
        let run = |intent: &Value| {
            barrier.wait();
            workspace::queue::apply(&c, &m, "default", intent, &owner)
        };
        let (a, b) = std::thread::scope(|s| {
            let a = s.spawn(|| run(&left));
            let b = run(&right);
            (a.join().unwrap(), b)
        });
        assert_ne!(a.is_ok(), b.is_ok(), "{a:?} {b:?}");
        let after = read();
        println!("{kind} won={} claim won={}", a.is_ok(), b.is_ok());
        if b.is_ok() {
            assert_eq!(after["claims"][0]["payload"]["body"], "hello");
        } else if kind == "remove" {
            assert!(after["rows"].as_array().unwrap().is_empty());
        } else {
            assert_eq!(after["rows"][0]["editing"], true);
        }
    }
}

#[test]
fn cancel_edit_restores_order_and_withdraw_prevents_claim() {
    let (_temp, c, m) = fixture();
    let owner = Owners::default();
    let read = || workspace::queue::read(&c, &m, "default").unwrap();
    let step = |i: Value| pause_reason_step(&c, &m, &owner, &read(), i);
    for id in ["first", "second"] {
        step(
            json!({"kind":"enqueue","priority":"back","idempotencyKey":id,"payload":pause_reason_payload(&c,id)}),
        );
    }
    let can_fold = |s: &Value| {
        workspace::queue_coalesce::plan(s["rows"].as_array().unwrap(), 0, &c.owner_id).is_some()
    };
    assert!(can_fold(&read()));
    let row = read()["rows"][1]["rowId"].clone();
    step(json!({"kind":"begin_edit","idempotencyKey":"hold","rowId":row,"expectedRowRevision":1}));
    assert!(!can_fold(&read()));
    step(
        json!({"kind":"cancel_edit","idempotencyKey":"cancel","rowId":row,"expectedRowRevision":2}),
    );
    let before = read();
    assert_eq!(before["rows"][1]["payload"]["body"], "hello");
    assert_ne!(before["rows"][1]["editing"], true);
    assert!(can_fold(&before));
    step(json!({"kind":"remove","idempotencyKey":"withdraw","rowId":row,"expectedRowRevision":3}));
    assert_eq!(read()["rows"].as_array().unwrap().len(), 1);
    assert_eq!(read()["rows"][0]["payload"]["id"], "first");
    assert!(workspace::queue::apply(&c,&m,"default",&send(&read(),json!({"kind":"claim","rowId":row,"claimId":"c","claimantId":"a","idempotencyKey":"depart"})),&owner).is_err());
}

#[test]
fn second_message_stays_reserved_when_first_completes_or_is_stopped() {
    for stopped in [false, true] {
        let (_temp, c, m) = fixture();
        let owner = Owners::default();
        let read = || workspace::queue::read(&c, &m, "default").unwrap();
        let started = pause_reason_started(&c, &m, &owner);
        let row = &started["rows"][0]["rowId"];
        let step = |at: &Value, i: Value| pause_reason_step(&c, &m, &owner, at, i);
        let begin = json!({"kind":"begin_edit","rowId":row,"expectedRowRevision":1,"idempotencyKey":"hold"});
        let editing = step(&started, begin);
        let done = if stopped {
            *owner.status.lock().unwrap() = Some(QueueRunStatus::Cancelled);
            pause_reason_release(&c, &m, &owner, &editing)
        } else {
            *owner.status.lock().unwrap() = Some(QueueRunStatus::Completed);
            step(
                &editing,
                json!({"kind":"complete_claim","rowId":started["claims"][0]["rowId"],"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1","idempotencyKey":"complete"}),
            )
        };
        assert_eq!(done["rows"][0]["editing"], true);
        let claim = json!({"kind":"claim","claimId":"claim-b","rowId":row,"claimantId":"client-b","idempotencyKey":"take"});
        assert!(
            workspace::queue::apply(&c, &m, "default", &send(&done, claim.clone()), &owner)
                .is_err()
        );
        let reopened = step(
            &read(),
            json!({"kind":"begin_edit","rowId":row,"expectedRowRevision":2,"idempotencyKey":"reopen"}),
        );
        let mut save = json!({"kind":"save_edit","rowId":row,"expectedRowRevision":2,"payload":"edited second","idempotencyKey":"save"});
        assert!(
            workspace::queue::apply(&c, &m, "default", &send(&reopened, save.clone()), &owner)
                .is_err()
        );
        save["expectedRowRevision"] = json!(3);
        let saved = step(&read(), save);
        assert_eq!(saved["dispatchPaused"], stopped);
        if stopped {
            assert_eq!(saved["dispatchPauseReason"], "stopped");
            assert!(
                workspace::queue::apply(&c, &m, "default", &send(&saved, claim), &owner).is_err()
            );
        } else {
            let claimed = step(&saved, claim);
            assert_eq!(claimed["claims"][0]["payload"]["body"], "edited second");
            assert!(claimed["rows"].as_array().unwrap().is_empty());
        }
    }
}

#[test]
fn repeated_reservations_confirm_the_persisted_revision() {
    let (_temp, c, m) = fixture();
    let owner = Arc::new(Owners::default());
    let service = runtime(owner.clone());
    let read = || workspace::queue::read(&c, &m, "default").unwrap();
    let mut at = pause_reason_started(&c, &m, &owner);
    let mut timings = Vec::new();
    for index in 0..9 {
        for kind in ["begin_edit", "cancel_edit"] {
            let row = &at["rows"][0];
            let body = send(
                &at,
                json!({"kind":kind,"rowId":row["rowId"],"expectedRowRevision":row["revision"],"idempotencyKey":format!("{kind}-{index}")}),
            );
            let clock = std::time::Instant::now();
            let response = service.dispatch(&c, request(&m, "POST", "prompt-queue", body));
            if kind == "begin_edit" {
                timings.push(clock.elapsed().as_micros());
            }
            assert_eq!(response.status, 200, "{}", response.body);
            at = read();
            assert_eq!(at["rows"][0]["editing"] == true, kind == "begin_edit");
            assert_eq!(
                at["rows"][0]["revision"],
                response.body["snapshot"]["rows"][0]["revision"]
            );
        }
    }
    timings.sort_unstable();
    println!(
        "begin_edit n=9 median_us={} samples_us={timings:?}",
        timings[4]
    );
}

// The editor keeps corrections for the current and preceding row revision.
// Holding delivery must invalidate the queue sequence, not this reservation.
fn check_enqueue_during_edit(reason: &str, status: Option<QueueRunStatus>) {
    let (_temp, c, m) = fixture();
    let owner = Owners::default();
    let read = || workspace::queue::read(&c, &m, "default").unwrap();
    let step = |at: &Value, intent: Value| pause_reason_step(&c, &m, &owner, at, intent);
    let enqueue = |at: &Value, id: &str| step(at, json!({
        "kind":"enqueue","idempotencyKey":id,"priority":"back","payload":pause_reason_payload(&c,id)
    }));
    let started = if status.is_some() {
        pause_reason_started(&c, &m, &owner)
    } else {
        enqueue(&read(), "draft-2")
    };
    let second = enqueue(&started, "not-editing");
    let row = &second["rows"][0]["rowId"];
    let reserve = |at: &Value, key: &str| step(at, json!({
        "kind":"begin_edit","rowId":row,"idempotencyKey":key,"expectedRowRevision":at["rows"][0]["revision"]
    }));
    let a = reserve(&second, "edit-a");
    let b = reserve(&a, "edit-b");
    assert_eq!(a["rows"][0]["revision"], 2);
    assert_eq!(b["rows"][0]["revision"], 3);
    let paused = if let Some(terminal) = status {
        *owner.status.lock().unwrap() = Some(terminal);
        pause_reason_release(&c, &m, &owner, &b)
    } else {
        step(&b, json!({"kind":"pause","idempotencyKey":"background-refusal:dispatcher"}))
    };
    assert_eq!(paused["dispatchPauseReason"], reason);
    assert_eq!(paused["rows"][0]["revision"], 3);
    assert_eq!(paused["rows"][0]["editing"], true);
    let after = enqueue(&paused, "independent-message");
    let stopped = reason == "stopped";
    assert_eq!(after["queueGeneration"], b["queueGeneration"]);
    assert_eq!(after["sequence"], paused["sequence"].as_u64().unwrap() + 1);
    assert_eq!(after["dispatchPaused"], stopped);
    assert_eq!(after["rows"].as_array().unwrap().len(), 3);
    assert_eq!(after["rows"][1]["payload"]["id"], "not-editing");
    assert_eq!(after["rows"][1]["held"] == true, !stopped);
    assert_eq!(after["rows"][1]["revision"], if stopped { 1 } else { 2 });
    assert_eq!(after["rows"][2]["payload"]["id"], "independent-message");
    assert_ne!(after["rows"][2]["held"], true);
    let edited = &after["rows"][0];
    assert_eq!(&edited["rowId"], row);
    assert_eq!(edited["editing"], true);
    assert_eq!(edited["payload"], b["rows"][0]["payload"]);
    assert_eq!(edited["snapshotSha256"], b["rows"][0]["snapshotSha256"]);
    assert_eq!(edited["held"] == true, !stopped);
    assert_eq!(read(), after);
    assert_eq!(edited["revision"], 3, "enqueue after {reason} advanced the reserved edit");

    let denied = |at: &Value, intent: Value, why: &str| {
        let before = read();
        let err = workspace::queue::apply(&c, &m, "default", &send(at, intent), &owner).unwrap_err();
        assert_eq!(err.code, "prompt_queue_refusal");
        assert_eq!(err.message, why);
        assert_eq!(read(), before);
    };
    let save = |revision: u64| json!({"kind":"save_edit","idempotencyKey":"save",
        "rowId":row,"expectedRowRevision":revision,"payload":"correction"});
    let claim = |id: &Value| json!({"kind":"claim","idempotencyKey":"claim-after",
        "rowId":id,"claimId":"claim-after","claimantId":"other-window"});
    let steer = json!({"kind":"reserve_steer","idempotencyKey":"steer","rowId":row,
        "promptId":"draft-2","runId":"run-1","steerId":"pqs_1","deliveryId":"d1"});
    let blocked = if stopped { "queue_paused" } else { "head_not_claimable" };
    denied(&b, save(3), "stale_sequence");
    denied(&paused, claim(row), "stale_sequence");
    denied(&after, save(2), "stale_row_revision");
    denied(&after, json!({"kind":"remove","rowId":row,"expectedRowRevision":2,
        "idempotencyKey":"old-remove"}), "stale_row_revision");
    denied(&after, json!({"kind":"promote","rowId":row,"idempotencyKey":"promote"}), "stale_row_revision");
    denied(&after, json!({"kind":"retry","rowId":row,"idempotencyKey":"retry"}), "stale_row_revision");
    denied(&after, steer.clone(), "head_not_claimable");
    denied(&after, claim(row), blocked);
    // Another explicit reservation fences B out. Even a current Save must
    // neither release a held row nor lift Stop.
    let resumed = reserve(&after, "edit-c");
    assert_eq!(resumed["rows"][0]["revision"], 4);
    denied(&resumed, save(3), "stale_row_revision");
    let saved = step(&resumed, save(4));
    assert_eq!(saved["rows"][0]["payload"]["body"], "correction");
    assert_eq!(saved["rows"][0]["revision"], 5);
    assert_ne!(saved["rows"][0]["editing"], true);
    assert_eq!(saved["rows"][0]["held"] == true, !stopped);
    assert_eq!(saved["dispatchPaused"], stopped);
    denied(&saved, claim(row), blocked);
    denied(&saved, steer, blocked);
    let new_row = &saved["rows"][2]["rowId"];
    if stopped {
        assert_eq!(saved["dispatchPauseReason"], "stopped");
        denied(&saved, claim(new_row), "queue_paused");
    } else {
        let claimed = step(&saved, claim(new_row));
        assert_eq!(claimed["claims"].as_array().unwrap().len(), 1);
        assert_eq!(&claimed["claims"][0]["rowId"], new_row);
        assert_eq!(claimed["rows"][0], saved["rows"][0]);
    }
}

#[test]
fn enqueue_during_edit_after_stop() {
    check_enqueue_during_edit("stopped", Some(QueueRunStatus::Cancelled));
}

#[test]
fn enqueue_during_edit_after_failure() {
    check_enqueue_during_edit("previous_failed", Some(QueueRunStatus::Failed));
}

#[test]
fn enqueue_during_edit_after_interruption() {
    check_enqueue_during_edit("previous_failed", Some(QueueRunStatus::Interrupted));
}

#[test]
fn enqueue_during_edit_after_start_refusal() {
    check_enqueue_during_edit("could_not_start", None);
}
