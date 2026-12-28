//! What the journal hides as it writes, and where the second copy of its head stands.
use codevalanche_agent_durable_writer::{
    masking::{mask_event, mask_text},
    Journal,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const NOW: &str = "2026-10-12T00:00:00.000Z";
const JWT: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFkYSJ9.c2lnbmF0dXJlLXZhbHVlLTEyMzQ1Njc4OTA";
const BEARER: &str = "Bearer abcdef0123456789ABCDEFghijkl";
const OPENAI: &str = concat!("sk-", "proj-abcdefghij0123456789KLMNOPQRSTUV");

fn mask(text: &str) -> String {
    mask_text(text, "journal-key-a").unwrap()
}
/// The text with each tag's eight hex digits written as `#`, and the tags in order.
fn tags(text: &str) -> (String, Vec<String>) {
    let mut parts = text.split("…[masked·");
    let (mut shape, mut found) = (parts.next().unwrap().to_owned(), vec![]);
    for part in parts {
        let (tag, rest) = part.split_once(']').unwrap();
        assert!(tag.len() == 8 && tag.bytes().all(|byte| byte.is_ascii_hexdigit()), "{text}");
        found.push(tag.to_owned());
        shape += "#";
        shape += rest;
    }
    (shape, found)
}

#[test]
fn each_kind_of_key_is_hidden_in_place_behind_its_known_beginning() {
    for (text, shape) in [
        (format!("token={JWT} end"), "token=eyJ# end"),
        (format!("Authorization: {BEARER}"), "Authorization: Bearer #"),
        ("password=hunter2-correct-horse".into(), "password=#"),
        ("DB_PASSWORD = s3cr3t-value".into(), "DB_PASSWORD = #"),
        (r#"{"password": "hunter2"}"#.into(), r##"{"password": "#"}"##),
        (r#"{"input":"{\"db_password\":\"hunter2\"}"}"#.into(), r##"{"input":"{\"db_password\":\"#\"}"}"##),
        (format!("key {OPENAI}"), "key sk-#"),
        (format!("ghp_{}", "a1".repeat(18)), "ghp_#"),
        (concat!("AKIA", "ABCDEFGHIJKLMNOP").into(), "AKIA#"),
        (
            concat!("-----BEGIN", " RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----").into(),
            concat!("-----BEGIN", " RSA PRIVATE KEY-----#-----END RSA PRIVATE KEY-----"),
        ),
    ] {
        assert_eq!(tags(&mask(&text)).0, shape);
    }
    for (beginning, length) in [("xai-", 80), ("gsk_", 52), ("hf_", 34), ("npm_", 36), ("ya29.", 60), ("GOCSPX-", 28)] {
        let hidden = mask(&format!("Use {beginning}{} here", &"aB3xQ9mK2pL7vR4t".repeat(6)[..length]));
        assert_eq!(tags(&hidden).0, format!("Use {beginning}# here"));
        assert_eq!(mask(&hidden), hidden);
    }
}

#[test]
fn a_hidden_key_keeps_one_mark_in_its_own_journal_and_another_in_the_next() {
    let once = mask(&format!("a {OPENAI} b {OPENAI} c sk-other0123456789abcdefghij"));
    assert_eq!(mask(&once), once);
    let (_, marks) = tags(&once);
    assert_eq!(marks.len(), 3);
    assert_eq!(marks[0], marks[1], "the same key has the same mark");
    assert_ne!(marks[0], marks[2], "two keys can be told apart");
    let other = mask_text(&format!("a {OPENAI}"), "journal-key-b").unwrap();
    assert_ne!(tags(&other).1[0], marks[0], "the mark depends on the journal");
}

#[test]
fn text_that_only_looks_like_a_key_stays_as_written() {
    for text in [
        "Use Bearer authentication for the API",
        "password: required",
        "password=$PASSWORD",
        "password=${DB_PASSWORD}",
        "password=<your password>",
        "password=true",
        "pwd=/home/user/project",
        "sk-short",
        "a task-list sk-learning-module-overview",
        "eyJ alone is not a token",
        "the passwords table has 3 rows",
    ] {
        assert_eq!(mask(text), text);
    }
}

fn event(kind: &str, payload: Value) -> Value {
    json!({"v":1,"runId":"run_mask","seq":2,"ts":NOW,"kind":kind,"payloadV":1,"payload":payload})
}

#[test]
fn output_is_hidden_and_a_change_or_a_file_keeps_its_bytes_unless_it_holds_a_key() {
    let hide = |event: &Value| mask_event(event, "journal-key-a").unwrap();
    let secret = format!("Authorization: {BEARER}");
    for kind in ["tool.stdout", "tool.stderr"] {
        let hidden = hide(&event(kind, json!({"chunk":secret})));
        assert_eq!(tags(hidden["payload"]["chunk"].as_str().unwrap()).0, "Authorization: Bearer #");
    }
    for kind in ["stream_json", "summary"] {
        let hidden = hide(&event("evidence.added", json!({"kind":kind,"content":secret,"line":secret})));
        assert_eq!(hidden["payload"]["content"], hidden["payload"]["line"]);
        assert_eq!(tags(hidden["payload"]["content"].as_str().unwrap()).0, "Authorization: Bearer #");
    }
    for (kind, content) in [
        ("diff", format!("+OPENAI_API_KEY={OPENAI}\n+AUTH=\"{BEARER}\"\n")),
        ("artifact", json!({"receipt":"x","header":BEARER}).to_string()),
    ] {
        let hidden = hide(&event("evidence.added", json!({"kind":kind,"content":content})));
        let shown = hidden["payload"]["content"].as_str().unwrap();
        assert!(!shown.contains(OPENAI) && !shown.contains(BEARER) && !tags(shown).1.is_empty(), "{shown}");
        assert_eq!(hidden["payload"]["contentMasked"], true);
        assert_eq!(hidden["payload"]["contentSha256"], format!("{:x}", Sha256::digest(&content)));
        assert_eq!(hide(&hidden), hidden, "a copy to show is not hidden again");
    }
    for untouched in [
        event("evidence.added", json!({"kind":"diff","content":"+const answer = 42\n-const answer = 41\n"})),
        event("evidence.added", json!({"kind":"artifact","content":json!({"delivered":["a.png"],"sha256":"a".repeat(64)}).to_string()})),
        event("tool.requested", json!({"input":{"header":secret}})),
        event("tool.stdout", json!({"chunk":"nothing here"})),
    ] {
        assert_eq!(hide(&untouched), untouched);
    }
}

#[test]
fn the_second_head_is_named_after_the_real_folder_and_a_missing_folder_has_none() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    assert!(Journal::anchor_for_root(&root).is_err());
    std::fs::create_dir(&root).unwrap();
    let real = std::fs::canonicalize(&root).unwrap().to_str().unwrap().to_owned();
    let real = if cfg!(windows) { real.trim_start_matches(r"\\?\").to_lowercase() } else { real };
    let expected = temp.path().join(".creator-agent-log-anchors").join(format!("{:x}.head.json", Sha256::digest(real)));
    assert_eq!(Journal::anchor_for_root(&root).unwrap(), expected);
    let journal = Journal::open(&root, NOW, "owner").unwrap();
    assert!(expected.is_file(), "opening keeps the second head there");
    drop(journal);
}

fn started() -> Value {
    json!({"v":1,"runId":"run_test","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{}})
}

/// The line a JavaScript reader would write for the same record, number for number.
#[test]
fn numbers_words_and_order_are_kept_as_every_reader_of_the_journal_writes_them() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open(temp.path(), NOW, "owner").unwrap();
    journal.append(&started(), NOW).unwrap();
    let line = r#"{"v":1,"runId":"run_test","seq":2,"ts":"2026-10-28T13:00:00.000Z","kind":"run.checkpointed","payloadV":1,"payload":{"summary":"Hello 😀","numbers":{"2":2,"12":12,"z":1e-7,"n":1e+21,"f":2,"zero":0},"measurements":[0.0008414709848078965,0.0009092974268256817,0.0001411200080598672,-0.0007568024953079282,-0.0009589242746631385,-0.0002794154981989259,0.0006569865987187891,0.0009893582466233817,0.0004121184852417566,-0.0005440211108893697,-0.0009999902065507035,-0.0005365729180004349]}}"#;
    let receipt = journal.append(&serde_json::from_str(line).unwrap(), NOW).unwrap();
    drop(journal);
    assert_eq!(std::fs::read_to_string(temp.path().join("events.jsonl")).unwrap().lines().nth(1).unwrap(), line);
    assert_eq!(receipt["sha256"], "772de923fd7ac8030402fe369a6aef9c26dd4a97ce8b5627c2992c9881a2e411");
}

#[test]
fn a_line_grown_by_hiding_its_keys_is_read_back() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open(temp.path(), NOW, "owner").unwrap();
    journal.append(&started(), NOW).unwrap();
    let many = "password=abc ".repeat(40_000);
    for (seq, payload) in [(2, json!({"kind":"diff","content":"password=abc","padding":"x".repeat(1024 * 1024 - 400)})), (3, json!({"kind":"summary","content":many}))] {
        let mut one = event("evidence.added", payload);
        one["runId"] = json!("run_test");
        one["seq"] = json!(seq);
        journal.append(&one, NOW).unwrap();
    }
    drop(journal);
    let text = std::fs::read_to_string(temp.path().join("events.jsonl")).unwrap();
    assert!(!text.contains("password=abc"));
    let mut journal = Journal::open(temp.path(), NOW, "owner").unwrap();
    assert_eq!(journal.verified_events().unwrap().len(), 3);
}

#[test]
fn a_key_kept_outside_the_journal_is_named_in_it_and_used_again() {
    let temp = tempfile::tempdir().unwrap();
    let (root, key) = (temp.path().join("journal"), temp.path().join("keys").join("audit.key"));
    let mut journal = Journal::open_with_key(&root, NOW, "owner", Some(&key)).unwrap();
    assert_eq!((&journal.manifest()["audit"]["keyStorage"], &journal.manifest()["audit"]["keyPath"]), (&json!("external_file"), &json!(key.to_str().unwrap())));
    journal.append(&started(), NOW).unwrap();
    drop(journal);
    assert!(!root.join("events.audit.key").exists());
    assert_eq!(Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap().len(), 1);
}

#[test]
fn a_run_left_by_another_owner_is_taken_over_only_with_the_exact_words() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    Journal::open(&root, NOW, "owner").unwrap().append(&started(), NOW).unwrap();
    let old: Value = serde_json::from_slice(&std::fs::read(root.join("leases/run_test.lease.json")).unwrap()).unwrap();
    let (later, until) = ("2026-10-12T00:01:00.000Z", "2026-10-12T00:01:30.000Z");
    let next = |kind: &str, seq: u64, payload: Value| json!({"v":1,"runId":"run_test","seq":seq,"ts":later,"kind":kind,"payloadV":1,"payload":payload});
    let mut journal = Journal::open(&root, NOW, "new-owner").unwrap();
    assert!(journal.append(&next("run.checkpointed", 2, json!({})), later).is_err());
    let grant = json!({"ownerId":"new-owner","previousOwnerId":"owner","acquiredAt":later,"heartbeatAt":later,"expiresAt":until,
        "previousHeartbeatAt":old["heartbeatAt"],"previousExpiresAt":old["expiresAt"],"reason":"takeover"});
    let mut wrong = grant.clone();
    wrong["previousHeartbeatAt"] = json!(later);
    assert!(journal.append(&next("lease.takeover", 2, wrong), later).is_err());
    journal.append(&next("lease.takeover", 2, grant.clone()), later).unwrap();
    journal.append(&next("run.finished", 3, json!({})), later).unwrap();
    drop(journal);
    let events = Journal::open(&root, NOW, "new-owner").unwrap().verified_events().unwrap();
    assert_eq!((events.len(), &events[1]["payload"]), (3, &grant));
}

#[test]
fn a_key_in_the_words_of_a_failure_is_hidden_and_its_code_stays() {
    let hide = |event: &Value| mask_event(event, "journal-key-a").unwrap();
    let words = format!("the server refused {OPENAI}");
    let failed = hide(&event("tool.failed", json!({"toolCallId":"t1","error":{"code":"provider_refused","message":words,"data":{"lines":[words]}}})));
    let error = &failed["payload"]["error"];
    assert_eq!(error["code"], "provider_refused");
    assert_eq!(tags(error["message"].as_str().unwrap()).0, "the server refused sk-#");
    assert_eq!(error["data"]["lines"][0], error["message"]);
    // An error made from plain words has them for its code, and the run ends with that code.
    let failed = hide(&event("tool.failed", json!({"error":{"code":words,"message":words}})));
    let ended = hide(&event("run.failed", json!({"reason":words,"error":{"code":words}})));
    for shown in [&failed["payload"]["error"]["code"], &ended["payload"]["reason"], &ended["payload"]["error"]["code"]] {
        assert_eq!(*shown, error["message"]);
    }
    for untouched in [
        event("tool.failed", json!({"toolCallId":"t1","error":{"code":"run_worker_lease_lost","message":"The run stopped."}})),
        event("run.failed", json!({"reason":"run_worker_lease_lost"})),
    ] {
        assert_eq!(hide(&untouched), untouched);
    }
}

#[test]
fn a_password_or_a_private_key_deep_in_a_failure_is_hidden_and_other_records_keep_their_bytes() {
    let hide = |event: &Value| mask_event(event, "journal-key-a").unwrap();
    for (named, kind) in [("SECRET=", ""), ("JWT_SECRET=", "RSA "), ("TOKEN= ", "EC ")] {
        let words = format!("{named}-----BEGIN {kind}PRIVATE KEY-----\nMIIEAC5NestedErrorBodyOnly\n-----END {kind}PRIVATE KEY-----\nRepair suffix.");
        let failed = event("tool.failed", json!({"toolCallId":"t1","error":{"code":"native","message":words,
            "extra":{"message":words,"array":[words,{"detail":words}],"number":401}},"output":{"assistantMessage":"TOKEN=getToken();"}}));
        let hidden = hide(&failed);
        let error = &hidden["payload"]["error"];
        assert!(!hidden.to_string().contains("MIIEAC5NestedErrorBodyOnly"), "{hidden}");
        let shown = error["message"].as_str().unwrap();
        assert!(shown.starts_with(named) && shown.ends_with("\nRepair suffix."), "{shown}");
        for copy in [&error["extra"]["message"], &error["extra"]["array"][0], &error["extra"]["array"][1]["detail"]] {
            assert_eq!(*copy, error["message"]);
        }
        assert_eq!((&error["code"], &error["extra"]["number"]), (&json!("native"), &json!(401)));
        assert_eq!(hidden["payload"]["output"], failed["payload"]["output"]);
    }
    let refused = "PASSWORD=hunter2 (rejected by server)";
    let ended = hide(&event("run.failed", json!({"reason":refused})));
    assert_eq!(tags(ended["payload"]["reason"].as_str().unwrap()).0, "PASSWORD=# (rejected by server)");
    for kind in ["tool.stdout", "tool.stderr", "evidence.added", "tool.requested", "tool.resolved"] {
        let other = event(kind, json!({"error":{"message":refused},"content":"TOKEN=getToken(a,b)","diff":"-TOKEN=getToken();\n+TOKEN=getOtherToken();"}));
        assert_eq!(hide(&other), other, "{kind}");
    }
}
