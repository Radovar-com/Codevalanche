//! `missions_correct` (SPEC-SINCRONIZARE "Corrected message"; risk 5): when
//! something the coordinator wrote to the owner is no longer true, it says
//! which words and what is true now. The Studio strikes those words through
//! in its earlier message and adds "[Corrected: …]". Nothing is rewritten:
//! the message stays as it was stored, the correction lives beside it in the
//! project's settings (older builds ignore it).
//!
//! Execuție 36 (COR-K): a correction names the ONE message it corrects
//! (`messageAt`, that message's creation time: the newest of the
//! coordinator's messages, written before the correction, that holds the
//! words). Another message with the same phrase is never struck through.
//! Corrections kept by older builds get their message the same way when the
//! Overview is read (`mark_correction_targets`), never rewritten on disk.

use serde_json::{json, Value};

use crate::engine::{ChatRow, Missions};
use crate::error::{MissionsError, MissionsResult};

/// The words quoted from the earlier message, at most.
pub const WRONG_MAX: usize = 500;
/// The correction, at most.
pub const CORRECTION_MAX: usize = 500;
/// Corrections kept per project: the oldest go first.
pub const KEEP: usize = 20;
/// How far back in the coordinator's conversation the quoted words are looked for.
pub const LOOKBACK: usize = 200;

/// Spacing and markdown emphasis do not count when the quote is compared.
fn comparable(text: &str) -> String {
    text.replace(['*', '`'], "").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn at_ms(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

/// The message a correction is about: the newest coordinator message holding
/// the quoted words, among those written before `before_ms` (when known).
fn target<'a>(rows: &'a [ChatRow], wrong: &str, before_ms: Option<i64>) -> Option<&'a ChatRow> {
    let quoted = comparable(wrong);
    rows.iter().rev().find(|row| {
        row.role == "assistant"
            && comparable(&row.text).contains(&quoted)
            && match (before_ms, at_ms(&row.at)) {
                (Some(before), Some(at)) => at <= before,
                _ => true,
            }
    })
}

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_tool_invalid", message)
}

impl Missions {
    /// Records a correction; returns it as the Studio reads it.
    pub fn correct(&self, workspace_id: &str, wrong: &str, correction: &str) -> MissionsResult<Value> {
        let (wrong, correction) = (wrong.trim(), correction.trim());
        if wrong.is_empty() || correction.is_empty() {
            return Err(invalid("Give wrong (the exact words from your earlier message) and correction (what is true now)."));
        }
        if wrong.contains('\n') {
            return Err(invalid("wrong is one line: quote the exact words, not a whole paragraph."));
        }
        if wrong.chars().count() > WRONG_MAX || correction.chars().count() > CORRECTION_MAX {
            return Err(invalid(format!("wrong and correction have at most {WRONG_MAX} characters each.")));
        }
        // Maintainer, 14 Nov 2026: a correction was accepted for words the coordinator
        // never wrote. They must be in one of its own earlier messages.
        let project = self.project_of(workspace_id)?;
        let rows = self.ports.read_conversation(&project, &project.coordinator_conversation_id, LOOKBACK)?;
        let Some(said) = target(&rows, wrong, None) else {
            return Err(invalid("These words are not in any of your earlier messages to the owner. Quote them exactly as you wrote them, or correct nothing."));
        };
        // The one message it corrects: the newest that said it (COR-K).
        let entry = json!({"wrong": wrong, "correction": correction, "atMs": self.ports.now_ms(), "messageAt": said.at});
        let stored = entry.clone();
        let project = self.store.update_project(workspace_id, move |p| {
            p.settings.corrections.push(stored);
            let extra = p.settings.corrections.len().saturating_sub(KEEP);
            p.settings.corrections.drain(..extra);
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(entry)
    }
}

impl Missions {
    /// The Overview's corrections each name the message they correct. One
    /// kept by an older build (no `messageAt`) gets the newest coordinator
    /// message, written before it, that holds its words; one whose message is
    /// no longer in the conversation gets `messageAt: null` and strikes nothing.
    pub fn mark_correction_targets(&self, workspace_id: &str, view: &mut Value) {
        let Some(items) = view["corrections"].as_array_mut() else { return };
        if items.iter().all(|c| c.get("messageAt").is_some()) {
            return;
        }
        let rows = self.project_of(workspace_id).ok()
            .and_then(|p| self.ports.read_conversation(&p, &p.coordinator_conversation_id, LOOKBACK).ok())
            .unwrap_or_default();
        for item in items.iter_mut().filter(|c| c.get("messageAt").is_none()) {
            let wrong = item["wrong"].as_str().unwrap_or_default().to_owned();
            let found = target(&rows, &wrong, item["atMs"].as_i64()).map(|row| row.at.clone());
            item["messageAt"] = json!(found);
        }
    }
}
