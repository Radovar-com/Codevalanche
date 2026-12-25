//! An attention list may contain gaps. A native decision must still see
//! every pending card or none, so the two projections cannot be interchanged.
use super::{attention_item, attention_limits, event_card, Agent};
use serde_json::{json, Value};

pub(super) fn pending_events<'a>(
    events: &'a [Value],
    state: &'a Value,
) -> impl Iterator<Item = Option<&'a Value>> + 'a {
    let approvals = state["pendingApprovalIds"].as_array().into_iter().flatten();
    let questions = Some(&state["pendingUserQuestion"])
        .into_iter()
        .chain(state["queuedUserQuestions"].as_array().into_iter().flatten())
        .filter(|q| q["status"] == "waiting")
        .map(|q| &q["requestId"]);
    approvals
        .map(|id| ("approval.requested", "approvalId", id))
        .chain(questions.map(|id| ("user_question.requested", "requestId", id)))
        .map(move |(kind, key, id)| {
            events.iter().rev().find(|e| e["kind"] == kind && &e["payload"][key] == id)
        })
}

enum Row {
    Card((u64, Value)),
    Unavailable(Option<u64>),
}

impl Row {
    fn sequence(&self) -> Option<u64> {
        match self {
            Self::Card((seq, _)) => Some(*seq),
            Self::Unavailable(seq) => *seq,
        }
    }
}

#[derive(Default)]
pub struct AttentionRows(Vec<Row>);

/// Project only for display. The owner of the approval vocabulary supplies
/// the scope check, independently of shell detection and risk classification.
pub fn attention_rows(
    events: &[Value],
    state: &Value,
    workspace_root: &str,
    redact: &dyn Fn(&str) -> String,
    known_scope: &dyn Fn(&Value) -> bool,
) -> AttentionRows {
    let mut rows: Vec<_> = pending_events(events, state).map(|event| {
        let Some(event) = event else { return Row::Unavailable(None) };
        let Some(seq) = event["seq"].as_u64().filter(|s| *s > 0) else {
            return Row::Unavailable(None);
        };
        if event["kind"] == "approval.requested" && !known_scope(&event["payload"]["scope"]) {
            return Row::Unavailable(Some(seq));
        }
        match event_card(event, state, workspace_root, redact) {
            Some(card) => Row::Card(card),
            None => Row::Unavailable(Some(seq)),
        }
    }).collect();
    rows.sort_by_key(|row| (row.sequence().is_none(), row.sequence()));
    AttentionRows(rows)
}

impl AttentionRows {
    pub(super) fn strict(cards: Vec<(u64, Value)>) -> Self {
        Self(cards.into_iter().map(Row::Card).collect())
    }

    pub(super) fn items(&self, agent: &Agent, block: &str) -> Vec<Value> {
        if self.0.is_empty() {
            return vec![attention_item(agent, None)];
        }
        self.0.iter().enumerate().map(|(index, row)| {
            let mut item = match row {
                Row::Card(card) => attention_item(agent, Some(card)),
                Row::Unavailable(seq) => {
                    // Older readers reject an unknown request kind. Retain the
                    // identity, but never send a made-up request or command.
                    let mut item = attention_item(agent, None);
                    if !agent.title.trim().is_empty() {
                        item["label"] = json!(agent.title.chars().take(attention_limits::ITEM_LABEL_SCALARS).collect::<String>());
                    }
                    if let (Some(seq), Some(run)) = (seq, agent.run_id.as_deref()) {
                        item["requestRevision"] = json!(seq);
                        item["requestEventRef"] = json!(format!("native-request:{run}:{seq}"));
                    }
                    item
                }
            };
            match row.sequence() {
                Some(seq) if index > 0 => item["itemId"] = json!(format!("{block}:{seq}")),
                None => item["itemId"] = json!(format!("{block}:unavailable:{index}")),
                _ => {}
            }
            item
        }).collect()
    }
}
