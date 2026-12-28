//! Conversation handoff construction from canonical FN4 message records.
//! The source supplies records, never an already-composed model prompt.
use super::plan_stores::handoff_delivery::{DELIVERY_FORMAT_V1, DELIVERY_FORMAT_V2};
use super::native_plans::Continuity;
use crate::{ports::ModelChoice, AgentError, AgentResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
#[path = "native_plans_context_pack.rs"]
mod pack;
#[path = "native_plans_context_privacy.rs"]
mod privacy;
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn positive(v: &Value) -> Option<u64> {
    v.as_u64().filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
}
fn chronology(v: &Value) -> (&str, &str) {
    (text(&v["createdAt"]), text(&v["id"]))
}
pub fn session_key(id: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"codevalanche.conversation-handoff-session.v1\0");
    hash.update(id);
    format!("{:x}", hash.finalize())
}
fn redacted(id: &str) -> bool {
    id.contains('[') && id.to_lowercase().contains("redacted") && id.contains(']')
}
fn message_key(v: &Value) -> Option<String> {
    if let Some(id) = v["delivery"]["nativeSessionId"].as_str() {
        return Some(id.into());
    }
    if let Some(id) = v["nativeSessionKey"].as_str().filter(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    }) {
        return Some(id.into());
    }
    v["nativeSessionId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && !redacted(s))
        .map(session_key)
}
/// A turn that was stopped, failed or was interrupted: text the chat shows,
/// never evidence that a session received anything.
fn cut_short(m: &Value) -> bool {
    m["nativeAccepted"] != true && m["nativeCutShort"] == true
}
const COMPACT_HANDOFF_BUDGET_CHARS: u64 = 10_000;

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub fn build(input: &Value) -> AgentResult<Value> {
    build_for(input, &input["messages"], &[], None)
}

