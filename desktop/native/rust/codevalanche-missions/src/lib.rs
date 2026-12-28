//! Missions v2 (Projects), built simply.
//!
//! The coordinator is an ordinary conversation whose runs get five tools
//! ([`tools`]). Helper agents are rows in the one local database
//! ([`store`], eight [`model::AgentState`]s). When an agent ends, waits or
//! fails, the app writes the result into the coordinator chat and wakes the
//! coordinator ([`engine`]); nothing has to be acknowledged. A watchdog
//! without AI ([`watchdog`]) nudges a silent agent, restarts it once, then
//! shows "Waiting on you". The owner's message is never refused.
//!
//! This crate is pure domain: no processes, no HTTP. The shell composes it
//! over the agent runtime, the conversations store and the workspace registry.

pub mod answer_sources;
pub mod answers;
pub mod approvals;
pub mod budget;
pub mod context_use;
pub mod controls;
pub mod discovery;
pub mod engine;
pub mod goal_move;
pub mod injection;
pub mod limits;
pub mod links;
pub mod error;
pub mod memory;
pub mod merge;
pub mod migrate;
pub mod mission_finish;
pub mod requests;
pub mod mission_result;
pub mod model;
pub mod models;
pub mod owner_actions;
pub mod owner_notices;
pub mod late_observations;
pub mod peer_lines;
pub mod project_messages;
pub mod plan;
mod post_receipts;
mod agent_choice;
mod start_memory;
mod takeover;
mod cut_off;
mod outward;
mod why_started;
mod owed_answers;
pub mod questions;
pub mod check_runner;
pub mod recheck;
mod project_commands;
pub mod corrections;
pub mod decisions;
pub mod dependencies;
pub mod repo_choice;
pub mod remember;
pub mod repo_roots;
pub mod remote;
pub mod report;
pub mod restore;
pub mod resources;
mod result_library;
pub mod routines;
mod routine_store;
pub mod shared_files;
pub mod steps;
pub(crate) mod coordinator_steer;
pub mod steering;
pub mod store;
pub mod text;
pub mod tools;
pub mod turns;
pub mod dimensions;
mod model_history;
mod lessons;
pub mod cross;
pub mod cli_context;
pub mod usage;
pub mod usage_scope;
pub mod verify;
pub mod views;
mod visit_state;
pub mod visits;
pub mod board;
pub mod excerpt;
pub mod short_text;
pub mod watch;
pub mod wake_batches;
pub mod watchdog;
mod unverified;
pub mod zones;
pub mod zone_turns;

pub use error::{MissionsError, MissionsResult};
pub use model::*;
pub use engine::{CoordinatorTurn, FailureClass, FileRestore, Missions, Observation, Phase, Polled, Ports, Role, RunStart, TurnFiles};
pub use store::MissionsStore;

#[cfg(test)]
mod n10_f3_prompt_tests;
#[cfg(test)]
mod n10_f3_service_tests;
#[cfg(test)]
mod n10_z9_tests;
#[cfg(test)]
mod n10_guard_tests;
#[cfg(test)]
mod n10_i3_tests;
#[cfg(test)]
mod n10_probes_tests;
#[cfg(test)]
mod n10_g1a_tests;
#[cfg(test)]
mod n10_threads_tests;
#[cfg(test)]
mod n10_r2_tests;
#[cfg(test)]
mod n10_bg_resume_tests;
#[cfg(test)]
mod sol_24n_0035_tests;
#[cfg(test)]
mod sol_24n_0036_tests;
#[cfg(test)]
mod excerpt_tests;
#[cfg(test)]
mod pause_tests;
#[cfg(test)]
mod plan_tests;
#[cfg(test)]
mod agent_choice_tests;
#[cfg(test)]
mod why_started_tests;
#[cfg(test)]
mod project_messages_tests;
#[cfg(test)]
mod cut_off_tests;
#[cfg(test)]
mod takeover_tests;
#[cfg(test)]
mod outward_tests;
#[cfg(test)]
mod start_memory_tests;
#[cfg(test)]
mod memory_kept_tests;
#[cfg(test)]
mod usage_scope_tests;
#[cfg(test)]
mod usage_truth_tests;
#[cfg(test)]
mod board_tests;
#[cfg(test)]
mod short_text_tests;
#[cfg(test)]
mod stop_takeover_23d_tests;
#[cfg(test)]
mod stop_tine_27n_tests;
#[cfg(test)]
mod stop_direct_27n_tests;
#[cfg(test)]
mod n10_g1b_tests;
#[cfg(test)]
mod n10_r6_tests;
#[cfg(test)]
mod n10_g4_tests;
#[cfg(test)]
mod n10_g2a_tests;
#[cfg(test)]
mod n10_g2b_tests;
#[cfg(test)]
mod n10_nativ_limita_tests;
#[cfg(test)]
mod n10_a2_tests;
#[cfg(test)]
mod n10_a2b_tests;
#[cfg(test)]
mod n10_test_names_tests;
#[cfg(test)]
mod store_tests;
#[cfg(test)]
mod n10_f3_v2_store_tests;
#[cfg(test)]
mod n10_f3_v3_tests;
#[cfg(test)]
mod approvals_tests;
#[cfg(test)]
mod engine_tests;
#[cfg(test)]
mod engine_gap_tests;
#[cfg(test)]
mod engine_retire_tests;
#[cfg(test)]
mod mission_finish_tests;
#[cfg(test)]
mod coordinator_revision_tests;
#[cfg(test)]
mod verify_tests;
#[cfg(test)]
mod n10_a1_dimensions_tests;
#[cfg(test)]
mod owner_status_tests;
#[cfg(test)]
mod shared_files_tests;
#[cfg(test)] mod n10_c2_a3_a2_tests;
#[cfg(test)] mod n10_sol_f01_tests;
#[cfg(test)] mod n10_r2_restart_tests;
#[cfg(test)] mod n10_h3_tests;
#[cfg(test)] mod n10_h2_tests;
#[cfg(test)] mod n11694_tests;
#[cfg(test)] mod n10_r3_tools_tests;

#[cfg(test)]
mod a36_result_library_tests;
#[cfg(test)] mod b3_decisions_tests;
#[cfg(test)] mod b4_reopen_tests;
#[cfg(test)] mod b5_result_tests;
#[cfg(test)] mod b6_visit_tests;
#[cfg(test)] mod b1_stop_one_tests;
#[cfg(test)] mod owners_turn_failed_tests;
#[cfg(test)] mod coordinator_heard_tests;
#[cfg(test)]
mod coordinator_passes_tests;
#[cfg(test)] mod coordinator_steer_tests;
#[cfg(test)] mod requests_tests;
#[cfg(test)] mod verdict_tests;
#[cfg(test)] mod hold_tests;
#[cfg(test)] mod verdict_state_tests;
#[cfg(test)] mod stop_checked_tests;
#[cfg(test)] mod told_when_done_tests;

#[cfg(test)]
mod restore_tests;
#[cfg(test)]
mod verif_f02_tests;
#[cfg(test)]
mod verif_f04_tests;
#[cfg(test)]
mod verif_f10_tests;
#[cfg(test)]
mod probe_n_start_tests;
#[cfg(test)]
mod told_with_its_note_tests;
#[cfg(test)]
mod approvals_elsewhere_tests;
