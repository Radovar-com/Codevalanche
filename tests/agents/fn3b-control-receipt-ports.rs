use codevalanche_agent_control::{
    steer::{DeliveryPorts, ReceiptAuthority, ReceiptPersistence, ReceiptTransaction},
    ControlResult,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const NOW: &str = "2026-10-10T00:00:00.000Z";
const ATTEMPT: &str = "12345678-1234-4234-8234-123456789abc";
fn scope() -> Value {
    json!({"tenantId":"tenant","userId":"user","workspaceId":"workspace","conversationId":"conversation","runId":"run","intentId":"message"})
}
fn input() -> Value {
    json!({"runId":"run","messageId":"message","message":"  the person's exact words\n🔒  "})
}

// A test persistence port deliberately loses the commit acknowledgment AFTER
// publication. The next transaction sees the durable record, as a restarted
// real store would. Native transport is always outside this transaction.
#[derive(Default)]
struct FaultyDisk {
    records: BTreeMap<String, Value>,
    commits: usize,
    fail_after_commit: Option<usize>,
}
impl ReceiptPersistence for FaultyDisk {
    fn transaction(
        &mut self,
        run: &str,
        key: &str,
        operation: &mut dyn FnMut(Option<Value>, usize) -> ControlResult<ReceiptTransaction>,
    ) -> ControlResult<Value> {
        let path = format!("{run}/{key}");
        let count = self
            .records
            .keys()
            .filter(|k| k.starts_with(&format!("{run}/")))
            .count();
        let transaction = operation(self.records.get(&path).cloned(), count)?;
        if let Some(record) = transaction.commit {
            self.records.insert(path, record);
            self.commits += 1;
            if self.fail_after_commit == Some(self.commits) {
                return Err("lost_commit_ack".into());
            }
        }
        Ok(transaction.output)
    }
}
#[derive(Default)]
struct Harness {
    native_calls: usize,
    project_calls: usize,
    project_fails: bool,
}
impl DeliveryPorts for Harness {
    fn authorize(&mut self, _: &Value) -> ControlResult<Value> {
        Ok(scope())
    }
    fn deliver(&mut self, _: &Value) -> ControlResult<Value> {
        self.native_calls += 1;
        Ok(json!({"ok":true,"harnessId":"codex","acceptedAt":NOW}))
    }
    fn project(&mut self, _: &Value) -> ControlResult<()> {
        self.project_calls += 1;
        if self.project_fails {
            Err("journal_unavailable".into())
        } else {
            Ok(())
        }
    }
}

#[test]
fn lost_claim_commit_ack_never_grants_another_native_attempt() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk {
            fail_after_commit: Some(1),
            ..Default::default()
        },
    };
    let mut harness = Harness::default();
    let first = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(first["status"], "unknown");
    assert_eq!(first["reason"], "steer_durable_admission_unknown");
    let second = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(second["receipt"]["phase"], "dispatching");
    assert_eq!(harness.native_calls, 0);
}

#[test]
fn lost_accepted_commit_ack_replays_acceptance_without_native_redelivery() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk {
            fail_after_commit: Some(2),
            ..Default::default()
        },
    };
    let mut harness = Harness::default();
    let first = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(first["status"], "unknown");
    assert_eq!(first["reason"], "steer_receipt_commit_unknown");
    let second = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(second["status"], "accepted");
    assert_eq!(second["receipt"]["projection"], "complete");
    assert_eq!(harness.native_calls, 1);
    assert_eq!(harness.project_calls, 1);
}

#[test]
fn failed_projection_retains_the_accepted_obligation_and_retries_only_projection() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk::default(),
    };
    let mut harness = Harness {
        project_fails: true,
        ..Default::default()
    };
    let first = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(first["status"], "accepted");
    assert_eq!(first["receipt"]["projection"], "pending");
    harness.project_fails = false;
    let second = authority
        .deliver(&mut harness, &input(), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(second["receipt"]["projection"], "complete");
    assert_eq!(harness.native_calls, 1);
    assert_eq!(harness.project_calls, 2);
}

