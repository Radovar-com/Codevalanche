use super::*;

#[test]
fn poisoned_slot_refuses_budget_before_probing_without_exposing_internal_details() {
    let config = HostConfig {
        engine_name: "test".into(),
        engine_version: "test".into(),
        dialect: "openai-compatible".into(),
        port: 0,
        auth_token: String::new(),
        backing: Backing::Managed(ManagedPool {
            slots: vec![Mutex::new(ResidentSlot::cold(Instant::now()))],
            scheduler: Scheduler::new(1, 0),
            idle_evict: None,
        }),
        spawn_plan: Mutex::new(None),
        cancellations: CancelRegistry::new(),
        engine_instance_id: "test".into(),
        engine_generation: AtomicU64::new(0),
    };
    let request = json!({"codevalanche_request_budget":{"version":1}});
    let original = json!({"messages":[]});
    let check = |parsed: &Value, slot| {
        let mut body = original.clone();
        let result = apply(&config, slot, parsed, &mut body, "", None);
        assert_eq!(body, original);
        result
    };
    assert_eq!(check(&request, Some(0)), Ok(None));
    let Backing::Managed(pool) = &config.backing else {
        unreachable!()
    };
    let slot = &pool.slots[0];
    let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _held = slot.lock().unwrap();
        panic!("synthetic slot failure");
    }));
    assert!(poisoned.is_err() && slot.is_poisoned());
    assert_eq!(check(&json!({}), Some(0)), Ok(None));
    assert_eq!(check(&request, None), Ok(None));
    assert_eq!(
        check(&request, Some(0)),
        Err((
            500,
            json!({
                "error":"backing_engine_start_failed", "detail":"backing_not_resident",
                "done":true, "retryable":false, "retryAfterMs":null
            })
        ))
    );
    assert!(slot.is_poisoned());
}

#[test]
fn overflow_keeps_the_400_response_and_valid_budgets_keep_their_proof() {
    let (overflow, _) = exercise(100, None, receipt());
    assert_eq!(
        overflow.map_err(budget_refusal),
        Err((
            400,
            json!({
                "error":"context_window_exceeded", "done":true,
                "retryable":false, "retryAfterMs":null
            })
        ))
    );
    let (valid, body) = exercise(20, None, receipt());
    let proof = valid.map_err(budget_refusal).unwrap().unwrap();
    assert_eq!(proof["maxOutputTokens"], 70);
    assert_eq!(body["max_tokens"], 70);
}
