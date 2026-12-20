//! n10 guard tests (MANDAT-FINAL T0.8): rules that must not break on the way.
//! Ported from the frozen `claude/n10-T0` branch (1129919d4, patch 0003) by
//! Z9-p7: the K0 guard; C-2 (15 Nov): the three money guards, unchanged, by
//! the names the gate register requires (STARE-97 #83), on the T0 harness
//! `n10_probes_tests::Lab`.
//!
//! They live in the ordinary suite (never under `n10-probes`), are green on
//! base 87376c610 and stay green at every gate. What a guard found on base
//! sits in its exceptions file, with a reason and the package that removes
//! it; an exceptions file may only shrink (a new row needs the integrator's
//! "aprob" in the gate report). Never an ignore attribute.

use std::path::PathBuf;

use serde_json::{json, Value};

use crate::engine_tests::WS;
use crate::model::UsageRecord;
use crate::n10_probes_tests::Lab;

// ---------------------------------------------------------------------------
// n10_k0_no_domain_branches_in_missions (K0.3, K0.4)
// ---------------------------------------------------------------------------

/// Hard list: one occurrence in product code = red, no exceptions.
const HARD: &[&str] = &[
    "docx", "xlsx", "pptx", "pdf", "csv", "psd", "odt", "ods", "application/", "spreadsheet", "excel",
    "powerpoint", "figma", "photoshop", "task_kind", "task_type", "document_type",
];
/// Dependencies that would bring a file domain into the engine.
const HARD_DEPS: &[&str] = &["calamine", "lopdf", "docx-rs", "pdf-extract", "umya-spreadsheet"];
/// Soft list (whole words): red unless the line is in `data/k0_allow.txt`.
const SOFT: &[&str] = &["word", "design", "research", "document"];

fn crate_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// The product source files of the crate: `src/*.rs` without test files and
/// without `src/data/`.
fn product_files() -> Vec<PathBuf> {
    // Recursive (28 Nov 2026): engine.rs keeps its methods in engine/*.rs; the guard reads them too.
    fn walk(dir: &std::path::Path, files: &mut Vec<PathBuf>) {
        for path in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok().map(|e| e.path())) {
            if path.is_dir() {
                walk(&path, files);
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy();
            if path.extension().is_some_and(|x| x == "rs") && !name.ends_with("_tests.rs") && name != "tests.rs" {
                files.push(path);
            }
        }
    }
    let mut files = vec![];
    walk(&crate_dir().join("src"), &mut files);
    files.sort();
    files
}

/// The line without its `//` comment (doc comments included), trimmed.
fn code_of(line: &str) -> &str {
    line.find("//").map_or(line, |at| &line[..at]).trim()
}

/// `needle` appears in `hay` (both lowercase) not glued to other letters;
/// a plural `s` is allowed. Digits and `_` count as separators, so
/// `is_docx` is caught but `methods` is not a hit for `ods`.
fn holds_hard(hay: &str, needle: &str) -> bool {
    let letter = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphabetic());
    hay.match_indices(needle).any(|(at, _)| {
        let before = hay[..at].chars().next_back();
        let mut after = hay[at + needle.len()..].chars();
        let next = after.next();
        let after_ok = !letter(next) || (next == Some('s') && !letter(after.next()));
        (!letter(before) || needle.starts_with('_')) && (after_ok || needle.ends_with('/'))
    })
}

/// `needle` appears as a whole word (not glued to letters, digits or `_`).
fn holds_word(hay: &str, needle: &str) -> bool {
    let glued = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    hay.match_indices(needle)
        .any(|(at, _)| !glued(hay[..at].chars().next_back()) && !glued(hay[at + needle.len()..].chars().next()))
}

/// One row of `data/k0_allow.txt`: (file, code line, reason, package).
fn k0_allow() -> Vec<(String, String, String, String)> {
    let text = std::fs::read_to_string(crate_dir().join("src/data/k0_allow.txt")).expect("src/data/k0_allow.txt");
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .map(|l| {
            let parts: Vec<&str> = l.split(" ;; ").map(str::trim).collect();
            assert_eq!(parts.len(), 4, "k0_allow.txt row needs file ;; line ;; reason ;; package: {l}");
            (parts[0].to_owned(), parts[1].to_owned(), parts[2].to_owned(), parts[3].to_owned())
        })
        .collect()
}

