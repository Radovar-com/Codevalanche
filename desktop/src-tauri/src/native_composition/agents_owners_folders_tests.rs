//! Replays `scripts/fn3/execution-folders-oracle.mts`: the incumbent's
//! additional-folder materialization on a synthetic profile (the folders a run
//! gets, its refusals, the workspaces it registers), and its path rules.
use super::*;
use std::sync::Arc;

fn oracle() -> Value {
    serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/execution-folders-node.json")).unwrap()
}
