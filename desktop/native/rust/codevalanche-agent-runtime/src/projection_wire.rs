//! Exact UTF-16 display tails alongside an internal logic view. Encoding reuses
//! the existing canonical JSON serializer and inserts only exact string fragments.
use crate::projection_legacy_strings::{contains_shadows, encode, js_units, ShadowStrings};
use crate::{projection::array, AgentError, AgentResult};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
pub(crate) type OutputUnits = HashMap<(String, String), Vec<Vec<u16>>>;
/// Test-only work counter: how many times a run's whole state was copied out
/// through [`WireProjection::try_value`] on this thread (n10 H3-a).
#[cfg(test)]
thread_local! { pub(crate) static TRY_VALUE_COPIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }
#[derive(Clone, Debug)]
pub struct WireProjection {
    /// Shared, copied on write: listing runs cloned every projection whole
    /// (owner, 8 Nov 2026: ~0.5 GB copied per listing on a 1,045-run journal).
    pub(crate) state: Arc<Value>,
    pub(crate) outputs: OutputUnits,
    pub(crate) shadows: Arc<ShadowStrings>,
    pub(crate) scalars: HashMap<String, Vec<u16>>,
}
impl WireProjection {
    pub(crate) fn snapshot_value(&self) -> Value {
        let outputs: Vec<_> = self
            .outputs
            .iter()
            .map(|((tool, channel), chunks)| json!([tool, channel, chunks]))
            .collect();
        json!({"state": self.state.as_ref(), "outputs": outputs, "scalars": self.scalars})
    }
    pub(crate) fn from_snapshot(value: &mut Value, shadows: Arc<ShadowStrings>) -> Option<Self> {
        let state = value.get_mut("state")?.take();
        if !state.is_object() {
            return None;
        }
        let mut outputs = HashMap::new();
        for output in value.get("outputs")?.as_array()? {
            let fields = output.as_array()?;
            if fields.len() != 3 {
                return None;
            }
            let key = (
                fields[0].as_str()?.to_owned(),
                fields[1].as_str()?.to_owned(),
            );
            if !matches!(key.1.as_str(), "stdout" | "stderr") {
                return None;
            }
            let chunks: Vec<Vec<u16>> = serde_json::from_value(fields[2].clone()).ok()?;
            if outputs.insert(key, chunks).is_some() {
                return None;
            }
        }
        Some(Self {
            state: Arc::new(state),
            outputs,
            shadows,
            scalars: serde_json::from_value(value.get_mut("scalars")?.take()).ok()?,
        })
    }
    pub(crate) fn empty() -> Self {
        Self {
            state: Arc::new(crate::kernel::empty_state()),
            outputs: HashMap::new(),
            shadows: Arc::new(HashMap::new()),
            scalars: HashMap::new(),
        }
    }
    pub(crate) fn with_shadows(shadows: Arc<ShadowStrings>) -> Self {
        Self {
            shadows,
            ..Self::empty()
        }
    }
    /// Domain admission reads status and permissions from this internal view;
    /// presentation-tail replacements never grant authority.
    pub(crate) fn logic_view(&self) -> &Value {
        &self.state
    }
    pub fn try_value(&self) -> AgentResult<Value> {
        #[cfg(test)]
        TRY_VALUE_COPIES.with(|copies| copies.set(copies.get() + 1));
        if !self.outputs.is_empty()
            || !self.scalars.is_empty()
            || contains_shadows(&self.state, &self.shadows)
        {
            return Err(AgentError::new(
                409,
                "run_state_requires_utf16_wire",
                "Run state contains an exact UTF-16 tail; use its wire encoder.",
            ));
        }
        Ok(self.state.as_ref().clone())
    }
    pub fn json_stringify(&self) -> String {
        // Most runs need no marker: encode the shared state as it is, without
        // copying it or the string table (owner, 8 Nov 2026: every listing
        // copied every run).
        let needs_markers = !self.scalars.is_empty()
            || self.outputs.values().flatten().any(|units| String::from_utf16(units).is_err());
        if !needs_markers {
            return encode(&self.state, &self.shadows);
        }
        let mut state = self.state.as_ref().clone();
        let original = codevalanche_projects::fs::json_stringify(&state, false);
        let mut fragments = self.shadows.as_ref().clone();
        let mut marker_count = 0;
        if let Some(tools) = state["toolCalls"].as_array_mut() {
            for tool in tools {
                let key = tool_key(tool);
                for channel in ["stdout", "stderr"] {
                    if let Some(chunks) = self.outputs.get(&(key.clone(), channel.into())) {
                        for (i, units) in chunks.iter().enumerate() {
                            if String::from_utf16(units).is_err() {
                                let marker = unique_marker(&original, marker_count);
                                marker_count += 1;
                                tool[channel][i] = json!(marker);
                                fragments.insert(marker, units.clone());
                            }
                        }
                    }
                }
            }
        }
        for (key, units) in &self.scalars {
            let marker = unique_marker(&original, marker_count);
            marker_count += 1;
            state[key] = json!(marker);
            fragments.insert(marker, units.clone());
        }
        encode(&state, &fragments)
    }
    pub(crate) fn assert_policy_known(&self) -> AgentResult<()> {
        if self.shadows.is_empty() {
            return Ok(());
        }
        let record_has_policy = |record: &Value, skip: &[&str]| {
            if let Some(fields) = record.as_object() {
                fields
                    .iter()
                    .filter(|(key, _)| !skip.contains(&key.as_str()))
                    .any(|(key, value)| {
                        crate::projection_legacy_strings::contains_handle(key, &self.shadows)
                            || contains_shadows(value, &self.shadows)
                    })
            } else {
                contains_shadows(record, &self.shadows)
            }
        };
        let list_has_policy = |list: &Value, skip: &[&str]| {
            if let Some(items) = list.as_array() {
                items.iter().any(|item| record_has_policy(item, skip))
            } else {
                contains_shadows(list, &self.shadows)
            }
        };
        let policy_unknown =
            self.state
                .as_object()
                .unwrap()
                .iter()
                .any(|(key, value)| match key.as_str() {
                    "goal" => false,
                    "toolCalls" => list_has_policy(value, &["stdout", "stderr"]),
                    "evidence" => list_has_policy(value, &["content", "line"]),
                    "budget" => value
                        .as_object()
                        .map(|fields| {
                            fields.iter().any(|(key, value)| {
                                crate::projection_legacy_strings::contains_handle(
                                    key,
                                    &self.shadows,
                                ) || if key == "entries" {
                                    list_has_policy(value, &["message"])
                                } else {
                                    contains_shadows(value, &self.shadows)
                                }
                            })
                        })
                        .unwrap_or_else(|| contains_shadows(value, &self.shadows)),
                    _ => contains_shadows(value, &self.shadows),
                });
        if policy_unknown {
            return Err(AgentError::new(
                409,
                "legacy_string_policy_unrepresentable",
                "Legacy identity or policy strings require read-only wire access.",
            ));
        }
        Ok(())
    }
    /// Nest this exact state in an ordinary HTTP object without quoting it as text.
    pub fn in_envelope(&self, mut envelope: Value, state_key: &str) -> AgentResult<String> {
        if !envelope.is_object() {
            return Err(AgentError::new(
                500,
                "wire_envelope_invalid",
                "Wire state envelope must be an object.",
            ));
        }
        envelope[state_key] = Value::Null;
        let marker = unique_marker(
            &codevalanche_projects::fs::json_stringify(&envelope, false),
            0,
        );
        envelope[state_key] = json!(marker);
        let encoded = codevalanche_projects::fs::json_stringify(&envelope, false);
        let quoted = codevalanche_projects::fs::json_stringify(&json!(marker), false);
        Ok(encoded.replacen(&quoted, &self.json_stringify(), 1))
    }
}
fn unique_marker(original: &str, index: usize) -> String {
    let mut n = 0;
    loop {
        let marker = format!("__fn3_exact_utf16_{index}_{n}__");
        if !original.contains(&marker) {
            return marker;
        }
        n += 1;
    }
}
pub(crate) fn tool_key(payload: &Value) -> String {
    payload
        .get("toolCallId")
        .map(|id| codevalanche_projects::fs::json_stringify(id, false))
        .unwrap_or("undefined".into())
}
pub(crate) fn bound_output(
    chunks: &Value,
    chunk: Option<&Value>,
    key: &str,
    channel: &str,
    outputs: &mut OutputUnits,
    shadows: &ShadowStrings,
) -> Value {
    const MARKER: &str = "[codevalanche-agent-output-truncated]\n";
    let map_key = (key.into(), channel.into());
    if !outputs.contains_key(&map_key) {
        if let Some(bounded) = bound_scalar_output(chunks, chunk, shadows) {
            return bounded;
        }
    }
    let mut selected = outputs
        .get(&map_key)
        .cloned()
        .unwrap_or_else(|| array(chunks).iter().map(|v| js_units(v, shadows)).collect());
    selected.push(
        chunk
            .map(|v| js_units(v, shadows))
            .unwrap_or_else(|| "undefined".encode_utf16().collect()),
    );
    let truncated = selected.len() > 128;
    if truncated {
        selected = selected.split_off(selected.len() - 127);
    }
    let combined: Vec<u16> = selected.iter().flatten().copied().collect();
    if combined.len() > 65536 {
        let mut tail: Vec<u16> = MARKER.encode_utf16().collect();
        let limit = 65536 - tail.len();
        tail.extend_from_slice(&combined[combined.len() - limit..]);
        selected = vec![tail];
    } else if truncated {
        selected.insert(0, MARKER.encode_utf16().collect());
    }
    let internal: Vec<String> = selected
        .iter()
        .map(|u| String::from_utf16_lossy(u))
        .collect();
    if selected.iter().any(|u| String::from_utf16(u).is_err()) {
        outputs.insert(map_key, selected);
    } else {
        outputs.remove(&map_key);
    }
    json!(internal)
}

