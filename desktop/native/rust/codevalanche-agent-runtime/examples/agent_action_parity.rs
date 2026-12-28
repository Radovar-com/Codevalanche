//! Evaluate one synthetic action per line against the native implementations.
use codevalanche_agent_control::{
    canonical_json,
    questions::{self, LiveQuestions},
    stop::{AbortFollower, AnsweredAtStop},
};
use codevalanche_agent_runtime::{
    http::runs::{edge, reads, redaction},
    kernel,
    peers::text as peer_text,
    runtime::{codex_elicitation, native_controls, native_preparers, policy, queued_steer},
};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn string<'a>(input: &'a Value, key: &str) -> Result<&'a str, String> {
    input[key].as_str().ok_or_else(|| format!("missing {key}"))
}

fn outcome<T: serde::Serialize>(result: Result<T, String>) -> Value {
    match result {
        Ok(value) => json!({"value":value}),
        Err(error) => json!({"error":error}),
    }
}

fn live(input: &Value) -> Result<Value, String> {
    let mut registry = LiveQuestions::default();
    let run = input["run"].as_str();
    let request = &input["request"];
    let id = string(request, "requestId")?;
    let first = registry.register(
        run,
        request,
        string(input, "tool")?,
        string(input, "provider")?,
        string(input, "now")?,
        input["aborted"] == true,
    );
    let mut journal = Vec::new();
    if let Ok(value) = &first {
        journal.push(value.clone());
    }
    let mut deliveries = Vec::new();
    let mut result = match first {
        Ok(_) => Value::Null,
        Err(error) => json!({"error":error}),
    };
    for action in input["actions"].as_array().ok_or("missing actions")? {
        let target = action["run"].as_str().or(run);
        let request_id = action["requestId"].as_str().unwrap_or(id);
        match string(action, "kind")? {
            "deliver" => {
                let sent = registry.deliver(target, request_id, &input["answers"]);
                deliveries.push(sent.is_some());
                if let Some(value) = sent {
                    result = json!({"value":value});
                }
            }
            kind @ ("abort" | "withdraw") => {
                let cancelled = registry.withdraw(
                    target,
                    request_id,
                    kind == "abort",
                    input.get("pending"),
                );
                if kind == "withdraw" {
                    deliveries.push(cancelled.is_some());
                }
                if let Some(payload) = cancelled {
                    if !payload.is_null() {
                        journal.push(payload);
                    }
                    // A receiver that never got an answer has no value.
                    result = json!({"withdrawn":true});
                }
            }
            _ => return Err("unknown live action".into()),
        }
    }
    Ok(json!({"journal":journal,"deliveries":deliveries,"result":result}))
}

fn replay(input: &Value) -> Result<Value, String> {
    let events = input["events"].as_array().ok_or("missing events")?;
    let mut frames = Vec::new();
    for count in 1..=events.len() {
        let prefix = &events[..count];
        let state = kernel::replay(prefix).map_err(|error| error.code)?;
        let seq = prefix[count - 1]["seq"].as_u64().ok_or("missing seq")?;
        let control = reads::control(&state, count, seq);
        frames.push(json!({"control":control,"state":state}));
    }
    Ok(Value::Array(frames))
}

