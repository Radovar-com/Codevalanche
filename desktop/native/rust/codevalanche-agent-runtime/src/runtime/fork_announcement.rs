//! #183: what a forked conversation's first native turn says on its own run
//! (`planCodevalancheNativeFork(...).announce`, codevalancheConversationNativeFork.ts):
//! the `codevalanche.native_fork.v1` receipt (an artifact a later lineage walk
//! reads back for failed attempts) and, when the turn starts fresh or the
//! session misses copied messages, one summary line for the person.
//!
//! Only a turn with no session of its own asks. Claude Code announces once
//! the child started; Codex once its thread is ready, saying "fresh" when the
//! harness refused the fork in-turn. Replayed against
//! Node's frozen answers (tests/fork_announcement.rs).
use super::plan_stores::fork_lineage::{FreshReason, Lineage};
use serde_json::{json, Value};

pub const FORMAT: &str = super::plan_stores::fork_lineage::NATIVE_FORK_FORMAT;

/// The decided plan's facts the announcement needs.
#[derive(Clone, Debug, PartialEq)]
pub struct ForkAnnouncement {
    pub harness_id: String,
    /// The turn continues the source's session (Claude `--fork-session`, Codex `thread/fork`).
    pub launch: bool,
    pub reason: Option<FreshReason>,
    pub source_run_id: Option<String>,
    pub not_in_memory: usize,
    /// `origin.destination.harnessId`, for the "other app" sentence.
    pub origin_harness: Option<String>,
}

/// `planCodevalancheNativeFork` without its source read: `launch` is what the
/// continuity store decided (it reads the source only for an origin on this
/// harness with no failed attempt). `None`: nothing to announce.
pub fn plan(harness_id: &str, has_native_session: bool, lineage: impl FnOnce() -> Result<Lineage, ()>, launch: bool) -> Option<ForkAnnouncement> {
    if has_native_session {
        return None;
    }
    let lineage = lineage().unwrap_or(Lineage::Fresh(FreshReason::LineageUnreadable));
    let (origin, mut reason) = match lineage {
        Lineage::NotForked => return None,
        Lineage::Fresh(reason) => (None, Some(reason)),
        Lineage::Origin(origin) => (Some(origin), None),
    };
    let mut launch_kept = false;
    if let Some(origin) = &origin {
        if origin.destination.harness_id != harness_id {
            reason = Some(FreshReason::OtherHarness);
        } else if let Some(failed) = origin.failed_attempt(harness_id) {
            reason = Some(failed);
        } else if launch {
            launch_kept = true;
        } else {
            reason = Some(FreshReason::SourceSessionUnavailable);
        }
    }
    Some(ForkAnnouncement {
        harness_id: harness_id.into(),
        launch: launch_kept,
        reason,
        source_run_id: origin.as_ref().map(|o| o.source_run_id.clone()),
        not_in_memory: origin.as_ref().map_or(0, |o| o.not_in_memory),
        origin_harness: origin.map(|o| o.destination.harness_id),
    })
}

fn describe_harness(harness_id: &str) -> &'static str {
    match harness_id {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "gemini-cli" => "Gemini CLI",
        _ => "another AI app",
    }
}

fn describe_fresh(reason: FreshReason, label: &str, origin_harness: Option<&str>) -> String {
    match reason {
        FreshReason::NeverAnswered => "nothing copied into it was answered by an AI app, so there is no session to continue.".into(),
        FreshReason::LineageUnreadable => "the original conversation could not be read.".into(),
        FreshReason::OtherHarness => format!("its last answer came from {}, and {label} cannot continue another app's session.", describe_harness(origin_harness.unwrap_or(""))),
        FreshReason::SourceSessionUnavailable => format!("{label} on this account does not hold the original conversation's session."),
        FreshReason::SourceSessionMissing => format!("{label} no longer has the original conversation's session."),
        FreshReason::ForkRefused => format!("{label} could not continue the original conversation's session."),
    }
}

impl ForkAnnouncement {
    /// `announce(emit, outcome)`: the evidence items (`{kind, content}`), in
    /// order. `refused` is the harness's in-turn answer
    /// (`source_session_missing` or `fork_refused`).
    pub fn evidence(&self, refused: Option<&str>) -> Vec<Value> {
        let refused = match refused {
            Some("source_session_missing") => Some(FreshReason::SourceSessionMissing),
            Some(_) => Some(FreshReason::ForkRefused),
            None => None,
        };
        let fresh = refused.or(if self.launch { None } else { self.reason });
        let receipt = json!({"format":FORMAT,"harnessId":self.harness_id,"outcome":if fresh.is_some() {"fresh"} else {"forked"},
            "reason":fresh.map(FreshReason::as_str),"sourceRunId":self.source_run_id});
        let mut out = vec![json!({"kind":"artifact","content":codevalanche_projects::fs::json_stringify(&receipt, false)})];
        let label = describe_harness(&self.harness_id);
        if let Some(fresh) = fresh {
            out.push(json!({"kind":"summary","content":format!("This fork started a new {label} session: {} The messages copied from the original conversation are shown, but the agent does not remember them.", describe_fresh(fresh, label, self.origin_harness.as_deref()))}));
        } else if self.source_run_id.is_some() && self.not_in_memory > 0 {
            let one = self.not_in_memory == 1;
            let copied = if one { "The 1 copied message".to_owned() } else { format!("The {} copied messages", self.not_in_memory) };
            out.push(json!({"kind":"summary","content":format!("{label} continues the original conversation's session up to its last answer. {copied} after that answer {} shown, but not in its memory.", if one { "is" } else { "are" })}));
        }
        out
    }
}
