//! GET `/agent/runs/[runId]/steps`: one turn's steps, its subagents' summaries
//! and one subagent's transcript, folded from the run's own journal.
//!
//! Ported whole from the Node owners the route composes:
//! `codevalancheAgentRunSteps.ts` / `codevalancheChatStepsState.ts` (the fold),
//! `codevalancheAgentRunStepModel.ts`, `…RunStepText.ts`, `…RunStepOutput.ts`,
//! `…RunStepDescriptions.ts`, `…ShellCommandDisplay.ts`, `…RunItemReaders.ts`,
//! `…RunKeptAnswer.ts`, `…RunHarnessToolCalls.ts`, `…CodexSubagents.ts`,
//! `…CodexSubagentThreadEvents.ts`, `…NativeSubagentSignals.ts`,
//! `…SubagentTranscripts.ts`, the run-limit note reader and the terminal
//! redaction. The studio projection redaction is the one already ported in
//! `http/runs/redaction.rs`.
pub(crate) mod codex_subagents;
pub(crate) mod describe;
pub(crate) mod harness_calls;
pub(crate) mod js;
pub(crate) mod native_subagents;
mod model_metadata;
pub(crate) mod output;
pub mod route;
mod run_notice;
pub(crate) mod shell;
pub(crate) mod state;
#[cfg(test)]
mod stopped_command_tests;
pub(crate) mod text;
pub(crate) mod transcripts;

use serde_json::Value;

/// `CODEVALANCHE_AGENT_RUN_STEP_LIMITS`.
pub(crate) struct Limits {
    pub steps: usize,
    pub output_lines: usize,
    pub line_chars: usize,
    pub label_chars: usize,
    pub snapshot_output_chars: usize,
    pub narration_items: usize,
    pub narration_chars: usize,
    pub snapshot_narration_chars: usize,
    pub subagent_text_chars: usize,
    pub review_rationale_chars: usize,
}
pub(crate) const LIMITS: Limits = Limits {
    steps: 300,
    output_lines: 40,
    line_chars: 300,
    label_chars: 400,
    snapshot_output_chars: 400_000,
    narration_items: 200,
    narration_chars: 4_000,
    snapshot_narration_chars: 120_000,
    subagent_text_chars: 4_000,
    review_rationale_chars: 2_000,
};

/// `[...events].sort((l, r) => l.seq - r.seq)` (stable).
pub(crate) fn by_seq(events: &[Value]) -> Vec<&Value> {
    let mut sorted: Vec<&Value> = events.iter().collect();
    sorted.sort_by(|a, b| {
        let (x, y) = (a["seq"].as_f64(), b["seq"].as_f64());
        match (x, y) {
            (Some(x), Some(y)) => x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal),
            _ => std::cmp::Ordering::Equal,
        }
    });
    sorted
}

pub use route::{fold_run_steps, fold_subagent_summaries, fold_subagent_transcript, run_steps_for_search};