/// Scalar Unicode needs no retained UTF-16 buffers. Count its units without
/// allocating, and slice only at an exact UTF-8 boundary. The compatibility
/// path above still owns opaque strings and cuts through a surrogate pair.
fn bound_scalar_output(
    chunks: &Value,
    chunk: Option<&Value>,
    shadows: &ShadowStrings,
) -> Option<Value> {
    const MARKER: &str = "[codevalanche-agent-output-truncated]\n";
    fn units(text: &str) -> usize {
        if text.is_ascii() {
            text.len()
        } else {
            // A scalar contributes one unit at its leading byte, plus one for
            // a four-byte UTF-8 sequence (a surrogate pair in UTF-16).
            text.bytes()
                .map(|b| usize::from(b & 0xc0 != 0x80) + usize::from(b >= 0xf0))
                .sum()
        }
    }
    fn suffix(text: &str, total: usize, keep: usize) -> Option<&str> {
        let mut remove = total - keep;
        if text.is_ascii() {
            return Some(&text[remove..]);
        }
        for (at, ch) in text.char_indices() {
            if remove == 0 {
                return Some(&text[at..]);
            }
            // An exact JS slice may retain only the low surrogate. Let the
            // existing unit-preserving path represent that result.
            remove = remove.checked_sub(ch.len_utf16())?;
        }
        Some("")
    }
    let previous = array(chunks);
    let truncated = previous.len() + 1 > 128;
    let skip = if truncated {
        previous.len() + 1 - 127
    } else {
        0
    };
    let mut selected = Vec::with_capacity(previous.len() - skip + 1);
    for value in previous[skip..].iter().chain(chunk) {
        let text = value.as_str()?;
        if crate::projection_legacy_strings::contains_handle(text, shadows) {
            return None;
        }
        selected.push((text, units(text)));
    }
    // Missing chunks use JavaScript's `undefined` coercion in the original path.
    chunk?.as_str()?;
    let total: usize = selected.iter().map(|(_, units)| units).sum();
    if total > 65536 {
        let mut remaining = 65536 - MARKER.len();
        let mut pieces = Vec::new();
        for &(text, count) in selected.iter().rev() {
            if remaining == 0 {
                break;
            }
            if count <= remaining {
                pieces.push(text);
                remaining -= count;
            } else {
                pieces.push(suffix(text, count, remaining)?);
                break;
            }
        }
        let mut tail = String::with_capacity(65536);
        tail.push_str(MARKER);
        for piece in pieces.into_iter().rev() {
            tail.push_str(piece);
        }
        Some(json!([tail]))
    } else {
        let mut result = Vec::with_capacity(selected.len() + usize::from(truncated));
        if truncated {
            result.push(json!(MARKER));
        }
        result.extend(selected.into_iter().map(|(text, _)| json!(text)));
        Some(Value::Array(result))
    }
}
// Prepared while performance sources were frozen. Test-only candidate.
#[cfg(test)]
mod v1126_tail_tests {
    use super::*;
    const MARKER: &str = "[codevalanche-agent-output-truncated]\n";

