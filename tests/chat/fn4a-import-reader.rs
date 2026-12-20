use codevalanche_conversation_import::{
    conversation_key, idempotency_key, message_id, read_export_counted, read_json, read_json_counted, title_from_text,
};
use serde_json::json;
use std::io::{self, Read};

fn record() -> serde_json::Value {
    json!({"id":"conversation-1","title":"  Export  ","create_time":1735689600.0,"current_node":"n","mapping":{"n":{"parent":null,"children":[],"message":{"id":"m","author":{"role":"user"},"content":{"content_type":"multimodal_text","parts":["  Bună",{"asset":"ignored"},"🌍  "]}}}}})
}

#[test]
fn normalizes_selected_text_and_timestamps() {
    let rows = read_json(serde_json::to_vec(&vec![record()]).unwrap().as_slice(), 0.0).unwrap();
    assert_eq!(
        serde_json::to_value(rows).unwrap(),
        json!([{"sourceId":"chatgpt-export","externalId":"conversation-1","title":"Export","projectDir":null,"createdAt":"2025-01-01T00:00:00.000Z","updatedAt":null,"messages":[{"role":"user","text":"Bună\n[image]\n🌍","createdAt":"2025-01-01T00:00:00.000Z","externalId":"m"}]}])
    );
}

#[test]
fn invalid_trailing_document_cannot_return_partial_rows() {
    let value = serde_json::to_string(&vec![record()]).unwrap();
    for suffix in [" trailing", ",", " false", "\0"] {
        assert!(
            read_json(format!("{value}{suffix}").as_bytes(), 0.0).is_err(),
            "suffix {suffix:?}"
        );
    }
    assert!(read_json(&value.as_bytes()[..value.len() - 1], 0.0).is_err());
}

#[test]
fn identity_generation_and_title_boundaries_match_legacy_encoding() {
    assert_eq!(conversation_key("codex", "x:g2"), "codex:x:g2");
    assert_eq!(
        idempotency_key("codex", "x", 1, None),
        "conversation-import:codex:x"
    );
    assert_eq!(
        idempotency_key("codex", "x#g2", 1, None),
        "conversation-import-v2:[\"codex\",\"x#g2\",1]"
    );
    assert_eq!(
        idempotency_key("codex", "x", 2, Some(1)),
        "conversation-import:codex:x#g2"
    );
    assert_eq!(
        message_id("codex", "c", "m", 1, None),
        "imported-codex-cac53f032674282fe2464bdc7745605532787f4b"
    );
    assert_eq!(
        title_from_text(format!("{}🦀z", "a".repeat(78))),
        format!("{}…", "a".repeat(78))
    );
    assert_eq!(
        title_from_text("\u{feff}x\u{0085} \n y\u{feff}"),
        "x\u{0085} y"
    );
}