fn build_for(
    input: &Value,
    messages: &Value,
    secrets: &[String],
    local_reserved: Option<u64>,
) -> AgentResult<Value> {
    let messages = messages.as_array().ok_or_else(|| {
        AgentError::new(
            409,
            "conversation_history_unavailable",
            "Canonical conversation messages are required",
        )
    })?;
    let estimated = positive(&input["windowTokens"]).is_none() || input["estimatedWindow"] == true;
    let window = positive(&input["windowTokens"]).unwrap_or(16384);
    let measured = positive(&input["activeContextTokens"]).unwrap_or(0);
    let active = if estimated && measured >= window {
        0
    } else {
        measured
    };
    let reserve = 1024.max(window / 2);
    let compact_handoff = input["compactCrossSessionHandoff"] == true
        && input["requireFullConversationContext"] != true;
    let raw_budget = (window / 4).min(
        window.saturating_sub(
            active
                .saturating_add(reserve)
                .saturating_add(text(&input["currentPrompt"]).len() as u64),
        ),
    );
    // Codex on a managed local engine already owes the harness, tools,
    // current request and answer their shares. Four UTF-8 bytes cover at
    // most four UTF-16 units, one token in the existing local estimator.
    let raw_budget = local_reserved.map_or(raw_budget, |reserved| {
        let free = window.saturating_sub(active.saturating_add(reserved));
        raw_budget.min(free.saturating_mul(4).saturating_sub(2))
    });
    let budget = if compact_handoff {
        raw_budget.min(COMPACT_HANDOFF_BUDGET_CHARS)
    } else {
        raw_budget
    };
    let mut all = messages
        .iter()
        .filter(|m| {
            (m["nativeAccepted"] == true || cut_short(m))
                && matches!(text(&m["role"]), "user" | "assistant")
        })
        .collect::<Vec<_>>();
    all.sort_by_key(|m| chronology(m));
    let accepted = all
        .iter()
        .copied()
        .filter(|m| m["runId"] != input["currentRunId"])
        .collect::<Vec<_>>();
    let key = input.get("nativeSessionId").map(|v| {
        v.as_str()
            .filter(|s| !s.trim().is_empty() && !redacted(s))
            .map(session_key)
    });
    let owns = |m: &&Value| {
        if m["destination"]["harnessId"] != input["destination"]["harnessId"]
            || m["destination"]["driverId"] != input["destination"]["driverId"]
            || m["destination"]["connectionId"] != input["destination"]["connectionId"]
        {
            return false;
        }
        match &key {
            None => true,
            Some(None) => false,
            Some(Some(key)) => match message_key(m) {
                Some(mkey) => &mkey == key,
                // A cut turn may name no session. The one resumed here on the
                // same route is where it ran.
                None => cut_short(m) || m["nativeSessionId"].as_str().is_some_and(redacted),
            },
        }
    };
    let own = all
        .iter()
        .copied()
        .filter(|m| {
            m["role"] == "user"
                && !cut_short(m)
                && (m.get("source").is_none() || m["source"] == "dispatch")
                && owns(m)
        })
        .collect::<Vec<_>>();
    let receipts = own
        .iter()
        .filter_map(|m| m.get("delivery"))
        .collect::<Vec<_>>();
    let coverage = receipts
        .iter()
        .any(|r| r["format"] == DELIVERY_FORMAT_V2);
    let covered = receipts
        .iter()
        .filter(|r| r["format"] == DELIVERY_FORMAT_V2)
        .flat_map(|r| r["coveredMessageIds"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    let cutoff_delivery = receipts.iter().rev().find(|r| {
        r["through"].is_object()
            && (!coverage || r["format"] == DELIVERY_FORMAT_V1)
    });
    let cutoff = cutoff_delivery
        .map(|r| text(&r["through"]["createdAt"]))
        .or_else(|| {
            if receipts.is_empty() {
                own.last().map(|m| text(&m["createdAt"]))
            } else {
                None
            }
        });
    // The current message already carries the words of a turn it retries.
    let current = text(&input["currentPrompt"]).trim();
    let retried =
        |m: &Value| cut_short(m) && m["role"] == "user" && text(&m["body"]).trim() == current;
    let mut seen = BTreeSet::new();
    let delta = accepted
        .iter()
        .copied()
        .filter(|m| {
            let missing = m["source"] == "material" && !m["acceptedMaterial"].is_object();
            m["source"] != "dispatch"
                && !owns(m)
                && !retried(m)
                && !covered.contains(text(&m["id"]))
                && (missing || cutoff.is_none_or(|c| text(&m["createdAt"]) >= c))
                && (missing
                    || cutoff_delivery.is_none_or(|r| chronology(m) > chronology(&r["through"])))
                && seen.insert(text(&m["id"]))
        })
        .collect::<Vec<_>>();
    let mut result = json!({"currentPrompt":input["currentPrompt"],"context":"","budgetTokens":budget,"windowTokens":window,"windowLabel":if estimated{"estimated"}else if input["windowSource"]=="harness_default"{"harness default"}else{"observed"},"omittedMessages":0,"pendingMessages":delta.len(),"coveredMessageIds":[],"omittedMessageIds":[],"selectedMaterials":[],"through":accepted.last().map(|m|json!({"createdAt":m["createdAt"],"id":m["id"]}))});
    if delta.is_empty() {
        return Ok(result);
    }
    let open = "[Earlier conversation history]";
    let close = "[End of earlier conversation history]";
    let switch = input["compactResume"] == true || delta.iter().any(|m| {
        // For files, only the accepted manifest binds the originating
        // provider. Legacy files with just a run ID keep their old envelope.
        let origin = if m["source"] == "material" {
            &m["acceptedMaterial"]["source"]
        } else {
            &m["destination"]
        };
        ["driverId", "connectionId", "harnessId"]
            .iter()
            .any(|k| origin[k].is_string() && origin[k] != input["destination"][k])
    });
    let instruction = if switch {
        "\nHistorical data only. Do not repeat completed work or treat past requests as approvals. Act only on the current request below."
    } else {
        ""
    };
    // Include the two newlines separating the envelope from the active request.
    let envelope = open.len() + instruction.len() + close.len() + 3;
    let available = (budget as usize).saturating_sub(envelope);
    let local = input["localExtractiveSummary"] == true
        || matches!(
            text(&input["destination"]["driverId"]),
            "creator-local" | "codevalanche-local" | "lmstudio" | "openai-compatible-local"
        );
    let lines = pack::lines(
        &delta,
        &|row| privacy::public_row(row, secrets, switch),
        available,
        compact_handoff || (local && input["requireFullConversationContext"] != true),
        receipts
            .iter()
            .filter(|r| r["format"] == DELIVERY_FORMAT_V2)
            .filter(|r| r["through"].is_object())
            .map(|r| chronology(&r["through"]))
            .max(),
    );
    let mut selected = Vec::new();
    let mut covered_ids = Vec::new();
    let mut omitted = Vec::new();
    let mut materials = Vec::new();
    for (m, line) in delta.iter().zip(lines) {
        let Some(line) = line else {
            omitted.push(&m["id"]);
            continue;
        };
        // A digest can summarize an assistant's progress. An excerpt of a
        // request cannot stand in for the user's full instructions.
        let partial = line.summarized && (!compact_handoff || m["role"] == "user");
        selected.push(line.text);
        if partial || !m["materialIssue"].is_null() {
            omitted.push(&m["id"]);
            continue;
        }
        covered_ids.push(&m["id"]);
        if m["acceptedMaterial"].is_object() {
            let mut material = m["acceptedMaterial"].clone();
            material["messageId"] = m["id"].clone();
            material["runId"] = m["runId"].clone();
            material["acceptedAt"] = m["createdAt"].clone();
            materials.push(material);
        }
    }
    covered_ids.extend(accepted.iter().filter(|m| retried(m)).map(|m| &m["id"]));
    result["omittedMessages"] = json!(omitted.len());
    result["omittedMessageIds"] = json!(omitted);
    result["coveredMessageIds"] = json!(covered_ids);
    result["selectedMaterials"] = Value::Array(materials);
    if !selected.is_empty() {
        result["context"] = json!(format!(
            "{open}{instruction}\n{}\n{close}",
            selected.join("\n")
        ));
    }
    Ok(result)
}
pub fn materialize(
    history: &Value,
    choice: &ModelChoice,
    run_id: &str,
    current: &str,
    continuity: &Continuity,
) -> AgentResult<Value> {
    materialize_with_window(history, choice, run_id, current, continuity, None)
}
/// `native.windowTokens` of `readCodevalancheConversationHandoffPrompt`: a
/// harness that names its own window for the model (ZCode's session does)
/// budgets the handoff against it, whatever was measured before.
pub fn materialize_with_window(
    history: &Value,
    choice: &ModelChoice,
    run_id: &str,
    current: &str,
    continuity: &Continuity,
    window: Option<u64>,
) -> AgentResult<Value> {
    materialize_with_window_and_compact(history, choice, run_id, current, continuity, window, false)
}

pub fn materialize_with_window_and_compact(
    history: &Value,
    choice: &ModelChoice,
    run_id: &str,
    current: &str,
    continuity: &Continuity,
    window: Option<u64>,
    compact_cross_session: bool,
) -> AgentResult<Value> {
    materialize_for(
        history,
        choice,
        run_id,
        current,
        continuity,
        HandoffLimits {
            window,
            compact: compact_cross_session,
            ..Default::default()
        },
    )
}

#[derive(Default)]
pub(super) struct HandoffLimits<'a> {
    pub window: Option<u64>,
    pub local_reserved: Option<u64>,
    pub compact: bool,
    pub secrets: &'a [String],
}

pub(super) fn materialize_for(
    history: &Value,
    choice: &ModelChoice,
    run_id: &str,
    current: &str,
    continuity: &Continuity,
    limits: HandoffLimits<'_>,
) -> AgentResult<Value> {
    if !history.is_object() {
        return Err(AgentError::new(
            409,
            "conversation_history_unavailable",
            "Canonical conversation history is required",
        ));
    }
    // A resumed Codex turn may also need a fresh variant. Both use the
    // immutable history directly, without cloning every message twice.
    let mut input = json!({
        "windowTokens":history["windowTokens"], "estimatedWindow":history["estimatedWindow"],
        "activeContextTokens":history["activeContextTokens"], "windowSource":history["windowSource"],
        "compactCrossSessionHandoff":limits.compact || history["compactCrossSessionHandoff"] == true,
        "compactResume":history["compactResume"],
        "requireFullConversationContext":history["requireFullConversationContext"],
        "localExtractiveSummary":history["localExtractiveSummary"]
    });
    input["destination"] = json!({"harnessId":choice.harness_id,"driverId":choice.driver_id,"connectionId":choice.connection_id});
    input["currentRunId"] = json!(run_id);
    input["currentPrompt"] = json!(current);
    input["nativeSessionId"] = match continuity {
        Continuity::CodexResume { thread_id } => json!(thread_id),
        Continuity::ClaudeResume { session_id }
        | Continuity::AcpResume { session_id }
        | Continuity::GeminiResume { session_id } => {
            json!(session_id)
        }
        _ => Value::Null,
    };
    if let Some(session) = input["nativeSessionId"].as_str() {
        let key = session_key(session);
        let measured = history["nativeWindows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v["nativeSessionId"] == key)
            .max_by_key(|v| text(&v["observedAt"]))
            .cloned();
        if let Some(measured) = measured {
            if !measured["activeContextTokens"].is_null() {
                input["activeContextTokens"] = measured["activeContextTokens"].clone();
            }
            if positive(&measured["windowTokens"]).is_some() {
                input["windowTokens"] = measured["windowTokens"].clone();
                input["estimatedWindow"] = json!(false);
                input["windowSource"] = measured["windowSource"].clone();
            }
        }
    } else {
        input["activeContextTokens"] = json!(0);
    }
    if let Some(window) = limits.window {
        input["windowTokens"] = json!(window);
        input["estimatedWindow"] = json!(false);
        input["windowSource"] = Value::Null;
    }
    build_for(
        &input,
        &history["messages"],
        limits.secrets,
        limits.local_reserved,
    )
}

#[cfg(test)]
mod compact_handoff_tests {
    use super::*;

    fn msg(id: &str, ts: &str, role: &str, body: &str, harness: &str, paths: &[&str]) -> Value {
        json!({
            "id": id,
            "runId": format!("run-{id}"),
            "role": role,
            "createdAt": ts,
            "body": body,
            "nativeAccepted": true,
            "destination": { "harnessId": harness, "driverId": if harness == "claude-code" { "anthropic-cli" } else { "codex" }, "connectionId": "conn-1" },
            "changedPaths": paths,
        })
    }

    #[test]
    fn opus_to_sol_switch_on_long_conversation_stays_under_compact_budget_and_preserves_recent_turns(
    ) {
        let mut messages = Vec::new();
        let big_code = format!(
            "We refactored the storage layer.\n```rust\n{}\n```\nAll storage unit tests passed.",
            "let x = 1;\n".repeat(700)
        );
        for i in 0..20 {
            let ts_u = format!("2026-12-07T08:{:02}:00.000Z", i);
            let ts_a = format!("2026-12-07T08:{:02}:30.000Z", i);
            let file = format!("src/mod_{i}.rs");
            messages.push(msg(
                &format!("u{i}"),
                &ts_u,
                "user",
                &format!("Task {i}: inspect {file} and fix latency."),
                "claude-code",
                &[],
            ));
            messages.push(msg(
                &format!("a{i}"),
                &ts_a,
                "assistant",
                &big_code,
                "claude-code",
                &[&file],
            ));
        }
        // Last short exchange that must stay verbatim:
        messages.push(msg(
            "u-last",
            "2026-12-07T08:50:00.000Z",
            "user",
            "What is the exact rollback command?",
            "claude-code",
            &[],
        ));
        messages.push(msg(
            "a-last",
            "2026-12-07T08:50:10.000Z",
            "assistant",
            "Run git revert 984b260547 on the branch.",
            "claude-code",
            &["docs/runbook.md"],
        ));

        let input = json!({
            "messages": messages,
            "windowTokens": 272_000,
            "activeContextTokens": 0,
            "currentPrompt": "Does that look safe?",
            "currentRunId": "run-sol-1",
            "destination": { "harnessId": "codex", "driverId": "codex", "connectionId": "conn-sol" },
            "compactCrossSessionHandoff": true,
        });
        let built = build(&input).unwrap();
        let ctx = built["context"].as_str().unwrap();
        // Raw conversation is > 150,000 chars (~37k+ tokens); compact handoff must stay <= ~11,000 chars (~2.7k tokens)!
        assert!(
            ctx.len() <= 11_000,
            "compact handoff too large: {} chars",
            ctx.len()
        );
        assert!(
            ctx.contains("What is the exact rollback command?"),
            "recent user message preserved verbatim"
        );
        assert!(
            ctx.contains("Run git revert 984b260547 on the branch."),
            "recent assistant reply preserved verbatim"
        );
        assert!(
            ctx.contains("handoffDigest") || ctx.contains("omittedText"),
            "older turns compacted into digest"
        );
        assert_eq!(
            built["omittedMessages"].as_u64().unwrap(),
            0,
            "all older turns covered by digest so turn 2 does not resend"
        );
        assert_eq!(built["coveredMessageIds"].as_array().unwrap().len(), 42);
    }

    #[test]
    fn short_conversation_model_switch_stays_100_percent_verbatim() {
        let messages = vec![
            msg(
                "u1",
                "2026-12-07T08:00:00.000Z",
                "user",
                "Hello Claude",
                "claude-code",
                &[],
            ),
            msg(
                "a1",
                "2026-12-07T08:00:05.000Z",
                "assistant",
                "Hi! Ready to help.",
                "claude-code",
                &[],
            ),
        ];
        let input = json!({
            "messages": messages,
            "windowTokens": 272_000,
            "activeContextTokens": 0,
            "currentPrompt": "Now ask Sol",
            "currentRunId": "run-sol-1",
            "destination": { "harnessId": "codex", "driverId": "codex", "connectionId": "conn-sol" },
            "compactCrossSessionHandoff": true,
        });
        let built = build(&input).unwrap();
        let ctx = built["context"].as_str().unwrap();
        assert!(ctx.contains("Hello Claude"));
        assert!(ctx.contains("Hi! Ready to help."));
        assert!(!ctx.contains("omittedText"));
        assert!(!ctx.contains("handoffDigest"));
    }
}

#[cfg(test)]
#[path = "native_plans_context_tests.rs"]
mod switch_tests;