#[test]
fn n10_k0_no_domain_branches_in_missions() {
    let allow = k0_allow();
    let mut misses: Vec<String> = vec![];
    for (file, line, reason, package) in &allow {
        if reason.is_empty() || package.is_empty() {
            misses.push(format!("k0_allow.txt row without reason or package: {file} ;; {line}"));
        }
    }
    let mut used = vec![false; allow.len()];
    for path in product_files() {
        // A top-level file by its name, as k0_allow.txt names it; one in a folder as folder/name.rs.
        let name = path.strip_prefix(crate_dir().join("src")).unwrap().to_string_lossy().replace('\\', "/");
        let text = std::fs::read_to_string(&path).unwrap();
        for (n, raw) in text.lines().enumerate() {
            let code = code_of(raw);
            let lower = code.to_lowercase();
            for word in HARD {
                if holds_hard(&lower, word) {
                    misses.push(format!("{name}:{}: hard word `{word}` (K0.3, no exceptions): {code}", n + 1));
                }
            }
            if SOFT.iter().any(|w| holds_word(&lower, w)) {
                match allow.iter().position(|(f, l, _, _)| *f == name && *l == code) {
                    Some(i) => used[i] = true,
                    None => misses.push(format!("{name}:{}: soft word not in src/data/k0_allow.txt: {code}", n + 1)),
                }
            }
        }
    }
    for (i, (file, line, _, _)) in allow.iter().enumerate() {
        if !used[i] {
            misses.push(format!("k0_allow.txt row no longer matches any code line (remove it): {file} ;; {line}"));
        }
    }
    let manifest = std::fs::read_to_string(crate_dir().join("Cargo.toml")).unwrap().to_lowercase();
    for dep in HARD_DEPS {
        if manifest.lines().map(code_of_toml).any(|l| holds_word(&l, dep)) {
            misses.push(format!("Cargo.toml depends on `{dep}` (a file domain in the engine, K0.3)"));
        }
    }
    assert!(misses.is_empty(), "n10 guard K0: {}", misses.join("\n"));
}

fn code_of_toml(line: &str) -> String {
    line.find('#').map_or(line, |at| &line[..at]).to_owned()
}

#[test]
fn n10_k0_guard_catches_what_it_must() {
    assert!(holds_hard("let kind = \"docx\";", "docx"));
    assert!(holds_hard("fn is_docx()", "docx"));
    assert!(holds_hard("spreadsheets", "spreadsheet"));
    assert!(holds_hard("\"application/vnd.ms\"", "application/"));
    assert!(holds_hard("a.task_kind", "task_kind"));
    assert!(!holds_hard("methods", "ods"));
    assert!(!holds_hard("periods", "ods"));
    assert!(holds_word("if word.is_empty()", "word"));
    assert!(!holds_word("let words = 1", "word"));
    assert!(!holds_word("let keyword = 1", "word"));
    assert_eq!(code_of("let a = 1; // a document"), "let a = 1;");
}

// ---------------------------------------------------------------------------
// Money: no money in JSON keys, no internal money fields leaking (K15.1).
// ---------------------------------------------------------------------------

/// Every key path in `value` whose key holds `cost`, `usd` or `price`,
/// except the existing `cost: null`.
fn money_keys(value: &Value, path: &str, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, v) in map {
                let lower = key.to_lowercase();
                let money = ["cost", "usd", "price"].iter().any(|w| lower.contains(w));
                let allowed = key == "cost" && v.is_null();
                if money && !allowed {
                    out.push(format!("{path}.{key} = {v}"));
                }
                money_keys(v, &format!("{path}.{key}"), out);
            }
        }
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                money_keys(v, &format!("{path}[{i}]"), out);
            }
        }
        _ => {}
    }
}

/// A project with two agents (one finished, one working), the coordinator
/// idle, and the answers of every Missions tool the coordinator can call.
fn tool_answers(lab: &Lab) -> Vec<(String, Value)> {
    let a0 = lab.id(0);
    let a1 = lab.id(1);
    let calls: Vec<(&str, Value)> = vec![
        ("missions_list_agents", json!({})),
        ("missions_read_agent", json!({"agent": a0})),
        ("missions_read_agent", json!({"agent": a1})),
        ("missions_list_models", json!({})),
        ("missions_watch", json!({"agent": a1})),
        ("missions_message_agent", json!({"agent": a1, "message": "Keep going."})),
        ("missions_verify_agent", json!({"agent": a0, "outcome": "passed", "tests": 2, "note": "Ran its 2 tests: green."})),
        ("missions_rename_agent", json!({"agent": a0, "title": "Renamed"})),
        ("missions_correct", json!({"agent": a0, "find": "x", "replace": "y"})),
        ("missions_remember", json!({"note": "Colors: blue."})),
        ("missions_stop_agent", json!({"agent": a1})),
        ("missions_reopen_agent", json!({"agent": a0, "message": "One more thing."})),
        ("missions_close_agents", json!({"agents": [a0]})),
        ("missions_finish", json!({})),
        ("missions_start_agents", json!({"agents": [{"title": "Third", "brief": "Count the rows."}]})),
    ];
    calls
        .into_iter()
        .enumerate()
        .map(|(i, (name, arguments))| (name.to_owned(), lab.call(&format!("guard-{i}"), name, arguments)))
        .collect()
}

