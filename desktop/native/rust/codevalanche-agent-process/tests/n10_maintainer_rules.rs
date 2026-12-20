//! CONTRACT-rust (n10-NATIV, Maintainer, 15 Nov 2026), the agent-process half:
//! Maintainer's rule "Stop doesn't kill what the agent started". A person's Stop
//! ends only the CLI's turn, as Ctrl+C in its terminal; a dev server or any
//! other process the agent started keeps running. The cases are the B2-stop
//! guards, run here under the rule's name so
//! `cargo test -p codevalanche-agent-process --test n10_maintainer_rules` and the
//! `n10_maintainer_rules` filter of `scripts/maintainer-rules-check.ps1` find them.
#[path = "n10_nativ_end_direct_child.rs"]
mod n10_maintainer_rules_stop_does_not_kill_what_the_agent_started;
