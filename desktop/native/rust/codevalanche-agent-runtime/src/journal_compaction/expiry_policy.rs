//! Plan only from authenticated archives and their corresponding live stubs.
use codevalanche_fs_journal::io_scope;
use super::{archive, contained, ledger, parse_iso, sha256_hex, walk::Walked, CResult};
use codevalanche_agent_durable_writer::persisted_json_line;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

#[cfg(test)]
thread_local! { pub(super) static COMPLETE_VISITS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
pub(super) mod metrics {
    use std::{cell::RefCell, collections::BTreeMap};
    #[derive(Default, Debug)]
    pub(crate) struct Generation {
        pub read: u64,
        pub written: u64,
        pub publications: u32,
    }
    thread_local! { pub(crate) static GENERATIONS: RefCell<BTreeMap<String, Generation>> = RefCell::default(); }
    pub(crate) fn record(id: &str, read: u64, written: u64, publications: u32) {
        GENERATIONS.with_borrow_mut(|all| {
            let entry = all.entry(id.to_owned()).or_default();
            entry.read += read;
            entry.written += written;
            entry.publications += publications;
        });
    }
}

pub(super) fn visit(root: &Path, pass: &Value, record: impl FnMut(&Value, &str) -> CResult<()>) -> CResult<()> {
    let (path, index, _) = source_index(root, pass)?;
    archive::visit_verified(&path, &index, record)?;
    #[cfg(test)]
    COMPLETE_VISITS.with(|n| n.set(n.get() + 1));
    Ok(())
}

pub(super) fn source_index(root: &Path, pass: &Value) -> CResult<(PathBuf, Value, u64)> {
    let invalid = "archive_generation_invalid";
    let id = pass["id"]
        .as_str()
        .filter(|id| crate::projection::valid_id(id))
        .ok_or(invalid)?;
    let paths = archive::paths(root, id);
    let path = contained(root, &paths.archive)?;
    let index_path = contained(root, &paths.index)?;
    if io_scope::metadata(&index_path).map_err(|e| e.to_string())?.len() > ledger::MAX_LEDGER_BYTES {
        return Err(invalid.into());
    }
    let raw = io_scope::read(index_path).map_err(|e| e.to_string())?;
    #[cfg(test)]
    metrics::record(id, raw.len() as u64, 0, 0);
    let index: Value = serde_json::from_slice(&raw).map_err(|_| "archive_index_invalid")?;
    let size = io_scope::metadata(&path).map_err(|e| e.to_string())?.len();
    if pass["archive"] != paths.relative
        || index["passId"] != id
        || index["archive"] != paths.relative
        || index["format"] != "codevalanche.journal-archive-index.v1"
        || pass["archiveBytes"] != size
        || index["bytes"] != size
        || index["sha256"] != pass["archiveSha256"]
        || pass["records"] != index["records"]
        || pass.get("expiredDetails").is_some() && pass["indexSha256"] != sha256_hex(&raw)
    {
        return Err(invalid.into());
    }
    Ok((path, index, raw.len() as u64))
}

// A v1 output can contain assistant messages, resend material and control frames.
// Recognize complete counter records. Unknown or mixed chunks keep their original.
fn counters(text: &str) -> bool {
    !text.is_empty()
        && text.lines().all(|line| {
            // A typed frame rejects duplicate keys as well as unexpected content.
            #[derive(serde::Deserialize)]
            #[serde(tag = "subtype", deny_unknown_fields)]
            enum Counter {
                #[serde(rename = "thinking_tokens")]
                Tokens {
                    #[serde(rename = "type")]
                    kind: String,
                    #[serde(rename = "tokens")]
                    _tokens: u64,
                    #[serde(rename = "session_id")]
                    _session_id: Option<String>,
                    #[serde(rename = "uuid")]
                    _uuid: Option<String>,
                    #[serde(rename = "parent_tool_use_id")]
                    _root_frame: Option<()>,
                },
                #[serde(rename = "status")]
                Status {
                    #[serde(rename = "type")]
                    kind: String,
                    status: String,
                    #[serde(rename = "session_id")]
                    _session_id: Option<String>,
                    #[serde(rename = "uuid")]
                    _uuid: Option<String>,
                    #[serde(rename = "parent_tool_use_id")]
                    _root_frame: Option<()>,
                },
            }
            match serde_json::from_str(line) {
                Ok(Counter::Tokens { kind, .. }) => kind == "system",
                Ok(Counter::Status { kind, status, .. }) => kind == "system"
                    && matches!(status.as_str(), "thinking" | "idle" | "running" | "requesting"),
                Err(_) => false,
            }
        })
}

#[test]
fn archive_stub_digests_are_inline_and_keep_the_existing_checkpoint_wire_format() {
    fn has_heap<T>(_: &T) -> bool { std::mem::needs_drop::<T>() }
    let hash = sha256_hex(b"an exact live line");
    let mut facts = LiveEvidence::default();
    facts.observe(42, "", &Value::Null, Some(&hash));
    let wire = serde_json::to_value(&facts).unwrap();
    assert_eq!(wire["stubs"]["42"], hash);
    let restored: LiveEvidence = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(serde_json::to_value(restored).unwrap(), wire);
    assert!(!has_heap(&facts.stubs[&42]), "each stub owns a separate heap allocation");
    for invalid in ["short", &"x".repeat(64), &"A".repeat(64)] {
        let mut malformed = wire.clone();
        malformed["stubs"]["42"] = serde_json::json!(invalid);
        assert!(serde_json::from_value::<LiveEvidence>(malformed).is_err());
    }
}

type Outputs = HashSet<(String, String, String, String)>;

/// One fixed-size SHA-256 per verified stub. Keep the signed checkpoint's
/// lowercase hex representation exactly as before, including leading zeroes.
#[derive(Clone, Copy, PartialEq, Eq)]
struct StubDigest([u8; 32]);

impl StubDigest {
    fn parse(text: &str) -> Option<Self> {
        fn nibble(b: u8) -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                _ => None,
            }
        }
        let mut bytes = [0; 32];
        if text.len() != 64 { return None; }
        for (byte, pair) in bytes.iter_mut().zip(text.as_bytes().chunks_exact(2)) {
            *byte = (nibble(pair[0])? << 4) | nibble(pair[1])?;
        }
        Some(Self(bytes))
    }
}

