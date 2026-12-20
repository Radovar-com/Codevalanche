//! DRUM-ZI-28n: a measurement, not a check. Without the variable it returns
//! at once. Run by hand on a COPY of a real journal folder:
//! `CODEVALANCHE_MEASURE_JOURNAL=<copy of agent-events-v2> cargo test --test measure_real_journal -- --nocapture`.
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use std::time::Instant;

#[test]
fn measure_opening_and_listing_a_real_journal() {
    let Some(root) = std::env::var_os("CODEVALANCHE_MEASURE_JOURNAL") else { return };
    let root = std::path::PathBuf::from(root);
    // The journal's anchor lives beside the folder, named after its path; a
    // copy needs the original's anchor under its own name.
    if let Some(anchor) = std::env::var_os("CODEVALANCHE_MEASURE_ANCHOR") {
        let target = codevalanche_agent_durable_writer::Journal::anchor_for_root(&root).expect("anchor path");
        std::fs::create_dir_all(target.parent().unwrap()).expect("anchor folder");
        std::fs::copy(anchor, &target).expect("anchor copied");
    }
    let started = Instant::now();
    let store = RuntimeStore::open_for_desktop(JournalConfig {
        root_dir: root.clone(),
        owner_id: "codevalanche-desktop-native-runtime".into(),
        external_key: None,
        created_at: "2026-11-28T00:00:00.000Z".into(),
    })
    .expect("the copy opens");
    println!("open_for_desktop: {} ms", started.elapsed().as_millis());
    for round in 1..=3 {
        let t = Instant::now();
        let runs = store.list_runs_for_wire().expect("runs");
        println!("list_runs_for_wire #{round}: {} runs, {} ms", runs.len(), t.elapsed().as_millis());
    }

    // The journal's full check, as the app runs it after the first frame.
    let t = Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    store.on_background_verification_settled(move |ok| { let _ = tx.send(ok); });
    store.start_background_verification().expect("verification starts");
    let ok = rx.recv().expect("settles");
    println!("background verification: {ok} in {} ms", t.elapsed().as_millis());
    // The first run-history read after a start: every run folded in one walk,
    // while another thread keeps asking the store what the screen asks.
    let ids: std::collections::HashSet<String> = store.run_summary_scopes().unwrap().iter()
        .filter_map(|r| r["runId"].as_str().map(str::to_owned)).collect();
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (probe_store, probe_done) = (store.clone(), done.clone());
    let probe = std::thread::spawn(move || {
        let mut worst = 0u128;
        while !probe_done.load(std::sync::atomic::Ordering::Acquire) {
            let t = Instant::now();
            let _ = probe_store.list_runs_for_wire();
            worst = worst.max(t.elapsed().as_millis());
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        worst
    });
    let t = Instant::now();
    let folded = store.fold_runs_for_wire(&ids, |_, events| events.len()).expect("fold");
    println!("fold_runs_for_wire: {} runs in {} ms", folded.len(), t.elapsed().as_millis());
    done.store(true, std::sync::atomic::Ordering::Release);
    println!("longest list_runs_for_wire wait during the fold: {} ms", probe.join().unwrap());
}
