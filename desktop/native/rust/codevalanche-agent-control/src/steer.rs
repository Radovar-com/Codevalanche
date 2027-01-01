//! Same steer identities and durable state transitions as the TS wire/store.
//! Persistence ports hold the per-run lock and commit before returning.
use crate::{canonical_json, iso_add, js_trim, sha256_text, text, utf16_len, ControlResult};
use serde_json::{json, Value};

fn identity(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty() && utf16_len(s) <= 256 && s.chars().all(|c| c as u32 >= 32 && c != '\u{007f}')
    })
}
pub fn validate_scope(scope: &Value) -> ControlResult<()> {
    let map = scope.as_object().ok_or("steer_scope_invalid")?;
    if map.len() != 6
        || ![
            "tenantId",
            "userId",
            "workspaceId",
            "conversationId",
            "runId",
        ]
        .iter()
        .all(|key| identity(&scope[*key]))
    {
        return Err("steer_scope_invalid".into());
    }
    let intent = text(&scope["intentId"]);
    if intent.is_empty()
        || intent.len() > 200
        || !intent
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err("steer_scope_invalid".into());
    }
    Ok(())
}
pub fn validate_intent(
    scope: &Value,
    message: &str,
    materials: Option<&Value>,
) -> ControlResult<()> {
    validate_scope(scope)?;
    if materials.is_some_and(|materials| !valid_materials(materials)) {
        return Err("steer_materials_unsupported".into());
    }
    if js_trim(message).is_empty() || message.len() > 262_144 {
        return Err("steer_body_invalid".into());
    }
    Ok(())
}
/// References into the attachment store (`SteerMaterialsSchema`): one batch, at
/// most twelve files, none twice. Never bytes, paths or a client's description.
pub fn valid_materials(materials: &Value) -> bool {
    let Some(rows) = materials.as_array() else { return false };
    let id = |value: &Value| value.as_str().is_some_and(|s| {
        !s.is_empty() && s.len() <= 96 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    });
    let mut seen = std::collections::BTreeSet::new();
    rows.len() <= 12
        && rows.iter().all(|row| {
            row.as_object().is_some_and(|fields| fields.len() == 3)
                && row["type"] == "attachment"
                && id(&row["batchId"])
                && id(&row["id"])
                && row["batchId"] == rows[0]["batchId"]
                && seen.insert(text(&row["id"]))
        })
}
pub fn intent_key(scope: &Value) -> String {
    sha256_text(&canonical_json(scope))
}
pub fn run_key(scope: &Value) -> String {
    let mut run = scope.clone();
    if let Some(m) = run.as_object_mut() {
        m.remove("intentId");
    }
    sha256_text(&canonical_json(&run))
}
pub fn body_hash(message: &str) -> String {
    intent_hash(message, &json!([]))
}
/// The words together with their files: the same words with other files are another message.
pub fn intent_hash(message: &str, materials: &Value) -> String {
    sha256_text(&canonical_json(&json!({"message":message,"materials":materials})))
}
/// The refusals that surely left the turn without the words. A code that is
/// not here counts as unknown, so a new refusal of an actor is added here.
const STEER_DEFINITE_REFUSALS: &[&str] = &[
    "run_not_live",
    "run_not_live_or_identity_missing",
    "message_empty",
    "message_identity_required",
    "message_identity_conflict",
    "stdin_closed",
    "turn_rejected",
    // Gemini takes no words during a turn; Pi answered that it did not take these.
    "gemini_cli_follow_up_unsupported",
    "pi_steer_refused",
    // Refused before the program was sent anything.
    "retained_cli_check_failed",
    "actor_stopping",
    "actor_closed",
    "actor_handed_over",
    "actor_mailbox_full",
    // The files could not go with the words, so neither went.
    "attachments_unsupported",
    "attachments_unavailable",
];

