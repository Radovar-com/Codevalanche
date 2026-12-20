//! Deterministic contract runner. Its JSON memory port simulates committed
//! record snapshots for tests; production supplies ReceiptPersistence.
use crate::{fail, iso_add, questions, queue, steer, stop, text, ControlResult};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Default)]
struct JsonReceipts {
    records: BTreeMap<String, Value>,
    commits: usize,
    fail_after_commit: Option<usize>,
}
impl JsonReceipts {
    fn restart(&mut self) -> ControlResult<()> {
        let snapshot = serde_json::to_string(&self.records).map_err(|_| "steer_receipt_invalid")?;
        self.records = serde_json::from_str(&snapshot).map_err(|_| "steer_receipt_invalid")?;
        Ok(())
    }
}
impl steer::ReceiptPersistence for JsonReceipts {
    fn transaction(
        &mut self,
        run: &str,
        key: &str,
        operation: &mut dyn FnMut(Option<Value>, usize) -> ControlResult<steer::ReceiptTransaction>,
    ) -> ControlResult<Value> {
        let scoped = format!("{run}/{key}");
        let count = self
            .records
            .keys()
            .filter(|k| k.starts_with(&format!("{run}/")))
            .count();
        let result = operation(self.records.get(&scoped).cloned(), count)?;
        if let Some(receipt) = result.commit {
            self.records.insert(scoped, receipt);
            self.commits += 1;
            if self.fail_after_commit == Some(self.commits) {
                return Err("lost_commit_ack".into());
            }
        }
        Ok(result.output)
    }
}
fn option(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

/// Accept one operation or an array; each operation is independent and returns
/// JSON records/errors suitable for language differential replay.
pub fn replay(input: &Value) -> Value {
    if let Some(inputs) = input.as_array() {
        return json!(inputs.iter().map(replay).collect::<Vec<_>>());
    }
    match execute(input) {
        Ok(value) => value,
        Err(error) => fail(error),
    }
}
fn execute(input: &Value) -> ControlResult<Value> {
    match text(&input["op"]) {
        "queue_reduce" => {
            let p = queue::QueuePorts {
                now: text(&input["now"]).into(),
                lease_expires_at: option(&input["leaseExpiresAt"])
                    .or_else(|| iso_add(text(&input["now"]), 60000))
                    .unwrap_or_default(),
                next_row_id: option(&input["nextRowId"]).unwrap_or_else(|| "pqr_added".into()),
                next_generation: option(&input["nextGeneration"]).unwrap_or_else(|| "pqg_1".into()),
                next_payload_sha256: option(&input["nextPayloadSha256"])
                    .unwrap_or_else(|| "b".repeat(64)),
                import_allocations: input["nextRowIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(|(n, id)| {
                        (
                            text(id).to_string(),
                            text(&input["nextPayloadSha256s"][n]).to_string(),
                        )
                    })
                    .collect(),
                authoritative_run_status: option(&input["authoritativeRunStatus"]),
                claim_recovery_evidence: option(&input["claimRecoveryEvidence"]),
            };
            let document = queue::reduce(&input["document"], &input["intent"], &p)?;
            Ok(
                json!({"ok":true,"document":document,"disposition":queue::disposition(&input["document"],&input["intent"],&p)}),
            )
        }
        "queue_normalize_pause" => Ok(queue::release_orphaned_pause(&input["document"])),
        "queue_release_expired" => {
            queue::release_expired_claims(&input["document"], text(&input["now"]))
        }
        "queue_run_status" => {
            Ok(json!({"status":queue::classify_run_status(text(&input["status"]))}))
        }
        "queue_batch" => {
            let keys: Vec<_> = input["keys"]
                .as_array()
                .ok_or("queue_record_invalid")?
                .iter()
                .map(|v| text(v).to_string())
                .collect();
            let selected = queue::select_batch(&keys, input["afterKey"].as_str())?;
            Ok(json!({"ok":true,"lastKey":selected.last(),"selected":selected}))
        }
        "question_valid_answers" => {
            Ok(json!({"valid":questions::valid_answers(&input["questions"],&input["answers"])}))
        }
        "question_answer_text" => Ok(
            json!({"ok":true,"text":questions::answer_text(&input["resume"],text(&input["errorPrefix"]))?}),
        ),
        "question_normalize" => Ok(
            json!({"ok":true,"request":questions::normalize(&input["request"],text(&input["toolCallId"]),text(&input["providerId"]),text(&input["now"]))?}),
        ),
        "question_followup" => Ok(
            json!({"request":questions::follow_up(input.get("request"),text(&input["answeredRequestId"]),text(&input["toolCallId"]),text(&input["providerId"]),text(&input["now"]))}),
        ),
        "question_live" => {
            let mut live = questions::LiveQuestions::default();
            let mut events = Vec::new();
            let mut settlements = Vec::new();
            let mut pending = Value::Null;
            let run = if input["runMissing"] == true {
                None
            } else {
                Some("run")
            };
            let request_id = text(&input["request"]["requestId"]);
            let mut result = match live.register(
                run,
                &input["request"],
                "tc",
                "codex",
                text(&input["now"]),
                false,
            ) {
                Ok(request) => {
                    events.push(json!({"kind":"user_question.requested","payload":request}));
                    pending = request;
                    pending["status"] = json!("waiting");
                    Value::Null
                }
                Err(error) => fail(error),
            };
            for step in input["steps"].as_array().ok_or("replay_steps_invalid")? {
                match text(&step["kind"]) {
                    "deliver" => {
                        let delivered = live.deliver(
                            Some("run"),
                            step["requestId"].as_str().unwrap_or(request_id),
                            &step["answers"],
                        );
                        settlements.push(json!(delivered.is_some()));
                        if let Some(answers) = delivered {
                            result = json!({"ok":true,"answers":answers})
                        }
                    }
                    "withdraw" | "abort" => {
                        let abort = step["kind"] == "abort";
                        let withdrawn =
                            live.withdraw(Some("run"), request_id, abort, Some(&pending));
                        if !abort {
                            settlements.push(json!(withdrawn.is_some()))
                        }
                        if let Some(payload) = withdrawn {
                            if !payload.is_null() {
                                events.push(
                                    json!({"kind":"user_question.cancelled","payload":payload}),
                                )
                            }
                            result = fail("ask_user_question_withdrawn")
                        }
                    }
                    _ => return Err("replay_step_invalid".into()),
                }
            }
            if result.is_null() {
                return Err("replay_live_question_still_waiting".into());
            }
            Ok(json!({"events":events,"settlements":settlements,"result":result}))
        }
        "answered_stop" => {
            let pre = input["preAborted"] == true;
            let mut watcher = stop::AnsweredAtStop::watch(pre);
            let mut follower = stop::AbortFollower::watch(pre, false);
            let mut answer = false;
            let mut requested = false;
            let mut noted = false;
            let mut reads = Vec::new();
            for step in input["steps"].as_array().ok_or("replay_steps_invalid")? {
                answer = step["answer"].as_bool().unwrap_or(answer);
                requested = step["stop"].as_bool().unwrap_or(requested);
                if step["abort"] == true {
                    noted |= watcher.abort(requested, answer);
                    follower.abort(requested)
                }
                if step["read"] == true {
                    reads.push(watcher.answered_at_stop())
                }
            }
            Ok(json!({"reads":reads,"noted":noted,"followerAborted":follower.is_aborted()}))
        }
        "answered_runs" => {
            let mut runs = stop::AnsweredRuns::default();
            for note in input["notes"].as_array().ok_or("replay_steps_invalid")? {
                runs.note(text(note))
            }
            Ok(
                json!({"present":input["queries"].as_array().ok_or("replay_steps_invalid")?.iter().map(|q|runs.contains(text(q))).collect::<Vec<_>>()}),
            )
        }
        "steer_service" => {
            struct Ports<'a> {
                input: &'a Value,
                native_calls: usize,
                project_calls: usize,
                authorize_calls: usize,
            }
            impl steer::DeliveryPorts for Ports<'_> {
                fn authorize(&mut self, _: &Value) -> ControlResult<Value> {
                    self.authorize_calls += 1;
                    let mut scope = self.input["scope"].clone();
                    if self.input["authorityChangesAt"]
                        .as_u64()
                        .is_some_and(|n| n > 0 && self.authorize_calls as u64 >= n)
                    {
                        scope["userId"] = json!("changed")
                    }
                    Ok(scope)
                }
                fn deliver(&mut self, _: &Value) -> ControlResult<Value> {
                    self.native_calls += 1;
                    if self.input["nativeThrows"] == true {
                        return Err("synthetic transport disconnect".into());
                    }
                    Ok(self
                        .input
                        .get("nativeOutcome")
                        .cloned()
                        .unwrap_or_else(|| json!({"ok":false,"error":"transport_timeout"})))
                }
                fn project(&mut self, _: &Value) -> ControlResult<()> {
                    self.project_calls += 1;
                    if self.input["projectFails"] == true {
                        Err("synthetic projection failure".into())
                    } else {
                        Ok(())
                    }
                }
                fn read_evidence(&mut self, _: &Value, _: &Value) -> ControlResult<Option<Value>> {
                    let kind = text(&self.input["evidence"]);
                    if kind.is_empty() || kind == "missing" {
                        return Ok(None);
                    }
                    let mut evidence = if kind == "accepted" {
                        json!({"ok":true,"harnessId":"codex","acceptedAt":self.input["now"]})
                    } else {
                        json!({"ok":false,"error":if kind=="refused"{"run_not_live"}else{"transport_timeout"}})
                    };
                    evidence["intentKey"] = json!(if kind == "mismatch" {
                        "0".repeat(64)
                    } else {
                        steer::intent_key(&self.input["scope"])
                    });
                    evidence["bodySha256"] = json!(steer::body_hash(text(&self.input["message"])));
                    Ok(Some(evidence))
                }
            }
            let mut ports = Ports {
                input,
                native_calls: 0,
                project_calls: 0,
                authorize_calls: 0,
            };
            let mut authority = steer::ReceiptAuthority {
                persistence: JsonReceipts {
                    fail_after_commit: input["commitFailAfter"].as_u64().map(|n| n as usize),
                    ..Default::default()
                },
            };
            let mut results = Vec::new();
            let submitted = json!({"runId":input["scope"]["runId"],"messageId":input["scope"]["intentId"],"message":input["message"]});
            for step in input["steps"].as_array().ok_or("replay_steps_invalid")? {
                if step == "restart" {
                    authority.persistence.restart()?;
                    continue;
                }
                let result = if step == "reconcile" {
                    authority.reconcile(
                        &mut ports,
                        &submitted,
                        text(&input["attemptId"]),
                        text(&input["now"]),
                    )
                } else {
                    authority.deliver(
                        &mut ports,
                        &submitted,
                        text(&input["attemptId"]),
                        text(&input["now"]),
                    )
                };
                results.push(result.unwrap_or_else(|error| json!({"error":error})));
            }
            Ok(
                json!({"results":results,"nativeCalls":ports.native_calls,"projectCalls":ports.project_calls}),
            )
        }
        "steer" => {
            let mut authority = steer::ReceiptAuthority {
                persistence: JsonReceipts::default(),
            };
            let mut results = Vec::new();
            let scope = &input["scope"];
            let now = text(&input["now"]);
            let attempt = text(&input["attemptId"]);
            for step in input["steps"].as_array().ok_or("replay_steps_invalid")? {
                let message = step.get("message").unwrap_or(&input["message"]);
                let message = message.as_str().ok_or("steer_body_invalid")?;
                if step["kind"] == "restart" {
                    authority.persistence.restart()?;
                    continue;
                }
                let result = match text(&step["kind"]) {
                    "claim" => authority
                        .claim(scope, message, input.get("materials"), attempt, now)
                        .map(|v| {
                            let mut value = v;
                            value["ok"] = json!(true);
                            value
                        }),
                    "finish" => authority
                        .finish(
                            scope,
                            message,
                            step["attemptId"].as_str().unwrap_or(attempt),
                            &step["outcome"],
                            now,
                        )
                        .map(|receipt| json!({"ok":true,"receipt":receipt})),
                    "project" => authority
                        .complete_projection(
                            scope,
                            message,
                            step["attemptId"].as_str().unwrap_or(attempt),
                        )
                        .map(|receipt| json!({"ok":true,"receipt":receipt})),
                    _ => return Err("replay_step_invalid".into()),
                };
                results.push(result.unwrap_or_else(fail));
            }
            Ok(json!({"results":results}))
        }
        _ => Err("unknown_replay_operation".into()),
    }
}
