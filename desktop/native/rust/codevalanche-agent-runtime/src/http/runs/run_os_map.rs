use crate::projection::{array, js_trim, text};
use serde_json::{json, Value};
fn string(value: &Value) -> Value {
    value
        .as_str()
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(|s| json!(s))
        .unwrap_or(Value::Null)
}
fn word(value: &Value, fallback: &str) -> Value {
    let value = string(value);
    if value.is_null() {
        json!(fallback)
    } else {
        value
    }
}
fn listed(value: &Value, options: &[&str], fallback: &str) -> Value {
    json!(if options.contains(&text(value)) {
        text(value)
    } else {
        fallback
    })
}
fn strings(value: &Value) -> Vec<Value> {
    array(value)
        .iter()
        .filter(|v| v.as_str().is_some_and(|s| !js_trim(s).is_empty()))
        .cloned()
        .collect()
}
pub(super) fn adapt(event: &Value) -> Option<Value> {
    let p = &event["payload"];
    let seq = event["seq"].as_u64().unwrap_or(0);
    let run = text(&event["runId"]);
    let kind = text(&event["kind"]);
    let output = match kind {
        "run.started" => json!({"kind":"run.started","summary":null}),
        "user_question.requested" => {
            json!({"kind":"question.requested","questionId":word(&p["requestId"],""),"prompt":null,"questions":array(&p["questions"]).iter().map(|q|json!({"id":word(&q["id"],""),"question":word(&q["question"],""),"required":q["required"]!=false,"options":array(&q["options"]).iter().map(|o|json!({"id":word(&o["id"],""),"label":word(&o["label"],""),"recommended":o["recommended"]==true})).collect::<Vec<_>>()})).collect::<Vec<_>>(),"blocksExecution":array(&p["questions"]).iter().any(|q|q["blocksExecution"]!=false)})
        }
        "user_question.answered" => {
            let mut answers = json!({});
            if let Some(raw) = p["answers"].as_object() {
                for (key, a) in raw {
                    let selected = array(&a["selectedOptionIds"]);
                    answers[key] = if selected.is_empty() {
                        word(&a["freeText"], "")
                    } else {
                        json!(selected
                            .iter()
                            .map(crate::projection::js_string)
                            .collect::<Vec<_>>()
                            .join(","))
                    };
                }
            }
            json!({"kind":"question.answered","questionId":word(&p["requestId"],""),"answers":answers})
        }
        "tool.requested" | "tool.started" | "tool.stdout" | "tool.stderr" | "tool.exited"
        | "tool.resolved" | "tool.failed" => {
            let mapped = match kind {
                "tool.stdout" | "tool.stderr" => "tool.output",
                "tool.exited" | "tool.resolved" => "tool.completed",
                _ => kind,
            };
            let mut value = json!({"kind":mapped,"toolCallId":word(&p["toolCallId"],&format!("tool:{seq}")),"capabilityId":word(&p["capabilityId"],"unknown"),"providerId":word(&p["providerId"],"unknown")});
            match mapped {
                "tool.requested" => {
                    if let Some(input) = p.get("input") {
                        value["input"] = input.clone();
                    }
                    value["cancelPolicy"] = listed(
                        &p["cancelPolicy"],
                        &["reversible", "non_cancelable_after_start"],
                        "boundary_only",
                    );
                }
                "tool.started" => value["startedAt"] = string(&p["startedAt"]),
                "tool.output" => {
                    value["channel"] = json!(if kind == "tool.stderr" {
                        "stderr"
                    } else {
                        "stdout"
                    });
                    value["chunk"] = word(&p["chunk"], "");
                }
                "tool.completed" => {
                    let output = if kind == "tool.exited" {
                        Some(&Value::Null)
                    } else if event["payloadV"] == 0 {
                        p.get("result")
                            .filter(|v| !v.is_null())
                            .or_else(|| p.get("output"))
                    } else {
                        p.get("output")
                    };
                    if let Some(output) = output {
                        value["output"] = output.clone();
                    }
                    value["exitCode"] = if p["exitCode"].is_number() {
                        p["exitCode"].clone()
                    } else {
                        Value::Null
                    };
                }
                "tool.failed" => {
                    value["error"] = json!({"code":word(&p["error"]["code"],"tool_failed"),"message":word(&p["error"]["message"],"Tool failed.")})
                }
                _ => {}
            }
            value
        }
        "approval.requested" | "approval.granted" | "approval.rejected" | "approval.batched" => {
            json!({"kind":kind,"approvalId":word(&p["approvalId"],&format!("approval:{seq}")),"scope":word(&p["scope"],"unknown"),"grant":listed(&p["grant"],&["ask","auto","batch","deny"],match kind{"approval.rejected"=>"deny","approval.batched"=>"batch","approval.requested"=>"ask",_=>"auto"}),"boundary":listed(&p["boundary"],&["workspace","provider","global"],"run"),"reason":string(&p["reason"])})
        }
        "evidence.added" => {
            json!({"kind":kind,"evidenceId":format!("agent-evidence:{run}:{seq}"),"toolCallId":string(&p["toolCallId"]),"capabilityId":string(&p["capabilityId"]),"providerId":string(&p["providerId"]),"evidenceType":match text(&p["kind"]){"diff"=>"source","stream_json"=>"log","summary"=>"summary",_=>"other"},"label":word(&p["kind"],"Agent evidence"),"content":if string(&p["content"]).is_null(){string(&p["line"])}else{string(&p["content"])},"uri":null,"line":null})
        }
        "budget.updated" => {
            json!({"kind":kind,"budgetId":word(&p["budgetId"],&format!("budget:{run}:{seq}")),"metric":listed(&p["metric"],&["tokens","cost_usd","duration_ms","tool_calls","output_chars"],"tokens"),"current":if p["current"].is_number(){p["current"].clone()}else{json!(0)},"limit":if p["limit"].is_number(){p["limit"].clone()}else{Value::Null},"severity":listed(&p["severity"],&["warning","blocked"],"info"),"message":string(&p["message"])})
        }
        "external_diff.decision_requested" => {
            json!({"kind":"diff_review.requested","approvalId":word(&p["approvalId"],&format!("external-diff:{seq}")),"toolCallId":string(&p["toolCallId"]),"artifactId":word(&p["artifactId"],&format!("external-diff-artifact:{seq}")),"changedPaths":strings(&p["changedPaths"]),"diffSha256":string(&p["diffSha256"]),"diff":null,"summary":string(&p["decision"])})
        }
        "external_diff.decided" => {
            json!({"kind":"diff_review.decided","approvalId":word(&p["approvalId"],&format!("external-diff:{seq}")),"artifactId":word(&p["artifactId"],&format!("external-diff-artifact:{seq}")),"decision":match text(&p["decision"]){"approve"=>"approved","reject"=>"rejected","cancel"=>"discarded","approved"|"rejected"|"applied"|"discarded"=>text(&p["decision"]),_=>"discarded"},"result":listed(&p["result"],&["applied","rejected","failed","no_change"],"failed"),"changedPaths":strings(&p["changedPaths"]),"diffSha256":string(&p["diffSha256"]),"applied":p["applied"]==true,"error":if string(&p["error"]).is_null(){Value::Null}else{json!({"code":"external_diff_decision_error","message":string(&p["error"])})}})
        }
        _ => return None,
    };
    Some(output)
}
pub(super) fn part(e: &Value, p: &Value) -> Option<Value> {
    let kind = text(&p["kind"]);
    let run = text(&e["runId"]);
    let mut metadata = json!({});
    let mut changed = json!([]);
    let (part_kind, title, body, status, related) = if kind.starts_with("tool.") {
        metadata = json!({"toolCallId":p["toolCallId"],"capabilityId":p["capabilityId"],"providerId":p["providerId"],"exitCode":if kind=="tool.completed"{p["exitCode"].clone()}else{Value::Null}});
        let status = match kind {
            "tool.requested" => "pending",
            "tool.started" | "tool.output" => "running",
            "tool.failed" => "failed",
            _ => "completed",
        };
        let body = match kind {
            "tool.output" => p["channel"].clone(),
            "tool.completed" => json!(if p["exitCode"].is_number() {
                format!("exit {}", p["exitCode"])
            } else {
                "completed".into()
            }),
            "tool.failed" => p["error"]["code"].clone(),
            _ => Value::Null,
        };
        (
            "tool_call",
            p["capabilityId"].clone(),
            body,
            status,
            p["toolCallId"].clone(),
        )
    } else if kind.starts_with("approval.") {
        metadata =
            json!({"approvalId":p["approvalId"],"grant":p["grant"],"boundary":p["boundary"]});
        (
            "approval",
            p["scope"].clone(),
            p["reason"].clone(),
            match kind {
                "approval.requested" => "pending",
                "approval.rejected" => "failed",
                _ => "completed",
            },
            p["approvalId"].clone(),
        )
    } else {
        match kind {
            "question.requested" => {
                metadata = json!({"questionId":p["questionId"],"questionCount":array(&p["questions"]).len(),"blocksExecution":p["blocksExecution"]});
                (
                    "question",
                    word(&p["prompt"], "Question requested"),
                    Value::Null,
                    if p["blocksExecution"] == true {
                        "blocked"
                    } else {
                        "pending"
                    },
                    p["questionId"].clone(),
                )
            }
            "question.answered" => {
                metadata = json!({"questionId":p["questionId"],"answerCount":p["answers"].as_object().map(|o|o.len()).unwrap_or(0)});
                (
                    "question",
                    json!("Question answered"),
                    Value::Null,
                    "completed",
                    p["questionId"].clone(),
                )
            }
            "error.raised" => {
                metadata = json!({"source":p["source"],"recoverable":p["recoverable"]});
                (
                    "verification",
                    p["error"]["code"].clone(),
                    Value::Null,
                    "failed",
                    Value::Null,
                )
            }
            "evidence.added" => {
                metadata = json!({"evidenceId":p["evidenceId"],"evidenceType":p["evidenceType"],"toolCallId":p["toolCallId"],"capabilityId":p["capabilityId"],"providerId":p["providerId"],"line":p["content"]});
                (
                    "evidence",
                    p["label"].clone(),
                    p["uri"].clone(),
                    "completed",
                    p["evidenceId"].clone(),
                )
            }
            "diff_review.requested" => {
                changed = p["changedPaths"].clone();
                metadata = json!({"approvalId":p["approvalId"],"toolCallId":p["toolCallId"],"artifactId":p["artifactId"],"diffSha256":p["diffSha256"]});
                (
                    "diff",
                    word(&p["summary"], "Diff review requested"),
                    Value::Null,
                    "pending",
                    p["artifactId"].clone(),
                )
            }
            "diff_review.decided" => {
                changed = p["changedPaths"].clone();
                metadata = json!({"approvalId":p["approvalId"],"artifactId":p["artifactId"],"decision":p["decision"],"result":p["result"],"applied":p["applied"],"diffSha256":p["diffSha256"],"errorCode":p["error"]["code"]});
                (
                    "diff",
                    p["decision"].clone(),
                    Value::Null,
                    match text(&p["result"]) {
                        "failed" => "failed",
                        "rejected" => "blocked",
                        _ => "completed",
                    },
                    p["artifactId"].clone(),
                )
            }
            "budget.updated" => {
                metadata = json!({"budgetId":p["budgetId"],"metric":p["metric"],"current":p["current"],"limit":p["limit"]});
                (
                    "verification",
                    p["metric"].clone(),
                    p["message"].clone(),
                    match text(&p["severity"]) {
                        "blocked" => "blocked",
                        "warning" => "warning",
                        _ => "completed",
                    },
                    p["budgetId"].clone(),
                )
            }
            "run.started" => ("text", json!("Run started"), p["summary"].clone(), "running", json!(run)),
            _ => return None,
        }
    };
    Some(
        json!({"id":format!("part:{run}:{}",e["seq"]),"runId":run,"seq":e["seq"],"kind":part_kind,"eventKind":kind,"title":title,"body":body,"status":status,"relatedId":related,"changedPaths":changed,"createdAt":e["ts"],"metadata":metadata}),
    )
}
