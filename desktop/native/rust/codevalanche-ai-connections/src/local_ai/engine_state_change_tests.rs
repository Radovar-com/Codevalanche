//! What the engine owner announces, and to whom.
use super::*;

#[test]
fn status_resolves_each_tag_once_including_refusals_and_preserves_loaded_window() {
    let catalog = load_catalog().unwrap();
    let mut resolved = Vec::new();
    let windows = effective_windows(
        ["active", "second", "second", "failed", "absent", "active", "failed", "absent"].into_iter(),
        &json!({"tag":"active","modelReady":true,"contextWindowTokens":98304}),
        |tag| {
            resolved.push(tag.to_owned());
            if tag == "absent" { return None; }
            let mut model = catalog[0].clone();
            model.tag = tag.to_owned();
            Some(model)
        },
        |models| {
            assert_eq!(models.iter().map(|m| m.tag.as_str()).collect::<Vec<_>>(), ["second", "failed"]);
            vec![Some(4096), None]
        },
    );
    assert_eq!(resolved, ["active", "second", "failed", "absent"]);
    assert_eq!(windows["active"], Some(98304));
    assert_eq!(windows["second"], Some(4096));
    assert_eq!(windows["failed"], None);
    assert_eq!(windows["absent"], None);
}

#[test]
fn status_never_guesses_a_window_when_the_loaded_record_lacks_one() {
    let catalog = load_catalog().unwrap();
    let model = &catalog[0];
    let windows = effective_windows(
        std::iter::once(model.tag.as_str()),
        &json!({"tag":model.tag,"modelReady":true}),
        |_| Some(model.clone()),
        |_| panic!("a loaded model must not trigger planning"),
    );
    assert_eq!(windows[model.tag.as_str()], None);
}

#[test]
fn a_transfer_card_reads_differently_exactly_when_what_it_shows_moved() {
    let card = json!({"id":"local_ai_a_1","status":"running","percent":12,"completedBytes":1200,"error":null,"updatedAt":"t1","speedBytesPerSec":10.5});
    let mut later = card.clone();
    later["updatedAt"] = json!("t2");
    later["speedBytesPerSec"] = json!(99.0);
    assert_eq!(transfer_shown(&card), transfer_shown(&later), "a clock or a speed sample alone is not an announcement");
    later["completedBytes"] = json!(2400);
    assert_ne!(transfer_shown(&card), transfer_shown(&later), "more bytes are");
    let mut failed = card.clone();
    failed["status"] = json!("failed");
    failed["error"] = json!("network");
    assert_ne!(transfer_shown(&card), transfer_shown(&failed));
}

#[test]
fn the_state_hook_is_kept_apart_from_the_models_hook() {
    let engine = EngineRuntime::new();
    let (models, screen) = (Arc::new(std::sync::atomic::AtomicUsize::new(0)), Arc::new(std::sync::atomic::AtomicUsize::new(0)));
    let (m, s) = (models.clone(), screen.clone());
    engine.on_change(Arc::new(move || { m.fetch_add(1, Ordering::SeqCst); }));
    engine.on_state_change(Arc::new(move || { s.fetch_add(1, Ordering::SeqCst); }));
    EngineRuntime::notify(&engine.told);
    assert_eq!((models.load(Ordering::SeqCst), screen.load(Ordering::SeqCst)), (0, 1), "a transfer's progress does not retire the models list");
    assert_eq!(engine.transfers_shown(), "", "no transfers, nothing shown");
}