    #[test]
    #[ignore = "release-mode performance regression; 100k representative scalar output chunks"]
    fn v1126_scalar_tail_budget() {
        let mut shadows = ShadowStrings::new();
        shadows.insert("\u{001f}fn3-opaque-fixture".into(), vec![0xd800]);
        let mut outputs = OutputUnits::new();
        let chunk = json!(format!("{}😀", "x".repeat(510)));
        let mut chunks = json!([]);
        let started = std::time::Instant::now();
        for _ in 0..100_000 {
            chunks = bound_output(
                &chunks,
                Some(&chunk),
                "tool",
                "stdout",
                &mut outputs,
                &shadows,
            );
        }
        let elapsed = started.elapsed();
        eprintln!(
            "v1126_scalar_tail_budget chunks=100000 elapsed_ms={:.1}",
            elapsed.as_secs_f64() * 1000.0
        );
        assert_eq!(chunks.as_array().unwrap().len(), 128);
        assert!(outputs.is_empty());
        assert!(
            elapsed.as_secs_f64() < 5.0,
            "scalar output replay must not repeatedly allocate/decode retained UTF16 tails"
        );
    }

    #[test]
    fn v1126_scalar_tail_preserves_chunk_limit_and_utf16_limit() {
        let shadows = ShadowStrings::new();
        let mut outputs = OutputUnits::new();
        let chunks = Value::Array((0..128).map(|i| json!(format!("chunk-{i}"))).collect());
        let next = json!("chunk-128");
        let bounded = bound_output(
            &chunks,
            Some(&next),
            "tool",
            "stdout",
            &mut outputs,
            &shadows,
        );
        let result = bounded.as_array().unwrap();
        assert_eq!(result.len(), 128);
        assert_eq!(result[0], MARKER);
        assert_eq!(result[1], "chunk-2");
        assert_eq!(result[127], "chunk-128");
        let long = json!("x".repeat(65537));
        assert_eq!(
            bound_output(
                &json!([]),
                Some(&long),
                "tool",
                "stdout",
                &mut outputs,
                &shadows
            ),
            json!([format!("{MARKER}{}", "x".repeat(65498))])
        );
        let unicode = json!("😀".repeat(33000));
        assert_eq!(
            bound_output(
                &json!([]),
                Some(&unicode),
                "tool",
                "stdout",
                &mut outputs,
                &shadows
            ),
            json!([format!("{MARKER}{}", "😀".repeat(32749))])
        );
    }