fn evaluate(family: &str, x: &Value) -> Result<Value, String> {
    Ok(match family {
        "approval" => edge::approval(x),
        "offer" => {
            let offer = native_controls::claude_permission_offer(x).ok_or("missing offer")?;
            json!({"scope":offer["scope"],"rules":offer["rules"]})
        }
        "formCard" => {
            if x["admission"] == true {
                return Ok(json!(codex_elicitation::relayed(
                    native_controls::CODEX_MCP_ELICITATION,
                    x,
                )));
            }
            let card = codex_elicitation::card(x, string(x, "requestId")?);
            // These are the display fields, with the wire's implicit empty values made explicit.
            json!({
                "requestId":card["requestId"],"serverName":card["serverName"],
                "message":card["message"],"mode":card["mode"],"url":card["url"],
                "fields":card["fields"].as_array().map(Vec::as_slice).unwrap_or_default(),
                "unsupported":card["unsupported"] == true,
            })
        }
        "reason" => {
            // Use the native message's reason line, without duplicating its wording or its limit.
            let reply = native_controls::approval_response_with_reason(
                "claude", "Bash", &json!({}), "deny", Some(string(x, "text")?),
            );
            let (_, reason) = string(&reply, "message")?
                .split_once('\n')
                .ok_or("missing denial reason")?;
            json!(reason)
        }
        "projectCard" => {
            let events = x["events"].as_array().ok_or("missing events")?;
            let state = kernel::replay(events).map_err(|error| error.code)?;
            let (_, card) = codevalanche_missions::views::request_card(
                events, &state, "/fixture", &redaction::projection_text,
            ).ok_or("missing projected request")?;
            card
        }
        "boundary" => json!(policy::approval_boundary(string(x, "scope")?, string(x, "boundary")?)),
        "definition" | "followUp" => {
            let (tool, provider, now) = (string(x, "tool")?, string(x, "provider")?, string(x, "now")?);
            if family == "definition" {
                outcome(questions::normalize(&x["request"], tool, provider, now))
            } else {
                json!(questions::follow_up(
                    x.get("request"), string(x, "answered")?, tool, provider, now
                ))
            }
        }
        "answers" => json!(questions::valid_answers(&x["questions"], &x["answers"])),
        "answerText" => outcome(questions::answer_text(x, string(x, "prefix")?)),
        "live" => live(x)?,
        "form" => {
            let card = json!({"fields":x["fields"]});
            match codex_elicitation::response(&card, "accept", &x["content"]) {
                Ok(reply) => json!({"content":reply["content"]}),
                Err((field, _)) => json!({"rejectedField":field}),
            }
        }
        "stopPolicy" => json!(policy::default_cancel_policy(string(x, "capability")?)),
        "stopSnapshot" => {
            let pre = x["pre"] == true;
            let mut answer = AnsweredAtStop::watch(pre);
            let mut follower = AbortFollower::watch(pre, x["stop"] == true);
            let mut trace = vec![(answer.answered_at_stop(), follower.is_aborted())];
            for step in x["steps"].as_array().ok_or("missing steps")? {
                answer.abort(step["stop"] == true, step["answer"] == true);
                follower.abort(step["stop"] == true);
                trace.push((answer.answered_at_stop(), follower.is_aborted()));
            }
            json!(trace)
        }
        "approvalState" | "questionState" | "cancelState" => replay(x)?,
        "redaction" => json!(redaction::projection_text(string(x, "text")?)),
        "sessionCommand" => json!(queued_steer::is_session_command(string(x, "message")?)),
        "providerText" => json!(codevalanche_agent_process::redaction::provider_plain(string(x, "text")?, &[])),
        "peerLink" => json!(peer_text::markdown_link(
            string(x, "conversationId")?, x["title"].as_str(),
        )),
        "peerReference" => json!(peer_text::read_reference(&x["text"])),
        "peerHeading" => json!(peer_text::heading(
            string(x, "fromTitle")?, string(x, "fromConversationId")?,
        )),
        "pasteAttachment" => json!(native_preparers::is_pasted_text_attachment(x)),
        "pasteTurn" => {
            let pasted: Vec<String> = serde_json::from_value(x["pasted"].clone())
                .map_err(|error| error.to_string())?;
            json!(native_preparers::compose_pasted_text_turn(string(x, "typed")?, &pasted))
        }
        "canonical" => json!(canonical_json(x)),
        _ => return Err(format!("unknown parity family {family}")),
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let row: Value = serde_json::from_str(&line?)?;
        let id = string(&row, "id")?;
        let value = evaluate(string(&row, "family")?, &row["input"])
            .map_err(|error| format!("{id}: {error}"))?;
        writeln!(output, "{}", canonical_json(&json!({"id":id,"result":value})))?;
    }
    output.flush()?;
    Ok(())
}
