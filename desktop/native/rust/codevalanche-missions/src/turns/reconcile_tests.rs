use super::{TurnEnd, TurnOrigin};
use crate::engine::Phase;
use crate::engine_tests::{setup, start, WS};

#[test]
fn reconciliation_keeps_active_turns_and_only_failure_errors() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "one", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    for (run, phase) in [
        ("waiting", Phase::Waiting),
        ("quota", Phase::QuotaPaused),
        ("cancelled", Phase::Cancelled),
        ("failed", Phase::Failed),
        ("interrupted", Phase::Interrupted),
    ] {
        m.record_turn_start(WS, &agent.conversation_id, run, TurnOrigin::Peer, None).unwrap();
        fake.set(run, phase, "  partial  ", 2);
        fake.w().runs.get_mut(run).unwrap().error = Some("detail".into());
    }
    let (closed, complete) = m.reconcile_open_turns(WS).unwrap();
    assert!(complete);
    assert_eq!(closed.len(), 3);
    for (row, end) in closed.iter().zip([TurnEnd::Stopped, TurnEnd::Failed, TurnEnd::Interrupted]) {
        assert_eq!(row.end, Some(end));
        assert_eq!(row.answer.as_deref(), Some("  partial  "));
        assert_eq!(row.error.as_deref(), (end != TurnEnd::Stopped).then_some("detail"));
    }
    assert!(m.reconcile_open_turns(WS).unwrap().0.is_empty());
}
