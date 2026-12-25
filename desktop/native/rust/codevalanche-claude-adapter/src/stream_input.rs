use super::Collector;
use serde_json::Value;

/// Handles concatenated objects and arbitrary surrounding noise exactly as the TS reader.
pub fn parse_json_objects(line: &str) -> Vec<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(line) {
        if v.is_object() {
            return vec![v];
        }
    }
    parse_embedded_objects(line)
}

fn parse_embedded_objects(line: &str) -> Vec<Value> {
    let (mut depth, mut start, mut quoted, mut escaped) = (0usize, 0usize, false, false);
    let mut out = Vec::new();
    for (i, c) in line.char_indices() {
        if quoted {
            if escaped {
                escaped = false
            } else if c == '\\' {
                escaped = true
            } else if c == '"' {
                quoted = false
            }
            continue;
        }
        if c == '"' && depth > 0 {
            quoted = true
        } else if c == '{' {
            if depth == 0 {
                start = i
            }
            depth += 1
        } else if c == '}' && depth > 0 {
            depth -= 1;
            if depth == 0 {
                if let Ok(v) = serde_json::from_str::<Value>(&line[start..i + 1]) {
                    if v.is_object() {
                        out.push(v)
                    }
                }
            }
        }
    }
    out
}

impl Collector {
    pub fn ingest_stdout(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.first_byte.get_or_insert_with(self.clock);
        // The native actor already supplies whole lines. Only buffer partial
        // ones, without copying the unconsumed suffix of a multi-line chunk.
        for part in chunk.split_inclusive('\n') {
            if !part.ends_with('\n') {
                self.buffer.push_str(part);
            } else if self.buffer.is_empty() {
                self.line(part.trim());
            } else {
                let mut line = std::mem::take(&mut self.buffer);
                line.push_str(part);
                self.line(line.trim());
            }
        }
    }
    pub(super) fn line(&mut self, line: &str) {
        if line.is_empty() {
            return;
        }
        if let Ok(frame) = serde_json::from_str::<Value>(line) {
            if frame.is_object() {
                self.frame(frame);
                return;
            }
        }
        // Keep the legacy noisy-line parser, but never let a fragment authorize
        // preserving a reply whose complete frame we could not parse.
        let frames = parse_embedded_objects(line);
        if frames.is_empty() || self.observing_refusal()
            || frames.iter().any(|frame| frame["subtype"] == "model_refusal_fallback")
        {
            self.malformed = true
        }
        for e in frames {
            self.frame(e)
        }
    }
}