    #[test]
    fn v1126_scalar_tail_keeps_a_low_surrogate_when_the_exact_cut_requires_it() {
        let mut outputs = OutputUnits::new();
        let chunk = json!(format!("{}😀{}", "a".repeat(100), "x".repeat(65497)));
        let result = bound_output(
            &json!([]),
            Some(&chunk),
            "tool",
            "stdout",
            &mut outputs,
            &ShadowStrings::new(),
        );
        assert_eq!(result, json!([format!("{MARKER}�{}", "x".repeat(65497))]));
        let exact = &outputs[&("tool".into(), "stdout".into())][0];
        assert_eq!(exact.len(), 65536);
        assert_eq!(exact[38], 0xde00);
    }
}

#[cfg(test)]
mod shared_state_tests {
    use super::*;

    /// Owner, 8 Nov 2026: listing runs cloned every projection whole. A clone
    /// now shares the state; a later change copies it once and never leaks
    /// into the copy a listing already took.
    #[test]
    fn a_clone_shares_the_state_and_a_change_after_it_stays_private() {
        let mut live = WireProjection::empty();
        crate::kernel::apply_projection(&mut live, &json!({"v":1,"runId":"run_1","seq":1,"ts":"2026-11-08T00:00:00.000Z","kind":"run.started","payload":{"goal":"g","actor":{"id":"a","kind":"local_user"},"workspace":{"id":"w","rootRef":"r"},"permissionSnapshot":[]}})).unwrap();
        let listed = live.clone();
        assert!(Arc::ptr_eq(&live.state, &listed.state), "a listing shares, never copies");
        let before = listed.json_stringify();
        crate::kernel::apply_projection(&mut live, &json!({"v":1,"runId":"run_1","seq":2,"ts":"2026-11-08T00:00:01.000Z","kind":"run.finished","payload":{}})).unwrap();
        assert!(!Arc::ptr_eq(&live.state, &listed.state));
        assert_eq!(listed.json_stringify(), before, "the listed copy is unchanged");
        assert_ne!(live.json_stringify(), before);
        assert_eq!(live.json_stringify(), encode(&live.state, &live.shadows), "the no-marker path is the plain encoding");
    }
}
