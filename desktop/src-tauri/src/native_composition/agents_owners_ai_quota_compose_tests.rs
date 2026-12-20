//! With the production `ai` and `quota` owners and doubles for the other
//! slots, the run runtime composes; without either, it refuses and opens no
//! journal.
use super::*;
use codevalanche_agent_runtime::runtime::quota_owner::{Fn2ReadinessFacts, NativeQuotaOwner};

fn production(root: &Path, journal: &Path) -> RunRuntimeOwners {
    let mut owners = complete_owners(root, journal);
    let home = BTreeMap::from([("HOME".to_owned(), root.join("home").to_string_lossy().into_owned())]);
    let (owner, context) =
        super::super::super::agents_owners_ai::tests::synthetic(&root.join("fn2-profile"), home);
    owners.ai = Some(
        super::super::super::agents_owners_ai::port(owner.clone(), context.clone()).expect("FN-2 port")
            as Arc<dyn NativeAiPort>,
    );
    owners.quota = Some(Arc::new(QuotaService::new(Arc::new(NativeQuotaOwner {
        user_data: Some(root.join("fn2-profile")),
        facts: Arc::new(Fn2ReadinessFacts { owner, context }),
    }))));
    owners
}

#[test]
fn the_runtime_composes_with_the_production_ai_and_quota_owners() {
    let fixture = Fixture::new();
    let root = fixture.home.clone();
    let mut without_ai = production(&root, &fixture.profile.join("journal-ai"));
    without_ai.ai = None;
    assert_eq!(without_ai.missing(), vec!["ai"]);
    assert!(compose_runtime(without_ai).is_none());
    let mut without_quota = production(&root, &fixture.profile.join("journal-quota"));
    without_quota.quota = None;
    assert_eq!(without_quota.missing(), vec!["quota"]);
    assert!(compose_runtime(without_quota).is_none());
    assert!(!fixture.profile.join("journal-ai").exists() && !fixture.profile.join("journal-quota").exists());

    let composed = compose_runtime(production(&root, &fixture.profile.join("journal")))
        .expect("every owner is live");
    // The gate's Stop question reaches the composed runtime.
    assert!(!composed.runtime.stop_requested("run_absent"));
}