impl serde::Serialize for StubDigest {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        const HEX: &[u8] = b"0123456789abcdef";
        let mut text = [0; 64];
        for (pair, byte) in text.chunks_exact_mut(2).zip(self.0) {
            pair[0] = HEX[usize::from(byte >> 4)];
            pair[1] = HEX[usize::from(byte & 15)];
        }
        serializer.serialize_str(std::str::from_utf8(&text).map_err(serde::ser::Error::custom)?)
    }
}

impl<'de> serde::Deserialize<'de> for StubDigest {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(deserializer)?;
        Self::parse(&text).ok_or_else(|| serde::de::Error::custom("invalid archive stub digest"))
    }
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct LiveEvidence {
    stubs: HashMap<u64, StubDigest>,
    outputs: Outputs,
    /// Runs of deleted chats (`forget.rs`): every archived line of theirs goes.
    #[serde(default)]
    pub(super) forgotten: HashSet<String>,
}

impl LiveEvidence {
    pub(super) fn has_stub(&self,line:u64)->bool {self.stubs.contains_key(&line)}
    pub(super) fn observe(&mut self, line: u64, text: &str, decoded: &Value, rewritten_hash: Option<&str>) {
        if let Some(hash) = rewritten_hash.and_then(StubDigest::parse) {
            self.stubs.insert(line, hash);
        }
        if decoded["kind"] != "tool.resolved" { return; }
        // Legacy decoding can represent lone surrogate escapes. Only scalar JSON
        // establishes a hash of the exact original tool result.
        let Ok(event) = serde_json::from_str::<Value>(text) else { return };
        let payload = &event["payload"];
        let (Some(run), Some(tool)) = (event["runId"].as_str(), payload["toolCallId"].as_str()) else { return };
        for channel in ["stdout", "stderr"] {
            if let Some(body) = payload["output"][channel].as_str() {
                self.outputs.insert((run.to_owned(), tool.to_owned(), channel.into(), sha256_hex(body.as_bytes())));
            }
        }
    }
}

