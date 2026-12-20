//! With the production `workspace.browser`, `workspace.computer` and
//! `workspace.turns` owners and doubles for the other slots, the run runtime
//! composes; without any one of them, it refuses and opens no journal.
use super::*;

fn production(root: &Path, journal: &Path) -> RunRuntimeOwners {
    let mut owners = complete_owners(root, journal);
    owners.workspace.browser = Some(super::super::super::agents_owners_browser::browser_owner());
    owners.workspace.computer = Some(super::super::super::agents_owners_computer::computer_owner(&BTreeMap::new()));
    owners.workspace.turns = Some(super::super::super::agents_owners_turns::turns_owner());
    owners
}

#[test]
fn the_runtime_composes_with_the_production_workspace_owners() {
    let fixture = Fixture::new();
    let root = fixture.home.clone();
    for (slot, journal) in [("workspace.browser", "journal-b"), ("workspace.computer", "journal-c"), ("workspace.turns", "journal-t")] {
        let mut without = production(&root, &fixture.profile.join(journal));
        match slot {
            "workspace.browser" => without.workspace.browser = None,
            "workspace.computer" => without.workspace.computer = None,
            _ => without.workspace.turns = None,
        }
        assert_eq!(without.missing(), vec![slot]);
        assert!(compose_runtime(without).is_none());
        assert!(!fixture.profile.join(journal).exists());
    }
    let composed = compose_runtime(production(&root, &fixture.profile.join("journal"))).expect("every owner is live");
    assert!(!composed.runtime.stop_requested("run_absent"));
}

/// `live_owners` fills the three slots from the launch values alone.
#[test]
fn live_owners_fill_the_workspace_slots() {
    let owners = live_owners(&BTreeMap::new());
    let missing = owners.missing();
    for slot in ["workspace.browser", "workspace.computer", "workspace.turns"] {
        assert!(!missing.contains(&slot), "{slot} missing from {missing:?}");
    }
}