fn money_lab() -> Lab {
    let lab = Lab::new();
    assert_eq!(lab.start_agents("guard-start", 2)["ok"], true);
    lab.coordinator_idle();
    lab.agent_answers(0, "Done: 3 files.");
    lab.tick();
    lab
}

/// The project's usage records, as the shell writes them from a run's
/// reported telemetry (`record_usage` in the desktop shell).
fn record_telemetry(lab: &Lab, run_id: &str, conversation_id: &str, usage: &Value) {
    let (input, output, cache_read, cache_write, total) = crate::usage::normalize(usage).expect("tokens");
    lab.missions
        .store
        .record_usage(&UsageRecord {
            run_id: run_id.into(),
            workspace_id: WS.into(),
            conversation_id: conversation_id.into(),
            model_id: Some("claude-opus".into()),
            input,
            output,
            cache_read,
            cache_write,
            total,
            recorded_at_ms: lab.now(),
        })
        .unwrap();
}

fn usage_view(lab: &Lab) -> Value {
    let project = lab.missions.store.project(WS).unwrap().unwrap();
    let records = lab.missions.store.usage(WS).unwrap();
    crate::usage::view(&project, &lab.agents(), &records, &[])
}

#[test]
fn n10_guard_money_keys_catches_what_it_must() {
    let mut found = vec![];
    money_keys(&json!({"cost": null, "a": [{"totalCostUsd": 1.23}], "priceRon": 4, "usdRate": null}), "x", &mut found);
    assert_eq!(found.len(), 3, "{found:?}");
}

#[test]
fn n10_guard_no_money_json() {
    let lab = money_lab();
    let telemetry = json!({"input_tokens": 1200, "output_tokens": 300, "totalCostUsd": 1.23});
    let run = lab.agent(0).run_id.unwrap_or_default();
    record_telemetry(&lab, &run, &lab.agent(0).conversation_id, &telemetry);
    let answers = tool_answers(&lab);
    assert_eq!(answers[0].1["ok"], true, "the lab's list_agents must answer: {}", answers[0].1);
    let mut misses = vec![];
    money_keys(&usage_view(&lab), "usageView", &mut misses);
    for (name, answer) in answers {
        money_keys(&answer, &name, &mut misses);
    }
    assert!(misses.is_empty(), "n10 guard money JSON (K15.1): keys with cost/usd/price: {}", misses.join("; "));
}

#[test]
fn n10_guard_no_money_internal_fields() {
    let lab = money_lab();
    let telemetry = json!({"input_tokens": 1200, "output_tokens": 300, "totalCostUsd": 1.23, "total_cost_usd": 1.23});
    for agent in lab.agents() {
        let run = agent.run_id.clone().unwrap_or_default();
        record_telemetry(&lab, &run, &agent.conversation_id, &telemetry);
    }
    record_telemetry(&lab, &lab.coordinator_run(), "cwc_coord", &telemetry);
    // Agent 1 ends too, so the coordinator is woken with a prompt.
    lab.agent_answers(1, "Done: 2 files.");
    lab.tick();
    let mut texts: Vec<(String, String)> = vec![];
    for prompt in lab.wakes() {
        texts.push(("coordinator prompt".into(), prompt));
    }
    for (name, answer) in tool_answers(&lab) {
        texts.push((name, answer.to_string()));
    }
    texts.push(("usage view".into(), usage_view(&lab).to_string()));
    for (file, line) in lab.fake.w().memory.clone() {
        texts.push((format!("memory line {file}"), line));
    }
    assert!(texts.iter().any(|(n, _)| n == "coordinator prompt"), "the lab must wake the coordinator");
    assert!(texts.iter().any(|(n, _)| n.starts_with("memory line")), "the lab must write a memory line");
    let leaks: Vec<String> = texts
        .iter()
        .filter(|(_, t)| t.contains("1.23") || t.to_lowercase().contains("usd"))
        .map(|(n, t)| format!("{n}: {}", t.chars().take(200).collect::<String>()))
        .collect();
    assert!(leaks.is_empty(), "n10 guard internal money fields (K15.1): {}", leaks.join("; "));
}