#[test]
fn receipt_forgery_or_body_identity_conflict_cannot_promote_a_delivery() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk::default(),
    };
    authority
        .claim(&scope(), "original", None, ATTEMPT, NOW)
        .unwrap();
    assert_eq!(
        authority
            .claim(&scope(), "changed", None, ATTEMPT, NOW)
            .unwrap_err(),
        "steer_message_identity_conflict"
    );
    authority.persistence.records.values_mut().next().unwrap()["message"] = json!("forged");
    assert_eq!(
        authority.read(&scope(), "original").unwrap_err(),
        "steer_receipt_invalid"
    );
}

#[test]
fn accepted_reads_recommit_before_returning_an_acknowledgment() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk::default(),
    };
    authority
        .claim(&scope(), "message", None, ATTEMPT, NOW)
        .unwrap();
    authority
        .finish(
            &scope(),
            "message",
            ATTEMPT,
            &json!({"ok":true,"harnessId":"codex"}),
            NOW,
        )
        .unwrap();
    assert_eq!(authority.persistence.commits, 2);
    authority.read(&scope(), "message").unwrap();
    assert_eq!(authority.persistence.commits, 3);
    authority
        .claim(&scope(), "message", None, ATTEMPT, NOW)
        .unwrap();
    assert_eq!(authority.persistence.commits, 4);
}

#[test]
fn receipt_attempt_obeys_the_wire_uuid_version_and_variant() {
    let mut authority = ReceiptAuthority {
        persistence: FaultyDisk::default(),
    };
    let mut receipt = authority
        .claim(&scope(), "message", None, ATTEMPT, NOW)
        .unwrap()["receipt"]
        .clone();
    receipt["attemptId"] = json!("12345678-1234-0234-7234-123456789abc");
    assert_eq!(
        codevalanche_agent_control::steer::validate_receipt(&receipt, &scope(), "message")
            .unwrap_err(),
        "steer_receipt_invalid"
    );
}

/// P11: every steer path (live steer, queued steer, startup steer) goes through
/// this authority. One message id is one native delivery however often it is
/// retried; two message ids with the same words are two deliveries.
#[derive(Default)]
struct PerMessage {
    delivered: Vec<String>,
}
impl DeliveryPorts for PerMessage {
    fn authorize(&mut self, input: &Value) -> ControlResult<Value> {
        let mut scope = scope();
        scope["intentId"] = input["messageId"].clone();
        Ok(scope)
    }
    fn deliver(&mut self, input: &Value) -> ControlResult<Value> {
        self.delivered.push(input["messageId"].as_str().unwrap().to_owned());
        Ok(json!({"ok":true,"harnessId":"codex","acceptedAt":NOW}))
    }
    fn project(&mut self, _: &Value) -> ControlResult<()> {
        Ok(())
    }
}

#[test]
fn p11_one_steer_delivery_per_message_id_and_two_for_two_ids() {
    let mut authority = ReceiptAuthority { persistence: FaultyDisk::default() };
    let mut ports = PerMessage::default();
    let words = "Continue with the tests";
    let send = |authority: &mut ReceiptAuthority<FaultyDisk>, ports: &mut PerMessage, id: &str| {
        authority
            .deliver(ports, &json!({"runId":"run","messageId":id,"message":words}), ATTEMPT, NOW)
            .unwrap()
    };
    let first = send(&mut authority, &mut ports, "steer-a");
    assert_eq!(first["status"], "accepted", "{first}");
    for _ in 0..3 {
        let again = send(&mut authority, &mut ports, "steer-a");
        assert_eq!(again["status"], "accepted", "{again}");
        assert_eq!(again["receipt"]["attemptId"], first["receipt"]["attemptId"]);
    }
    let second = send(&mut authority, &mut ports, "steer-b");
    assert_eq!(second["status"], "accepted", "{second}");
    let _ = send(&mut authority, &mut ports, "steer-b");
    assert_eq!(ports.delivered, ["steer-a", "steer-b"], "one delivery per id, two for two ids");
    let conflict = authority
        .deliver(&mut ports, &json!({"runId":"run","messageId":"steer-a","message":"Other words"}), ATTEMPT, NOW)
        .unwrap();
    assert_eq!(conflict["status"], "refused", "{conflict}");
    assert_eq!(ports.delivered.len(), 2, "a reused id with other words is never delivered");
}
