//! Builders for synthetic old app-data profiles, and helpers to prove the old
//! folder was not touched.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::Path;

use codevalanche_store::import::{catalog, classify, FormatClass, FormatRule};
use sha2::{Digest, Sha256};

/// Marker written into every secret file. It must never appear in the database.
pub const SECRET_MARKER: &str = "SECRET-MUST-NOT-BE-IMPORTED";

pub fn write(root: &Path, rel: &str, bytes: &[u8]) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, bytes).unwrap();
}

fn gzip(text: &str) -> Vec<u8> {
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    e.write_all(text.as_bytes()).unwrap();
    e.finish().unwrap()
}

/// A concrete path for one catalog pattern: `<M>` → a project metadata folder,
/// `**` → one folder, `*` → `x`.
fn concretize(pattern: &str) -> String {
    let p = pattern.replace("<M>", ".creator-workspaces/tenant-a/cws_1/.creator");
    p.split('/')
        .map(|seg| {
            if seg == "**" {
                "deep".to_owned()
            } else {
                seg.replace('*', "x")
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The fixture's contents for each importable file: how many valid event lines
/// and which skipped line numbers to expect.
#[derive(Debug, Default, Clone)]
pub struct Expected {
    pub valid_lines: u64,
    pub skipped_lines: Vec<(u64, &'static str)>,
}

/// One JSONL body: 4 valid lines, a garbage line 3, an empty line, and a
/// half-written tail without newline.
pub fn event_log_text(id: &str) -> (String, Expected) {
    let text = format!(
        "{{\"v\":1,\"seq\":1,\"type\":\"start\",\"src\":\"{id}\"}}\n\
         {{\"v\":1,\"seq\":2,\"type\":\"delta\",\"text\":\"a\"}}\n\
         {{\"v\":1,\"seq\":3,\"type\":\"delt\n\
         \n\
         {{\"v\":1,\"seq\":3,\"type\":\"delta\",\"text\":\"b\"}}\n\
         {{\"v\":1,\"seq\":4,\"kind\":\"end\"}}\r\n\
         {{\"v\":1,\"seq\":5,\"type\":\"par"
    );
    (
        text,
        Expected {
            valid_lines: 4,
            skipped_lines: vec![
                (3, "import.line.invalid_json"),
                (7, "import.line.truncated_tail"),
            ],
        },
    )
}

/// A profile with at least one file for EVERY catalog rule (proved by
/// classifying each generated path), plus hand-written realistic files, an
/// unknown file, and a corrupt JSON document. Returns what each importable
/// file should yield.
pub fn build_synthetic_profile(root: &Path) -> BTreeMap<String, Expected> {
    let mut expected = BTreeMap::new();
    for rule in catalog() {
        let rel = rule
            .patterns
            .iter()
            .map(|p| concretize(p))
            .find(|rel| classify(rel).map(|r| r.id) == Some(rule.id))
            .unwrap_or_else(|| panic!("no pattern of {} classifies back to it", rule.id));
        expected.extend(write_for_rule(root, rule, &rel));
    }

    // Realistic shapes from the inventory.
    let v2 = "{\"v\":1,\"runId\":\"run-1\",\"seq\":1,\"ts\":1760000000000,\"kind\":\"run.started\",\"payloadV\":1,\"payload\":{}}\n\
              {\"v\":1,\"runId\":\"run-1\",\"seq\":2,\"ts\":1760000000100,\"kind\":\"message.delta\",\"payloadV\":1,\"payload\":{\"text\":\"Bună\"}}\n";
    write(root, "agent-events-v2/events.jsonl", v2.as_bytes());
    expected.insert(
        "agent-events-v2/events.jsonl".into(),
        Expected {
            valid_lines: 2,
            skipped_lines: vec![],
        },
    );
    write(
        root,
        "settings.json",
        "\u{feff}{\"schemaVersion\":3,\"defaultProviderId\":\"codex\",\"providers\":[{\"id\":\"openai\",\"secretRef\":\"cred://openai\"}],\"profile\":{\"displayName\":\"Ana Ș.\"}}".as_bytes(),
    );
    write(
        root,
        "codex-threads.json",
        br#"{"format":"codevalanche.desktop.codex_threads.v2","records":[{"conversationId":"c1","threadId":"t1"}]}"#,
    );
    write(
        root,
        "context-os/conversation-turn-ledgers-v1/ht/hw/hc/turns.jsonl",
        b"{\"v\":1,\"rev\":1,\"type\":\"initialized\",\"at\":1,\"digest\":\"d1\"}\n{\"v\":1,\"rev\":2,\"type\":\"reserved\",\"at\":2,\"prevDigest\":\"d1\",\"digest\":\"d2\"}\n",
    );
    expected.insert(
        "context-os/conversation-turn-ledgers-v1/ht/hw/hc/turns.jsonl".into(),
        Expected {
            valid_lines: 2,
            skipped_lines: vec![],
        },
    );
    // Two identical lines are two events (occurrence-keyed origins).
    write(
        root,
        "mobile-live-agent-events/dup.jsonl",
        b"{\"type\":\"ping\"}\n{\"type\":\"ping\"}\n",
    );
    expected.insert(
        "mobile-live-agent-events/dup.jsonl".into(),
        Expected {
            valid_lines: 2,
            skipped_lines: vec![],
        },
    );

    // Unknown, corrupt, empty, unlisted secret.
    write(root, "mystery-folder/thing.dat", b"???");
    write(root, "feature-flags.json", b"{\"half\": tr");
    write(root, "harness-choices.json", b"");
    expected.remove("feature-flags.json");
    expected.remove("harness-choices.json");
    write(
        root,
        "new-integration/oauth-token.json",
        format!("{{\"t\":\"{SECRET_MARKER}\"}}").as_bytes(),
    );
    expected
}

fn write_for_rule(root: &Path, rule: &FormatRule, rel: &str) -> Vec<(String, Expected)> {
    match rule.class {
        FormatClass::Document => {
            write(
                root,
                rel,
                format!("{{\"fixture\":\"{}\",\"n\":1,\"text\":\"ăîșț\"}}", rule.id).as_bytes(),
            );
            vec![(rel.to_owned(), Expected::default())]
        }
        FormatClass::EventLog => {
            let (text, e) = event_log_text(rule.id);
            write(root, rel, text.as_bytes());
            vec![(rel.to_owned(), e)]
        }
        FormatClass::EventLogGzip => {
            let text = format!("{{\"seq\":1,\"kind\":\"archived\",\"src\":\"{}\"}}\n{{\"seq\":2,\"kind\":\"archived\"}}\nnot json\n", rule.id);
            write(root, rel, &gzip(&text));
            vec![(
                rel.to_owned(),
                Expected {
                    valid_lines: 2,
                    skipped_lines: vec![(3, "import.line.invalid_json")],
                },
            )]
        }
        FormatClass::Secret => {
            write(
                root,
                rel,
                format!("{{\"token\":\"{SECRET_MARKER}-{}\"}}", rule.id).as_bytes(),
            );
            vec![]
        }
        FormatClass::Ephemeral => {
            write(
                root,
                rel,
                format!("{{\"pid\":1234,\"fixture\":\"{}\"}}", rule.id).as_bytes(),
            );
            vec![]
        }
        FormatClass::Binary => {
            write(root, rel, &[0u8, 159, 146, 150, 0, 1, 2, 3]);
            vec![]
        }
    }
}

/// A profile shaped like an installed 1.0.1 (20 Oct 2026): the formats that
/// release wrote, including the older event-journal generations still lying
/// around, pre-rename thread files, the v1 message ledger, secrets and caches.
pub fn build_profile_101(root: &Path) {
    let ws = ".creator-workspaces/tenant-guest/cws_8f2a/.creator";
    write(root, "settings.json", br#"{"schemaVersion":2,"routingPolicy":"manual","defaultProviderId":"claude","defaultModelId":"claude-sonnet","notifications":{"sound":true},"providers":[{"id":"anthropic","secretRef":"keychain:anthropic"}]}"#);
    write(root, "codex-threads.json", br#"{"format":"creator.desktop.codex_threads.v1","records":[{"conversationId":"conv-1","threadId":"th-1"}]}"#);
    write(root, "claude-threads.json", br#"{"format":"creator.desktop.claude_threads.v1","records":[{"conversationId":"conv-2","sessionId":"s-2"}]}"#);
    write(
        root,
        "harness-choices.json",
        br#"{"conv-1":"codex","conv-2":"claude"}"#,
    );
    write(
        root,
        "plugins-registry.json",
        br#"{"version":1,"plugins":[]}"#,
    );
    write(
        root,
        "browser-history.json",
        br#"{"entries":[{"url":"https://example.com","at":1}]}"#,
    );
    write(
        root,
        "appearance/menu-keymap.json",
        br#"{"newChat":"Ctrl+N"}"#,
    );
    write(
        root,
        "appearance/window-state.json",
        br#"{"x":10,"y":10,"w":1200,"h":800}"#,
    );
    write(
        root,
        "session-recovery/session/current.json",
        br#"{"schemaVersion":1,"revision":7,"savedAt":1,"conversationId":"conv-1"}"#,
    );
    write(
        root,
        "session-recovery/session/.session.lock",
        br#"{"pid":4242}"#,
    );

    // Four generations of agent events, kept in parallel.
    write(root, "agent-events/events.jsonl", b"{\"v\":0,\"runId\":\"old-1\",\"type\":\"started\"}\n{\"v\":0,\"runId\":\"old-1\",\"type\":\"finished\"}\n");
    write(
        root,
        "agent-events/events.audit.key",
        SECRET_MARKER.as_bytes(),
    );
    write(root, "agent-events-dev/events.jsonl", b"{\"dev\":true}\n");
    write(root, "dev-agent-events/run.jsonl", b"{\"dev\":true}\n");
    write(
        root,
        "mobile-live-agent-events/2026-10.jsonl",
        b"{\"type\":\"mobile.delta\",\"text\":\"x\"}\n{\"type\":\"mobile.del",
    );
    write(
        root,
        "agent-events-v2/manifest.json",
        br#"{"schemaVersion":1,"storageEngine":"jsonl","createdAt":1}"#,
    );
    write(root, "agent-events-v2/events.jsonl", b"{\"v\":1,\"runId\":\"r1\",\"seq\":1,\"ts\":1,\"kind\":\"run.started\",\"payloadV\":1,\"payload\":{}}\n{\"v\":1,\"runId\":\"r1\",\"seq\":2,\"ts\":2,\"kind\":\"run.finished\",\"payloadV\":1,\"payload\":{}}\n");
    write(
        root,
        "agent-events-v2/events.audit.jsonl",
        b"{\"v\":1,\"line\":1,\"runId\":\"r1\",\"seq\":1,\"mac\":\"aa\"}\n",
    );
    write(
        root,
        "agent-events-v2/events.audit.key",
        SECRET_MARKER.as_bytes(),
    );
    write(
        root,
        "agent-events-v2/events.head.json",
        br#"{"v":1,"eventCount":2}"#,
    );
    write(root, "agent-events-v2/events.append.lock", br#"{"pid":1}"#);
    write(
        root,
        "agent-events-v2/leases/r1.lease.json",
        br#"{"owner":"x","ttlMs":30000}"#,
    );

    write(root, "context-os/conversation-turn-ledgers-v1/a/b/c/turns.jsonl", b"{\"v\":1,\"rev\":1,\"type\":\"initialized\",\"at\":1}\n{\"v\":1,\"rev\":2,\"type\":\"accepted\",\"at\":2}\n");
    write(
        root,
        "context-os/conversation-turn-ledgers-v1/a/b/c/turns.jsonl.lock",
        b"{}",
    );
    write(root, "ai-usage-ledger/tenants/guest/ai-usage-2026-10.jsonl", b"{\"schemaVersion\":1,\"id\":\"u1\",\"eventType\":\"usage\",\"provider\":\"anthropic\",\"inputTokens\":10,\"outputTokens\":5}\n");
    write(
        root,
        "updates/update-audit.jsonl",
        b"{\"event\":\"installed\",\"version\":\"1.0.1\"}\n",
    );
    write(root, "updates/installation-id.json", br#"{"id":"inst-1"}"#);

    write(
        root,
        &format!("{ws}/workspace.json"),
        br#"{"id":"cws_8f2a","name":"Proiectul meu"}"#,
    );
    write(
        root,
        &format!("{ws}/conversations.json"),
        br#"{"conversations":[{"id":"conv-1","title":"Salut"}]}"#,
    );
    write(
        root,
        &format!("{ws}/conversation-messages.json"),
        br#"{"v":1,"messages":[{"id":"m1","role":"user","text":"Salut"}]}"#,
    );
    write(
        root,
        &format!("{ws}/workspace.lease.json"),
        br#"{"owner":"p1"}"#,
    );
    write(
        root,
        &format!("{ws}/chat-attachments/img.png"),
        &[137, 80, 78, 71],
    );
    write(
        root,
        ".creator-workspaces/tenant-guest/cws_8f2a/index.html",
        b"<h1>user code</h1>",
    );

    write(
        root,
        "auth/creator-desktop-secrets.json",
        format!("{{\"k\":\"{SECRET_MARKER}\"}}").as_bytes(),
    );
    write(
        root,
        "auth/creator-session-secret",
        SECRET_MARKER.as_bytes(),
    );
    write(
        root,
        "codex-account-profiles/p1/auth.json",
        SECRET_MARKER.as_bytes(),
    );
    write(
        root,
        "Local State",
        format!("{{\"os_crypt\":{{\"encrypted_key\":\"{SECRET_MARKER}\"}}}}").as_bytes(),
    );
    write(root, "Cache/data_0", &[1, 2, 3]);
    write(root, "logs/main.log", b"{\"level\":\"info\"}\n");
    write(root, "codevalanche-engine/engine.lock", br#"{"token":"x"}"#);
}

/// SHA-256 of every file under `root`, keyed by relative path; also records
/// directories so a created folder shows up too.
pub fn snapshot(root: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
        for e in fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let meta = fs::symlink_metadata(&p).unwrap();
            if meta.is_dir() {
                out.insert(format!("{rel}/"), "dir".into());
                walk(root, &p, out);
            } else {
                let bytes = fs::read(&p).unwrap();
                out.insert(rel, format!("{:x}:{}", Sha256::digest(&bytes), bytes.len()));
            }
        }
    }
    walk(root, root, &mut out);
    out
}