fn redundant_stub(mut event: Value, outputs: &Outputs) -> Option<String> {
    let kind = event["kind"].as_str()?;
    let field = match kind {
        "tool.stdout" | "tool.stderr" => "chunk",
        "evidence.added" if event["payload"]["kind"] == "stream_json" => "content",
        _ => return None,
    };
    let in_result = match kind {
        "tool.stdout" | "tool.stderr" if !outputs.is_empty() => {
            let p = &event["payload"];
            outputs.contains(&(
                event["runId"].as_str()?.to_owned(),
                p["toolCallId"].as_str()?.to_owned(),
                kind.strip_prefix("tool.")?.to_owned(),
                sha256_hex(p[field].as_str()?.as_bytes()),
            ))
        }
        _ => false,
    };
    let payload = event["payload"].as_object_mut()?;
    let body = payload.get(field)?.as_str()?;
    let duplicate = field == "content" && payload.get("line") == payload.get(field);
    // A command can legitimately export counter-shaped JSON. Only tagged Claude
    // evidence identifies provider telemetry. Structured stdout may feed Steps
    // independently of the final tool result.
    let telemetry = field == "content" && payload.get("capabilityId")?.as_str()? == "external_agent.run"
        && payload.get("providerId")?.as_str()? == "claude-cli" && counters(body);
    let structured = body.lines().any(|line| line.trim_start().starts_with(['{', '[']));
    let omit_body = telemetry || (in_result && (!structured || counters(body)));
    if !omit_body && !duplicate || field == "content" && payload.contains_key("line") && !duplicate {
        return None;
    }
    if duplicate {
        payload.shift_remove("line");
    }
    if omit_body {
        payload.insert(field.into(), Value::String(String::new()));
    }
    Some(sha256_hex(persisted_json_line(&event).as_bytes()))
}

pub(super) fn candidate(
    walked: &Walked, eligible: &HashSet<String>, archived_runs: &mut HashSet<String>,
    seen: &mut HashSet<u64>, header: &Value, raw: &str,
) -> CResult<Option<i64>> {
    let LiveEvidence { stubs, outputs, forgotten } = &walked.expiry;
    let run = header["r"].as_str().ok_or("archive_run_invalid")?;
    if !archived_runs.contains(run) { archived_runs.insert(run.to_owned()); }
    let seq = header["s"].as_u64().filter(|s| *s > 0).ok_or("archive_seq_invalid")?;
    let line = header["n"].as_u64().ok_or("archive_line_invalid")?;
    let summary = walked.runs.get(run).ok_or("archive_run_invalid")?;
    if summary.lines.get((seq - 1) as usize) != Some(&line) || !stubs.contains_key(&line) || !seen.insert(line) {
        return Err("archive_identity_mismatch".into());
    }
    if !eligible.contains(run) || !summary.last_is_terminal || !crate::projection::valid_id(run) {
        return Ok(None);
    }
    if forgotten.contains(run) {
        // A deleted chat's line: removed whatever it holds.
        return Ok(Some(i64::MIN));
    }
    if !forgotten.is_empty() {
        // That pass removes only deleted chats' lines; ordinary expiry waits for the next.
        return Ok(None);
    }
    // Non-scalar legacy strings can be replayed and copied byte for byte.
    let Ok(event) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    if event["runId"] != run || event["seq"] != seq {
        return Err("archive_identity_mismatch".into());
    }
    Ok(redundant_stub(event, outputs)
        .and_then(|hash| StubDigest::parse(&hash))
        .filter(|hash| stubs.get(&line) == Some(hash))
        .and_then(|_| parse_iso(&summary.last_ts)))
}

// An unknown event can be read from a legacy archive without being a valid
// event for the current writer. Test the byte-preserving reader boundary too.
#[test]
fn m12_archive_wire_unknown_and_unique_results_never_become_redundant() {
    use std::io::Write;
    for age in [29,31] {
        let body="unique same-looking text";
        let mut outputs=Outputs::new();
        outputs.insert(("run".into(),"t".into(),"stderr".into(),sha256_hex(body.as_bytes())));
        for kind in ["future.unrecognized","approval.requested","approval.granted","approval.rejected",
                     "approval.batched","tool.resolved","tool.failed","message.updated"] {
            let event=serde_json::json!({"kind":kind,"runId":"run","seq":1,"ageDays":age,
                "payload":{"toolCallId":"t","chunk":body,"content":body,"line":body,"output":{"stderr":body}}});
            let raw=persisted_json_line(&event);
            let wire=format!(r#"{{"n":1,"r":"run","s":1,"h":{},"m":0,"event":{raw}}}"#,
                serde_json::json!(format!("sha256:{}",sha256_hex(raw.as_bytes()))));
            let mut zip=flate2::write::GzEncoder::new(Vec::new(),flate2::Compression::new(6));
            writeln!(zip,"{wire}").unwrap();
            let zipped=zip.finish().unwrap();
            let count=archive::verified_records(&zipped,|_,original,untouched|{
                assert_eq!(original,raw);assert_eq!(untouched,wire);
                assert!(redundant_stub(serde_json::from_str(original).unwrap(),&outputs).is_none());
                Ok(())
            }).unwrap();
            assert_eq!(count,1);
        }
    }
}
