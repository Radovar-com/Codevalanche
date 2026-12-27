//! How a card for the owner is stored and answered.
use super::{OwnerCard, OwnerCardKind};
use crate::{Missions, MissionsResult};
use serde_json::{json, Value};

/// The most of a message an owner's card shows; the whole of it is in the agent's chat.
const WORDS_MAX: usize = 300;

impl OwnerCardKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            OwnerCardKind::WakeFailed => "wake_failed",
            OwnerCardKind::WakeRefused => "wake_refused",
            OwnerCardKind::DeliveryUnconfirmed => "delivery_unconfirmed",
        }
    }
    pub(super) fn parse(value: &str) -> Option<Self> {
        match value {
            "wake_failed" => Some(OwnerCardKind::WakeFailed),
            "wake_refused" => Some(OwnerCardKind::WakeRefused),
            "delivery_unconfirmed" => Some(OwnerCardKind::DeliveryUnconfirmed),
            _ => None,
        }
    }
}

impl OwnerCardKind {
    /// The kind as the owner's card route names it.
    pub fn name(self) -> &'static str {
        self.as_str()
    }
}

crate::views::public_view!(OwnerCardReceipt {
    "id" => id: i64,
    "kind" => kind: &'static str,
    "eventCount" => event_count: usize,
    "createdAtMs" => created_at_ms: i64,
});

impl OwnerCard {
    #[cfg(test)]
    pub(crate) fn receipt_fields() -> Value {
        OwnerCardReceipt::wire_fields()
    }

    /// A3 0005: the card as the owner's card route answers it: what it is
    /// and how many updates wait on it, never the events themselves.
    pub fn as_json(&self) -> Value {
        json!(OwnerCardReceipt {
            id: self.id,
            kind: self.kind.name(),
            event_count: self.event_ids.len(),
            created_at_ms: self.created_at_ms,
        })
    }
}

impl Missions {
    /// The open cards as the owner reads them: with `agent` and `words`, a
    /// message an agent may not have got; otherwise `updates`, the agents whose
    /// updates wait on the card, never the updates' own text. `retried`: an
    /// earlier card of the same updates was already tried again.
    pub fn open_owner_cards_json(&self, workspace: &str) -> MissionsResult<Vec<Value>> {
        let (closed, cards): (Vec<_>, Vec<_>) = self.store.owner_cards(workspace)?.into_iter().partition(|card| card.resolved);
        if cards.is_empty() {
            return Ok(vec![]);
        }
        // Each failed try makes a card of its own: only the updates tell that
        // this one was tried again already.
        let tried: std::collections::HashSet<i64> = closed.into_iter().flat_map(|card| card.event_ids).collect();
        let agents = self.store.agents(workspace)?;
        let named = |id: &str| agents.iter().find(|a| a.agent_id == id).map(|a| json!({"title": a.title, "conversationId": a.conversation_id}));
        cards.iter().map(|card| {
            let mut view = card.as_json();
            if card.event_ids.iter().any(|id| tried.contains(id)) {
                view["retried"] = json!(true);
            }
            let aside = match card.kind {
                OwnerCardKind::DeliveryUnconfirmed => self.store.unconfirmed_words(workspace, &card.reference)?,
                _ => None,
            };
            if let Some(row) = aside {
                view["agent"] = json!(named(row.agent()));
                view["words"] = json!(crate::text::bound(row.words(), WORDS_MAX));
                return Ok(view);
            }
            let mut updates: Vec<Value> = vec![];
            for item in self.store.inbox_rows(workspace, &card.event_ids)? {
                if let Some(from) = named(crate::owner_actions::note_agent(&item).unwrap_or(&item.kind)).filter(|from| !updates.contains(from)) {
                    updates.push(from);
                }
            }
            view["updates"] = json!(updates);
            Ok(view)
        }).collect()
    }
}