struct Bytewise<'a>(&'a [u8]);
impl Read for Bytewise<'_> {
    fn read(&mut self, target: &mut [u8]) -> io::Result<usize> {
        if self.0.is_empty() {
            return Ok(0);
        }
        target[0] = self.0[0];
        self.0 = &self.0[1..];
        Ok(1)
    }
}
#[test]
fn bytewise_utf8_replacement_and_lone_utf16_units_are_lossless() {
    let json = br#"[{"id":"\ud800","mapping":{"n":{"message":{"author":{"role":"user"},"content":{"content_type":"text","parts":["\udfff"]}}}}}]"#;
    let rows = read_json(Bytewise(json), 0.0).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].external_id.units(), &[0xd800]);
    assert_eq!(rows[0].messages[0].text.units(), &[0xdfff]);
    assert!(serde_json::to_string(&rows)
        .unwrap()
        .contains(r#""text":"\udfff""#));
    let mut input = br#"[{"id":"c","mapping":{"n":{"message":{"author":{"role":"user"},"content":{"content_type":"text","parts":[""#.to_vec();
    input.extend([0xe2, 0x28, 0xa1, 0xff, 0xf0, 0x9f]);
    input.extend(br#""]}}}}}]"#);
    assert_eq!(
        read_json(Bytewise(&input), 0.0).unwrap()[0].messages[0].text,
        "�(���"
    );
}

#[test]
fn ignored_wrapper_is_validated_at_ten_thousand_levels_without_retention() {
    let json = format!(
        "{{\"padding\":\"{}\",\"deep\":{}0{},\"conversations\":[{}]}}",
        "a".repeat(2 * 1024 * 1024),
        "[".repeat(10_000),
        "]".repeat(10_000),
        record()
    );
    assert_eq!(read_json(json.as_bytes(), 0.0).unwrap().len(), 1);
    let malformed = format!("{{\"conversations\":[{}],\"ignored\":[1,]}}", record());
    assert!(read_json(malformed.as_bytes(), 0.0).is_err());
}

#[test]
fn io_error_after_complete_array_prevents_staged_results_from_escaping() {
    struct Fault {
        bytes: io::Cursor<Vec<u8>>,
    }
    impl Read for Fault {
        fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
            let count = self.bytes.read(into)?;
            if count == 0 {
                Err(io::Error::other("synthetic late read failure"))
            } else {
                Ok(count)
            }
        }
    }
    let result = read_json(
        Fault {
            bytes: io::Cursor::new(serde_json::to_vec(&vec![record()]).unwrap()),
        },
        0.0,
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("synthetic late read failure"));
}

#[test]
fn ordered_map_json_roundtrips_surrogate_keys_without_replacement_collisions() {
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Container {
        #[serde(with = "codevalanche_conversation_import::js_string::ordered_map")]
        rows: indexmap::IndexMap<codevalanche_conversation_import::JsString, u32>,
    }
    let input = r#"{"rows":{"codex:\ud800":1,"codex:\udfff":2,"codex:�":3}}"#;
    let value: Container = serde_json::from_str(input).unwrap();
    assert_eq!(value.rows.len(), 3);
    assert_eq!(serde_json::to_string(&value).unwrap(), input);
}

#[test]
fn skipped_conversations_are_counted_not_silently_dropped() {
    let empty = json!({"id":"empty","current_node":"n","mapping":{"n":{"parent":null,"children":[],"message":null}}});
    let (rows, skipped) = read_json_counted(serde_json::to_vec(&vec![record(), empty, json!(7)]).unwrap().as_slice(), 0.0).unwrap();
    assert_eq!((rows.len(), skipped), (1, 2));
}

fn stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let header = |out: &mut Vec<u8>, central: bool| {
            out.extend_from_slice(if central { &[0x50, 0x4b, 1, 2][..] } else { &[0x50, 0x4b, 3, 4][..] });
            if central { out.extend_from_slice(&20u16.to_le_bytes()); }
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&[0u8; 8]);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            if central { out.extend_from_slice(&[0; 10]); out.extend_from_slice(&offset.to_le_bytes()); }
            out.extend_from_slice(name.as_bytes());
        };
        header(&mut out, false);
        out.extend_from_slice(data);
        header(&mut central, true);
    }
    let start = out.len() as u32;
    let size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&[0x50, 0x4b, 5, 6, 0, 0, 0, 0]);
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

#[test]
fn zip_accepts_conversations_json_below_a_folder_and_prefers_the_shallowest() {
    let deep = serde_json::to_vec(&vec![json!({"id":"deep","current_node":"n","mapping":{"n":{"parent":null,"children":[],"message":{"id":"m","author":{"role":"user"},"content":{"content_type":"text","parts":["deep"]}}}}})]).unwrap();
    let shallow = serde_json::to_vec(&vec![record()]).unwrap();
    let dir = tempfile::tempdir().unwrap();
    for (label, entries, expected) in [
        ("folder", vec![("export/readme.txt", &b"x"[..]), ("export/conversations.json", &shallow[..])], "conversation-1"),
        ("shallowest", vec![("a/b/conversations.json", &deep[..]), ("a/conversations.json", &shallow[..])], "conversation-1"),
        ("root wins", vec![("a/conversations.json", &deep[..]), ("conversations.json", &shallow[..])], "conversation-1"),
    ] {
        let path = dir.path().join(format!("{}.zip", label.replace(' ', "-")));
        std::fs::write(&path, stored_zip(&entries)).unwrap();
        let (rows, _) = read_export_counted(&path).unwrap_or_else(|e| panic!("{label}: {e}"));
        assert_eq!(rows[0].external_id.to_utf8_lossy(), expected, "{label}");
    }
    let path = dir.path().join("none.zip");
    std::fs::write(&path, stored_zip(&[("notconversations.json", &shallow[..])])).unwrap();
    assert!(read_export_counted(&path).is_err());
}
