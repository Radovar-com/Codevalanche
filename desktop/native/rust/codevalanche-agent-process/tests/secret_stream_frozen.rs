//! The live secret stream shows, holds and records exactly what the frozen
//! rows say, chunk by chunk, and hides every known key shape at every cut.
use codevalanche_agent_process::secret_stream::{SecretStreamSource, SecretTextStream};
use codevalanche_redaction::{Body, SHAPES};
use serde_json::{json, Value};
use std::rc::Rc;

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}
fn text(units: &[u16]) -> String {
    String::from_utf16(units).unwrap()
}
struct Run {
    shown: Vec<Vec<u16>>,
    finish: Vec<u16>,
    edits: Value,
}
fn run(all: &[u16], sizes: &[usize], known: Vec<String>) -> Run {
    let source = SecretStreamSource::default();
    let mut stream = SecretTextStream::new(Rc::new(source.clone()), known);
    let (mut shown, mut at) = (Vec::new(), 0);
    for size in sizes {
        let chunk = &all[at..at + size];
        let start = source.append(chunk);
        shown.push(stream.push(start, chunk));
        at += size;
    }
    assert_eq!(at, all.len());
    let finish = stream.finish();
    let edits = serde_json::to_value(stream.edits()).unwrap();
    stream.release();
    Run { shown, finish, edits }
}

#[test]
fn every_frozen_row_is_shown_held_and_recorded_the_same() {
    // `{~}` and `{^}` stand for the first letters of every invented body, so no key-shaped value lies in the file.
    let recorded = include_str!("../../../../../tests/fixtures/fn3-agent-runtime/secret-stream-node.json");
    let fixture: Value = serde_json::from_str(&recorded.replace("{~}", concat!("aB3", "cD4")).replace("{^}", concat!("B3D", "4F5"))).unwrap();
    let rows = fixture["rows"].as_array().unwrap();
    assert!(rows.len() > 300);
    let mut failed = Vec::new();
    for row in rows {
        let sizes: Vec<usize> = serde_json::from_value(row["sizes"].clone()).unwrap();
        let known: Vec<String> = serde_json::from_value(row["known"].clone()).unwrap();
        let actual = run(&units(row["text"].as_str().unwrap()), &sizes, known);
        let shown_sizes: Vec<usize> = actual.shown.iter().map(Vec::len).collect();
        let expected_edits: Vec<Value> = row["edits"].as_array().unwrap().iter()
            .map(|edit| json!({"start": edit[0], "end": edit[1], "text": units(edit[2].as_str().unwrap())})).collect();
        if text(&actual.shown.concat()) != row["shown"].as_str().unwrap() || json!(shown_sizes) != row["shownSizes"]
            || text(&actual.finish) != row["finish"].as_str().unwrap() || actual.edits != json!(expected_edits) {
            failed.push(format!("{row}\n  shown {:?} {shown_sizes:?} finish {:?} edits {}", text(&actual.shown.concat()), text(&actual.finish), actual.edits));
        }
    }
    assert!(failed.is_empty(), "{} rows differ\n{}", failed.len(), failed[..failed.len().min(5)].join("\n"));
}

#[test]
fn every_shape_is_hidden_at_every_split() {
    for shape in SHAPES {
        let alphabet = if shape.body == Body::UpperDigit { "AB3XQ9MK2PL7VR4T" } else { "aB3xQ9mK2pL7vR4t" };
        let body: String = alphabet.chars().cycle().take(shape.max.unwrap_or(shape.min + 5)).collect();
        let whole = units(&format!("key {}{body} end", shape.prefix));
        for split in 1..whole.len() {
            let actual = run(&whole, &[split, whole.len() - split], vec![]);
            assert_eq!(text(&[actual.shown.concat(), actual.finish].concat()), "key [REDACTED] end", "{} split at {split}", shape.name);
        }
    }
}

#[test]
fn a_huge_escaped_assignment_is_hidden_without_a_panic() {
    let whole = units(&format!("TOKEN=\"{}{}", "s".repeat(1_000_000), "\\".repeat(64)));
    let actual = run(&whole, &[whole.len()], vec![]);
    let shown = text(&[actual.shown.concat(), actual.finish].concat());
    assert!(shown.contains("[REDACTED]"));
    assert!(!shown.contains(&"s".repeat(1000)));
}
