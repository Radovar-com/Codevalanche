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
mod command_queue;
#[cfg(test)]
mod command_queue_tests;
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
mod wire;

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
const STEP_MAX_ROWS: usize = 300;
const STEP_OUTPUT_LINES: usize = 40;
const STEP_LINE_CHARS: usize = 300;
const STEP_LABEL_CHARS: usize = 400;
const STEP_SNAPSHOT_OUTPUT_CHARS: usize = 400_000;
const STEP_NARRATION_ITEMS: usize = 200;
const STEP_NARRATION_CHARS: usize = 4_000;
const STEP_SNAPSHOT_NARRATION_CHARS: usize = 120_000;
const STEP_SUBAGENT_TEXT_CHARS: usize = 4_000;
const STEP_REVIEW_RATIONALE_CHARS: usize = 2_000;
pub(crate) const LIMITS: Limits = Limits {
    steps: STEP_MAX_ROWS,
    output_lines: STEP_OUTPUT_LINES,
    line_chars: STEP_LINE_CHARS,
    label_chars: STEP_LABEL_CHARS,
    snapshot_output_chars: STEP_SNAPSHOT_OUTPUT_CHARS,
    narration_items: STEP_NARRATION_ITEMS,
    narration_chars: STEP_NARRATION_CHARS,
    snapshot_narration_chars: STEP_SNAPSHOT_NARRATION_CHARS,
    subagent_text_chars: STEP_SUBAGENT_TEXT_CHARS,
    review_rationale_chars: STEP_REVIEW_RATIONALE_CHARS,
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
