//! Opt-in private fixture. Compare rendered state and archived messages without
//! printing identifiers, prompts, tool calls, output or evidence.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::Instant;

#[test]
#[ignore = "requires two staged disposable copies of the signed December fixture"]
fn compare_private_history_on_owned_copy() {
    let dir = PathBuf::from(r"E:\work\fixtures\astra-resurse-15d");
    let label = std::env::var("CV_RESOURCES_HISTORY").unwrap();
    // Reruns get their own directory. Keep the paired baseline fixed.
    let repeat = |prefix: &str| label.strip_prefix(prefix).is_some_and(|stamp|
        stamp.len() == 14 && stamp.bytes().all(|b| b.is_ascii_digit()));
    let desktop = matches!(label.as_str(), "archive2h" | "fixedCold" | "calm2h") || repeat("calmRepeat");
    let reference = desktop && std::env::var("CV_RESOURCES_READER").as_deref() == Ok("85");
    let check_saves = matches!(label.as_str(), "savesAfter" | "savesFinal" | "savesGuard" | "savesBranch")
        || repeat("savesRepeat");
    assert!(desktop || check_saves || matches!(label.as_str(), "history85" | "historyAfter" | "saves85" | "archive85" | "archiveAfter"));
    let root = dir.join(&label).join("roaming/creator-desktop-test/live/agent-events-v2");
    let physical = |path: &std::path::Path| codevalanche_projects::fs::assert_physical_directory(path).unwrap();
    physical(&root);
    let before = std::fs::read(dir.join("backup-anchor.json")).unwrap();
    let head = std::fs::read(root.join("events.head.json")).unwrap();
    let archived = before != head;
    if desktop {
        let report: Value = serde_json::from_slice(&std::fs::read(dir.join(&label).join("summary.json")).unwrap()).unwrap();
        assert!(report["elapsed"].as_f64().unwrap() >= 7200.);
        assert!(!root.join("compaction.lock").exists());
        let token = root.join("durable.writer.lock");
        if token.exists() {
            // The benchmark validated the exact exited session. The real
            // writer, never this test, must reclaim the abandoned token.
            assert!(std::fs::read(token).unwrap() ==
                std::fs::read(dir.join(&label).join("exited-writer.lock")).unwrap());
        }
        let prior = std::fs::read(root.join("events.state-snapshot.before-v3.json")).unwrap();
        assert_eq!(Sha256::digest(prior), Sha256::digest(std::fs::read(dir.join("saves85/snapshot-before.json")).unwrap()));
        if archived {
            let old: Value = serde_json::from_slice(&before).unwrap();
            let new: Value = serde_json::from_slice(&head).unwrap();
            for key in ["v", "logId", "algorithm", "keyId", "eventCount", "lastMac", "auditBytes"] {
                assert!(old.get(key).is_some() && old[key] == new[key], "changed audit field {key}");
            }
            assert!(new["eventsBytes"].as_u64().unwrap() < old["eventsBytes"].as_u64().unwrap());
            let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(&root).unwrap();
            assert!(std::fs::read(anchor).unwrap() == head);
            let measured: Value = serde_json::from_slice(&std::fs::read(dir.join(&label).join("extended.json")).unwrap()).unwrap();
            assert!(measured["events"].as_array().unwrap().iter().any(|e| e["outcome"] == "committed"
                && e["reason"] == "archived" && e["afterBytes"] == new["eventsBytes"] && e["maskedEvents"] == 0));
        }
    } else {
        assert!(!archived);
    }
    if label.starts_with("saves") {
        let backup = dir.join(&label).join("snapshot-before.json");
        let snapshot = root.join("events.state-snapshot.json");
        assert!(!backup.exists());
        std::fs::copy(&snapshot, &backup).unwrap();
        assert_eq!(Sha256::digest(std::fs::read(snapshot).unwrap()), Sha256::digest(std::fs::read(backup).unwrap()));
    }
    let start = Instant::now();
    let config = JournalConfig {
        root_dir: root,
        owner_id: "resources-test".into(),
        external_key: None,
        created_at: "2026-12-15T00:00:00.000Z".into(),
    };
    let mut store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    eprintln!("open_ms={}", start.elapsed().as_millis());
    // The 1.1.85 reader rebuilds a v3 cache from the verified log. A
    // synchronous replay has no outstanding background callback to wait for.
    let verify = |store: &Arc<RuntimeStore>| {
        if store.require_verified().is_err() {
            let (tx, rx) = std::sync::mpsc::channel();
            store.on_background_verification_settled(move |ok| { let _ = tx.send(ok); });
            store.start_background_verification().unwrap();
            assert!(rx.recv_timeout(Duration::from_secs(240)).unwrap());
        } else {
            eprintln!("already_verified_at_open");
        }
        store.require_verified().unwrap();
    };
    verify(&store);
    if check_saves || label == "archiveAfter" {
        let upgraded = config.root_dir.join("events.state-snapshot.json");
        let before = config.root_dir.join("events.state-snapshot.before-v3.json");
        let wait = Instant::now();
        loop {
            if before.is_file() {
                let state: Value = serde_json::from_slice(&std::fs::read(&upgraded).unwrap()).unwrap();
                if state["payload"]["schema"] == "codevalanche-runtime-state@3" { break; }
            }
            assert!(wait.elapsed().as_secs() < 30, "automatic conversion missing");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        eprintln!("after_verification_ms={}", wait.elapsed().as_millis());
        assert_eq!(Sha256::digest(std::fs::read(before).unwrap()),
            Sha256::digest(std::fs::read(dir.join("saves85/snapshot-before.json")).unwrap()));
    }
    if matches!(label.as_str(), "archive85" | "archiveAfter") {
        let root = &config.root_dir;
        let original = |path: &str| Sha256::digest(std::fs::read(root.join(path)).unwrap());
        let ledger = original("events.archive-ledger.json");
        let head = original("events.head.json");
        assert!(root.join("events.archive-expiry.work").is_file());
        assert!(root.join("compaction.lock").is_file());
        let start = Instant::now();
        let result = store.compact_journal(Default::default());
        let elapsed = start.elapsed().as_millis();
        let status = match &result {
            Ok(r) => r.reason.as_str(),
            Err(error) if error.message.contains("os error 80") => "os_error_80",
            Err(_) => "refused",
        };
        eprintln!("archive={status} elapsed_ms={elapsed}");
        assert_eq!(ledger, original("events.archive-ledger.json"));
        assert_eq!(head, original("events.head.json"));
        assert!(result.is_ok(), "recovery failed: {status}");
        for suffix in ["work","plan","cursor","json"] {
            assert!(!root.join(format!("events.archive-expiry.{suffix}")).exists(), "unfinished {suffix}");
        }
        assert!(!root.join("compaction.lock").exists());
        assert!(root.join("events.jsonl.compacting-20261205T142118Z-c304215d").is_file());
    }
    if label.starts_with("saves") {
        let mut saves = Vec::new();
        for iteration in 1..=5 {
            let pending = {
                let mut index = store.lock().unwrap();
                store.begin_state_snapshot(&mut index).unwrap()
            };
            let started = pending.started;
            let locked_ms = pending.locked.as_secs_f64()*1000.;
            assert!(store.finish_state_snapshot(pending));
            let record = json!({"event":"store.state_snapshot", "iteration":iteration,
                "lockedMs":locked_ms, "totalMs":started.elapsed().as_secs_f64()*1000.});
            eprintln!("{record}");
            saves.push(record);
            std::fs::write(dir.join(&label).join("saves.json"), serde_json::to_vec_pretty(&saves).unwrap()).unwrap();
        }
        if label == "saves85" { return }
        drop(store);
        let start = Instant::now();
        store = RuntimeStore::open_for_desktop(config).unwrap();
        let cost = store.opening_cost();
        eprintln!("reopen_ms={} cost={cost}", start.elapsed().as_millis());
        assert_eq!(cost["path"], "snapshot");
        verify(&store);
    }
    let mut groups = BTreeMap::<String, Vec<String>>::new();
    let mut states = Sha256::new();
    let mut count = 0;
    for row in store.run_summary_scopes().unwrap() {
        let Some(id) = row["runId"].as_str() else { panic!("missing identifier") };
        let Some(ts) = row["startedAt"].as_str().or_else(||row["lastTs"].as_str()) else { panic!("missing date") };
        states.update(serde_json::to_vec(&row).unwrap());
        count += 1;
        if row["terminal"] == true {
            groups.entry(ts[..7].to_owned()).or_default().push(id.to_owned());
        }
    }
    let mut projections = Sha256::new();
    store.for_each_listed_run(|projection| {
        projections.update(projection.json_stringify().as_bytes());
        projections.update([0]);
    }).unwrap();
    let mut samples = Vec::new();
    let mut timings = Vec::new();
    let mut old = 0;
    for (month, ids) in &groups {
        let slots = ids.len().min(64_usize.div_ceil(groups.len()).max(16));
        for n in 0..slots {
            let id = &ids[n * ids.len() / slots];
            let started = Instant::now();
            let events = store.read_run_full_for_wire(id).unwrap();
            let (projection, seq) = store.read_run_projection(id).unwrap().expect("run missing");
            timings.push(started.elapsed().as_secs_f64()*1000.);
            let mut messages = Sha256::new();
            assert!(!events.is_empty());
            for event in &events {
                messages.update(event.json_stringify().as_bytes());
                messages.update([0]);
            }
            if month.as_str() < "2026-11" {old += 1}
            samples.push(json!([month,events.len(),seq,format!("{:x}",messages.finalize()),
                format!("{:x}",Sha256::digest(projection.json_stringify().as_bytes()))]));
        }
    }
    assert!(samples.len() >= 50 && old > 0);
    let output = json!({"total":count,"scopes":format!("{:x}",states.finalize()),
        "states":format!("{:x}",projections.finalize()),"samples":samples});
    let target = if reference { dir.join(&label).join("reference85") } else { dir.join(&label) };
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("history.json"), serde_json::to_vec(&output).unwrap()).unwrap();
    std::fs::write(target.join("times.json"), serde_json::to_vec(&timings).unwrap()).unwrap();
    eprintln!("total={count} sample={} old={old} months={:?}", samples.len(),groups.keys());
    if check_saves || matches!(label.as_str(), "historyAfter" | "archiveAfter") || desktop {
        let baseline: Value = serde_json::from_slice(&std::fs::read(dir.join("history85/history.json")).unwrap()).unwrap();
        if !archived {
            assert!(baseline == output, "unarchived history changed");
        } else {
            assert_eq!(baseline["total"], output["total"]);
            assert_eq!(baseline["scopes"], output["scopes"]);
            let original = baseline["samples"].as_array().unwrap();
            let current = output["samples"].as_array().unwrap();
            assert_eq!(original.len(), current.len());
            let mut changed = 0;
            for (i, (a, b)) in original.iter().zip(current).enumerate() {
                // Month, event count, final sequence and digest of ALL events
                // restored from the live log and archives must match exactly.
                for field in 0..4 {
                    assert!(a[field] == b[field], "full history mismatch at row {i}, field {field}");
                }
                changed += usize::from(a[4] != b[4]);
            }
            eprintln!("full_histories={} changed_live_projections={changed} same_states={}",
                current.len(), baseline["states"] == output["states"]);
            if !reference {
                // Compare the live stubs too, with 1.1.85 on this exact
                // generation. A different live projection is a failure.
                let expected: Value = serde_json::from_slice(
                    &std::fs::read(target.join("reference85/history.json")).unwrap()).unwrap();
                assert!(expected == output, "post-archive projection or history differs from 1.1.85");
            }
        }
    }
}