pub fn definite_refusal(error: &str) -> bool {
    STEER_DEFINITE_REFUSALS.contains(&error)
}
fn hex64(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}
fn timestamp(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.ends_with('Z') && iso_add(s, 0).is_some())
}
fn uuid(value: &Value) -> bool {
    let s = text(value);
    if s == "00000000-0000-0000-0000-000000000000" || s == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    s.len() == 36
        && matches!(s.as_bytes()[14], b'1'..=b'8')
        && matches!(s.as_bytes()[19], b'8' | b'9' | b'a' | b'A' | b'b' | b'B')
        && s.bytes().enumerate().all(|(n, b)| {
            if [8, 13, 18, 23].contains(&n) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
/// Validate a loaded record including scope/body bindings. The persistence
/// port separately verifies its signed envelope and path before returning it.
pub fn validate_receipt(receipt: &Value, scope: &Value, message: &str) -> ControlResult<()> {
    let invalid = || "steer_receipt_invalid".to_string();
    let map = receipt.as_object().ok_or_else(invalid)?;
    let fields = [
        "format",
        "scope",
        "key",
        "bodySha256",
        "message",
        "materials",
        "attemptId",
        "phase",
        "createdAt",
        "native",
        "refusal",
        "projection",
    ];
    if map.len() != fields.len()
        || !fields.iter().all(|k| map.contains_key(*k))
        || receipt["format"] != "codevalanche.steer_receipt.v1"
    {
        return Err(invalid());
    }
    validate_scope(&receipt["scope"]).map_err(|_| invalid())?;
    if receipt["scope"] != *scope
        || receipt["key"] != intent_key(scope)
        || !hex64(&receipt["key"])
        || !hex64(&receipt["bodySha256"])
        || !receipt["message"].is_string()
        || !valid_materials(&receipt["materials"])
        || receipt["bodySha256"] != intent_hash(text(&receipt["message"]), &receipt["materials"])
        || !uuid(&receipt["attemptId"])
        || !timestamp(&receipt["createdAt"])
    {
        return Err(invalid());
    }
    let phase = text(&receipt["phase"]);
    let projection = text(&receipt["projection"]);
    if !matches!(phase, "dispatching" | "accepted" | "refused")
        || !matches!(projection, "pending" | "complete")
        || (phase == "accepted") != !receipt["native"].is_null()
        || (phase == "refused") != !receipt["refusal"].is_null()
        || (projection == "complete" && phase != "accepted")
    {
        return Err(invalid());
    }
    if !receipt["native"].is_null()
        && (!receipt["native"].as_object().is_some_and(|m| m.len() == 2)
            || !identity(&receipt["native"]["harnessId"])
            || !timestamp(&receipt["native"]["acceptedAt"]))
    {
        return Err(invalid());
    }
    if !receipt["refusal"].is_null() && !identity(&receipt["refusal"]) {
        return Err(invalid());
    }
    if receipt["message"] != message {
        return Err("steer_message_identity_conflict".into());
    }
    Ok(())
}

/// Returned while the persistence port owns the per-run lock. A `commit`
/// requires atomic, flushed storage (including accepted re-ACKs); `output` may
/// be returned only after that commit succeeds. No transport await holds it.
pub struct ReceiptTransaction {
    pub commit: Option<Value>,
    pub output: Value,
}
pub trait ReceiptPersistence {
    /// Supply an authenticated existing record and number of run records.
    /// Hold the run lock through operation and commit, never expire dispatching.
    fn transaction(
        &mut self,
        run_key: &str,
        intent_key: &str,
        operation: &mut dyn FnMut(Option<Value>, usize) -> ControlResult<ReceiptTransaction>,
    ) -> ControlResult<Value>;
}
pub struct ReceiptAuthority<P: ReceiptPersistence> {
    pub persistence: P,
}
impl<P: ReceiptPersistence> ReceiptAuthority<P> {
    pub fn claim(
        &mut self,
        scope: &Value,
        message: &str,
        materials: Option<&Value>,
        attempt_id: &str,
        now: &str,
    ) -> ControlResult<Value> {
        validate_intent(scope, message, materials)?;
        let materials = materials.cloned().unwrap_or_else(|| json!([]));
        let key = intent_key(scope);
        self.persistence.transaction(&run_key(scope),&key,&mut |existing,count|{
            if let Some(receipt)=existing {
                validate_receipt(&receipt,scope,message)?;
                if receipt["materials"]!=materials {return Err("steer_message_identity_conflict".into())}
                return Ok(ReceiptTransaction{commit:(receipt["phase"]=="accepted").then(||receipt.clone()),output:json!({"fresh":false,"receipt":receipt})})
            }
            if count>=4096 {return Err("steer_receipt_capacity".into())}
            let receipt=json!({"format":"codevalanche.steer_receipt.v1","scope":scope,"key":key,"bodySha256":intent_hash(message,&materials),"message":message,"materials":materials,"attemptId":attempt_id,"phase":"dispatching","createdAt":now,"native":null,"refusal":null,"projection":"pending"});
            validate_receipt(&receipt,scope,message)?;
            Ok(ReceiptTransaction{commit:Some(receipt.clone()),output:json!({"fresh":true,"receipt":receipt})})
        })
    }
    pub fn read(&mut self, scope: &Value, message: &str) -> ControlResult<Value> {
        validate_intent(scope, message, None)?;
        self.persistence
            .transaction(&run_key(scope), &intent_key(scope), &mut |existing, _| {
                let Some(receipt) = existing else {
                    return Ok(ReceiptTransaction {
                        commit: None,
                        output: Value::Null,
                    });
                };
                validate_receipt(&receipt, scope, message)?;
                Ok(ReceiptTransaction {
                    commit: (receipt["phase"] == "accepted").then(|| receipt.clone()),
                    output: receipt,
                })
            })
    }
    pub fn finish(
        &mut self,
        scope: &Value,
        message: &str,
        attempt_id: &str,
        outcome: &Value,
        now: &str,
    ) -> ControlResult<Value> {
        validate_intent(scope, message, None)?;
        self.persistence.transaction(&run_key(scope),&intent_key(scope),&mut |existing,_|{
            let mut receipt=existing.ok_or("steer_receipt_missing")?;
            validate_receipt(&receipt,scope,message)?;
            if receipt["attemptId"]!=attempt_id {return Err("steer_receipt_attempt_mismatch".into())}
            if receipt["phase"]!="dispatching" {return Ok(ReceiptTransaction{commit:None,output:receipt})}
            if outcome["ok"]==true {
                receipt["phase"]=json!("accepted");receipt["native"]=json!({"harnessId":outcome["harnessId"],"acceptedAt":outcome.get("acceptedAt").unwrap_or(&json!(now))});
            } else {receipt["phase"]=json!("refused");receipt["refusal"]=outcome["error"].clone()}
            validate_receipt(&receipt,scope,message)?;
            Ok(ReceiptTransaction{commit:Some(receipt.clone()),output:receipt})
        })
    }
    pub fn complete_projection(
        &mut self,
        scope: &Value,
        message: &str,
        attempt_id: &str,
    ) -> ControlResult<Value> {
        validate_intent(scope, message, None)?;
        self.persistence
            .transaction(&run_key(scope), &intent_key(scope), &mut |existing, _| {
                let mut receipt = existing.ok_or("steer_receipt_attempt_mismatch")?;
                validate_receipt(&receipt, scope, message)?;
                if receipt["attemptId"] != attempt_id || receipt["phase"] != "accepted" {
                    return Err("steer_receipt_attempt_mismatch".into());
                }
                receipt["projection"] = json!("complete");
                Ok(ReceiptTransaction {
                    commit: Some(receipt.clone()),
                    output: receipt,
                })
            })
    }
}

/// Trusted adapter ports, never client accepted flags. Exceptions are reported
/// as `Err`; receipt commit errors never grant another native dispatch.
pub trait DeliveryPorts {
    fn authorize(&mut self, input: &Value) -> ControlResult<Value>;
    fn deliver(&mut self, input: &Value) -> ControlResult<Value>;
    fn project(&mut self, receipt: &Value) -> ControlResult<()>;
    fn read_evidence(&mut self, _input: &Value, _scope: &Value) -> ControlResult<Option<Value>> {
        Ok(None)
    }
}
fn outcome(status: &str, receipt: Value, reason: Option<&str>) -> Value {
    json!({"status":status,"receipt":receipt,"reason":reason})
}
fn receipt_outcome(receipt: Value) -> Value {
    let status = match text(&receipt["phase"]) {
        "accepted" => "accepted",
        "refused" => "refused",
        _ => "unknown",
    };
    let reason = receipt["refusal"].clone();
    json!({"status":status,"receipt":receipt,"reason":reason})
}
fn binding(input: &Value, scope: &Value) -> ControlResult<()> {
    if scope["runId"] != input["runId"] || scope["intentId"] != input["messageId"] {
        return Err("steer_scope_mismatch".into());
    }
    Ok(())
}
impl<P: ReceiptPersistence> ReceiptAuthority<P> {
    fn project_receipt(
        &mut self,
        ports: &mut impl DeliveryPorts,
        input: &Value,
        scope: &Value,
        receipt: Value,
    ) -> Value {
        if receipt["projection"] == "complete" {
            return receipt;
        }
        let projection_input = json!({"runId":scope["runId"],"messageId":scope["intentId"],"message":input["message"]});
        match ports.authorize(&projection_input) {
            Ok(current) if current == *scope => {}
            _ => return receipt,
        }
        if ports.project(&receipt).is_err() {
            return receipt;
        }
        self.complete_projection(scope, text(&input["message"]), text(&receipt["attemptId"]))
            .unwrap_or(receipt)
    }
    pub fn deliver(
        &mut self,
        ports: &mut impl DeliveryPorts,
        input: &Value,
        attempt_id: &str,
        now: &str,
    ) -> ControlResult<Value> {
        let scope = ports.authorize(input)?;
        binding(input, &scope)?;
        let message = input["message"].as_str().ok_or("steer_body_invalid")?;
        validate_intent(&scope, message, input.get("materials"))?;
        let claimed = match self.claim(&scope, message, input.get("materials"), attempt_id, now) {
            Ok(v) => v,
            Err(e) => {
                return Ok(outcome(
                    if e == "steer_message_identity_conflict" {
                        "refused"
                    } else {
                        "unknown"
                    },
                    Value::Null,
                    Some(if e == "steer_message_identity_conflict" {
                        "steer_message_identity_conflict"
                    } else {
                        "steer_durable_admission_unknown"
                    }),
                ))
            }
        };
        let mut receipt = claimed["receipt"].clone();
        if claimed["fresh"] != true {
            if receipt["phase"] == "accepted" {
                receipt = self.project_receipt(ports, input, &scope, receipt)
            }
            return Ok(receipt_outcome(receipt));
        }
        let current = ports.authorize(input)?;
        if current != scope {
            return Ok(outcome("unknown", receipt, Some("steer_authority_changed")));
        }
        let native = match ports.deliver(input) {
            Ok(v) => v,
            Err(_) => return Ok(outcome("unknown", receipt, Some("delivery_indeterminate"))),
        };
        if native["ok"] != true && !definite_refusal(text(&native["error"])) {
            return Ok(outcome("unknown", receipt, Some(text(&native["error"]))));
        }
        receipt = match self.finish(&scope, message, text(&receipt["attemptId"]), &native, now) {
            Ok(v) => v,
            Err(_) => {
                return Ok(outcome(
                    "unknown",
                    receipt,
                    Some("steer_receipt_commit_unknown"),
                ))
            }
        };
        if receipt["phase"] == "accepted" {
            receipt = self.project_receipt(ports, input, &scope, receipt)
        }
        Ok(receipt_outcome(receipt))
    }
    /// Reconcile only verified evidence with matching full intent/body hashes;
    /// never invoke native delivery during recovery.
    pub fn reconcile(
        &mut self,
        ports: &mut impl DeliveryPorts,
        input: &Value,
        attempt_id: &str,
        now: &str,
    ) -> ControlResult<Value> {
        let scope = ports.authorize(input)?;
        binding(input, &scope)?;
        let message = input["message"].as_str().ok_or("steer_body_invalid")?;
        validate_intent(&scope, message, input.get("materials"))?;
        let materials = input.get("materials").cloned().unwrap_or_else(|| json!([]));
        let mut receipt = match self.read(&scope, message) {
            Ok(v) if v.is_null() || v["materials"] == materials => v,
            _ => {
                return Ok(outcome(
                    "unknown",
                    Value::Null,
                    Some("steer_receipt_unverified"),
                ))
            }
        };
        if receipt.is_null() || receipt["phase"] == "dispatching" {
            let result = (|| {
                let Some(evidence) = ports.read_evidence(input, &scope)? else {
                    return Ok(None);
                };
                if evidence["intentKey"] != intent_key(&scope)
                    || evidence["bodySha256"] != intent_hash(message, &materials)
                {
                    return Ok(Some(outcome(
                        "unknown",
                        receipt.clone(),
                        Some("steer_evidence_binding_mismatch"),
                    )));
                }
                if evidence["ok"] == true || definite_refusal(text(&evidence["error"])) {
                    if receipt.is_null() {
                        receipt =
                            self.claim(&scope, message, Some(&materials), attempt_id, now)?["receipt"].clone()
                    }
                    receipt =
                        self.finish(&scope, message, text(&receipt["attemptId"]), &evidence, now)?;
                }
                Ok::<_, String>(None)
            })();
            match result {
                Ok(Some(result)) => return Ok(result),
                Err(_) => {
                    return Ok(outcome(
                        "unknown",
                        receipt,
                        Some("steer_receipt_commit_unknown"),
                    ))
                }
                _ => {}
            }
        }
        if receipt.is_null() {
            return Ok(outcome(
                "unknown",
                Value::Null,
                Some("steer_receipt_missing"),
            ));
        }
        if receipt["phase"] == "accepted" {
            receipt = self.project_receipt(ports, input, &scope, receipt)
        }
        Ok(receipt_outcome(receipt))
    }
}

#[cfg(test)]
mod tests {
    use super::{definite_refusal, intent_hash, valid_materials};
    use serde_json::json;

    #[test]
    fn a_message_is_named_by_its_words_and_its_files() {
        let file = |id: &str, batch: &str| json!({"type":"attachment","batchId":batch,"id":id});
        // The Studio computes the same value (`encodeSteerBodyIdentity`).
        assert_eq!(intent_hash("look", &json!([file("a", "b")])), "c6bfee91646c5dc17bbe4cb2c18f25ce3bf47df87ba4135c532f908cc38ac5d7");
        assert_ne!(intent_hash("look", &json!([file("a", "b")])), intent_hash("look", &json!([])));
        assert!(valid_materials(&json!([])) && valid_materials(&json!([file("a", "b"), file("c", "b")])));
        let mut extra = file("a", "b");
        extra["path"] = json!("C:/x.png");
        for wrong in [json!(null), json!([file("a", "b"), file("a", "b")]), json!([file("a", "b"), file("c", "d")]), json!([file("../a", "b")]),
            json!([extra]), json!((0..13).map(|n| file(&format!("f{n}"), "b")).collect::<Vec<_>>())] {
            assert!(!valid_materials(&wrong), "{wrong}");
        }
    }

    #[test]
    fn a_program_that_says_no_is_a_refusal_and_an_unanswered_one_is_not() {
        for code in ["gemini_cli_follow_up_unsupported", "pi_steer_refused", "actor_stopping", "actor_mailbox_full"] {
            assert!(definite_refusal(code), "{code}");
        }
        for code in ["attachments_unsupported", "attachments_unavailable"] {
            assert!(definite_refusal(code), "{code}: the message waits in the queue with its files");
        }
        for code in ["steer_delivery_unknown", "run_owner_poisoned", ""] {
            assert!(!definite_refusal(code), "{code}");
        }
    }
}
