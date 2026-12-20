use codevalanche_automation_delivery::*;
#[test]
fn clock_query_preserves_all_retry_roots_and_never_mutates_the_authority() {
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_clock", "a".repeat(64))).unwrap();
    let projection = AuthorityProjectionV1 {
        authority_id: id.clone(),
        automation_id: "atm_clock".into(),
        workspace_root_digest: "a".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: 0,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: None,
        misfire_policy: MisfirePolicyV1::RunOnce,
        retry_policy: RetryPolicyV1 {
            strategy: RetryStrategyV1::Fixed,
            max_attempts: 3,
            base_delay_ms: 3600000,
            max_delay_ms: 3600000,
            retry_canceled: false,
        },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    };
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch"));
    authority
        .upsert_authority(projection, UpsertModeV1::Disabled, 1)
        .unwrap();
    authority
        .activate_authority(&id, "f".repeat(64), &[], 2)
        .unwrap();
    for now in [1000, 1801000] {
        let lease = authority
            .claim_manual(&id, &"f".repeat(64), "owner", None, now)
            .unwrap();
        authority
            .complete(
                &id,
                &lease.claim_id,
                "owner",
                CompletionOutcomeV1::Failed,
                now + 1,
            )
            .unwrap();
    }
    let before = authority.state().clone();
    let result = read_clock_deadlines(authority.state(), &id);
    let json = serde_json::to_value(result).unwrap();
    assert_eq!(
        json["retryDeadlines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["dueAtMs"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![3601001, 5401001]
    );
    assert_eq!(authority.state(), &before);
}
