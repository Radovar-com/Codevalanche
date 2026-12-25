//! Where a JSON container inside a text ends.
pub(super) fn json_container_end(text: &str, start: usize) -> Option<usize> {
    json_container_end_past(text, start, &mut Default::default())
}

/// `open` keeps the containers an earlier look from an outer one found without
/// their end: each of them would meet the same mismatch, or the end of the text.
pub(super) fn json_container_end_past(text: &str, start: usize, open: &mut std::collections::HashSet<usize>) -> Option<usize> {
    if open.contains(&start) {
        return None;
    }
    let bytes = text.as_bytes();
    let mut stack: Vec<(u8, usize)> = Vec::new();
    let (mut quoted, mut escaped) = (false, false);
    for (i, code) in bytes.iter().copied().enumerate().skip(start) {
        if quoted {
            if escaped {
                escaped = false
            } else if code == b'\\' {
                escaped = true
            } else if code == b'"' {
                quoted = false
            }
            continue;
        }
        if code == b'"' {
            quoted = true
        } else if code == b'{' || code == b'[' {
            stack.push((code, i))
        } else if code == b'}' || code == b']' {
            if stack.last().map(|(opened, _)| *opened) != Some(if code == b'}' { b'{' } else { b'[' }) {
                break;
            }
            stack.pop();
            if stack.is_empty() {
                let candidate = &text[start..i + 1];
                use serde::Deserialize;
                let mut parser = serde_json::Deserializer::from_str(candidate);
                return if serde::de::IgnoredAny::deserialize(&mut parser).is_ok()
                    && parser.end().is_ok()
                {
                    Some(i + 1)
                } else {
                    None
                };
            }
        }
    }
    open.extend(stack.into_iter().map(|(_, at)| at));
    None
}
