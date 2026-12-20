//! Delete chat on a COPY of a real, large journal (24 Nov 2026). Opt-in:
//! `JOURNAL_REAL_COPY` names a folder holding a copied `agent-events-v2`;
//! the test works on a fresh copy of it and never touches the source. It
//! names the most recent chat's runs, runs the pass the app runs after Delete
//! chat (then the hourly one while work stays pending) and requires that the
//! chat's words leave the live journal while every other run stays.
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use serde_json::Value;
use std::{io::BufRead, path::Path, time::Instant};

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() { copy_dir(&entry.path(), &target) } else { std::fs::copy(entry.path(), &target).unwrap(); }
    }
}

#[test]
#[ignore = "needs JOURNAL_REAL_COPY, a copy of a real journal"]
fn a_deleted_chat_leaves_a_real_large_journal() {
    let source = std::path::PathBuf::from(std::env::var("JOURNAL_REAL_COPY").expect("JOURNAL_REAL_COPY"));
    let work = source.with_file_name(format!("lucru-{}", std::process::id()));
    copy_dir(&source, &work);
    // The writer keeps a copy of the head beside the journal, named after the
    // journal's own path: the copy takes over the original's anchor.
    let anchor = |dir: &Path| {
        use sha2::Digest;
        let id = dir.canonicalize().unwrap().to_str().unwrap().trim_start_matches(r"\\?\").to_lowercase();
        dir.parent().unwrap().join(".creator-agent-log-anchors").join(format!("{:x}.head.json", sha2::Sha256::digest(id.as_bytes())))
    };
    let original = std::env::var("JOURNAL_REAL_ORIGINAL").map(std::path::PathBuf::from).unwrap_or_else(|_| source.clone());
    let from = source.parent().unwrap().join(".creator-agent-log-anchors").join(anchor(&original).file_name().unwrap());
    std::fs::copy(&from, anchor(&work)).unwrap();
    // The copy carries the live app's writer lock; this copy has no writer.
    let _ = std::fs::remove_file(work.join("durable.writer.lock"));
    // The latest chat in the journal (or, with JOURNAL_REAL_CHAT, the latest
    // project's chat of that id, such as "default", which every older project
    // has), and every run's project and chat.
    let wanted = std::env::var("JOURNAL_REAL_CHAT").ok().filter(|c| !c.is_empty());
    let file = std::fs::File::open(work.join("events.jsonl")).unwrap();
    let (mut project, mut conversation) = (String::new(), String::new());
    let mut chat_of = std::collections::BTreeMap::<String, (String, String)>::new();
    for line in std::io::BufReader::new(file).lines() {
        let line = line.unwrap();
        if !line.contains("\"kind\":\"run.started\"") { continue }
        let event: Value = serde_json::from_str(&line).unwrap();
        if let (Some(p), Some(c)) = (event["payload"]["workspace"]["id"].as_str().filter(|p| !p.is_empty()), event["payload"]["workspace"]["conversationId"].as_str().filter(|c| !c.is_empty())) {
            if let Some(r) = event["runId"].as_str() { chat_of.insert(r.to_owned(), (p.to_owned(), c.to_owned())); }
            if wanted.as_deref().is_none_or(|w| w == c) { (project, conversation) = (p.to_owned(), c.to_owned()); }
        }
    }
    assert!(!conversation.is_empty(), "no chat in the copy");
    // The guard: runs of a chat with the same id in another project. Their
    // lines that hold words now must all still hold them after the pass.
    let guard: std::collections::BTreeSet<String> = chat_of.iter().filter(|(_, (p, c))| *c == conversation && *p != project).map(|(r, _)| r.clone()).collect();
    let words_of = |work: &Path, of: &std::collections::BTreeSet<String>| -> usize {
        let file = std::fs::File::open(work.join("events.jsonl")).unwrap();
        std::io::BufReader::new(file).lines().map(Result::unwrap).filter_map(|l| serde_json::from_str::<Value>(&l).ok()).filter(|e| e["runId"].as_str().is_some_and(|r| of.contains(r))).filter(|e| { let p = &e["payload"]; [&p["input"]["prompt"], &p["input"]["displayPrompt"], &p["content"], &p["output"]["assistantMessage"], &p["chunk"]].iter().any(|w| w.as_str().is_some_and(|s| !s.is_empty())) }).count()
    };
    let guarded_before = words_of(&work, &guard);
    let projects: std::collections::BTreeSet<&String> = chat_of.values().filter(|(_, c)| *c == conversation).map(|(p, _)| p).collect();
    println!("chat {conversation} of {project}; the same id in {} projects; {} runs elsewhere, {guarded_before} lines with words", projects.len(), guard.len());
    let store = RuntimeStore::open(JournalConfig { root_dir: work.canonicalize().unwrap(), owner_id: "real-copy".into(), external_key: None, created_at: "2026-11-24T00:00:00.000Z".into() }).unwrap();
    let named = store.forget_conversation(&project, &conversation).unwrap();
    println!("named {named} runs of {conversation}");
    assert!(named > 0);
    // Exactly what the app runs after Delete chat.
    let started = Instant::now();
    let passes: Vec<(&str, String, u64)> = store.forget_now(32).unwrap().into_iter().map(|r| (r.outcome, r.reason, r.duration_ms)).collect();
    println!("forget_now: {} passes in {:?}: {passes:?}", passes.len(), started.elapsed());
    // Every line of a named run lost its words: prompts, answers, evidence.
    let list: Value = serde_json::from_slice(&std::fs::read(work.join("events.forgotten-runs.json")).unwrap()).unwrap();
    let runs: std::collections::BTreeSet<String> = list["runs"].as_array().unwrap().iter().filter_map(Value::as_str).map(str::to_owned).collect();
    let file = std::fs::File::open(work.join("events.jsonl")).unwrap();
    let (mut lines, mut holding) = (0, 0);
    for line in std::io::BufReader::new(file).lines() {
        let line = line.unwrap();
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            assert!(!runs.iter().any(|r| line.contains(r.as_str())), "an unreadable line of a named run");
            continue;
        };
        if !event["runId"].as_str().is_some_and(|r| runs.contains(r)) { continue }
        lines += 1;
        let p = &event["payload"];
        let words = [&p["input"]["prompt"], &p["input"]["displayPrompt"], &p["content"], &p["output"]["assistantMessage"], &p["chunk"]];
        if words.iter().any(|w| w.as_str().is_some_and(|s| !s.is_empty())) { holding += 1; }
    }
    println!("named runs' lines: {lines}, still holding words: {holding}; passes {passes:?}");
    assert!(lines > 0);
    assert_eq!(holding, 0, "{passes:?}");
    // Nothing of the same id in another project lost a word.
    let guarded_after = words_of(&work, &guard);
    println!("same id elsewhere: lines with words {guarded_before} before, {guarded_after} after");
    assert_eq!(guarded_after, guarded_before);
    assert!(runs.is_disjoint(&guard), "a run of another project was named");
    store.drain_for_shutdown().unwrap();
}
