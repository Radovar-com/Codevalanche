//! Path patterns for the format catalog: `/`-separated segments, `*` matches
//! any run of characters inside one segment, `**` matches zero or more whole
//! segments. Matching is ASCII case-insensitive (Windows paths).

pub(crate) fn matches(pattern: &str, rel_path: &str) -> bool {
    let p: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let s: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
    match_segments(&p, &s)
}

fn match_segments(p: &[&str], s: &[&str]) -> bool {
    match p.split_first() {
        None => s.is_empty(),
        Some((&"**", rest)) => (0..=s.len()).any(|i| match_segments(rest, &s[i..])),
        Some((first, rest)) => {
            !s.is_empty()
                && match_one(first.as_bytes(), s[0].as_bytes())
                && match_segments(rest, &s[1..])
        }
    }
}

fn match_one(p: &[u8], s: &[u8]) -> bool {
    match p.split_first() {
        None => s.is_empty(),
        Some((b'*', rest)) => (0..=s.len()).any(|i| match_one(rest, &s[i..])),
        Some((c, rest)) => {
            !s.is_empty() && c.eq_ignore_ascii_case(&s[0]) && match_one(rest, &s[1..])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn segments_and_wildcards() {
        assert!(matches("agent-events/*.jsonl", "agent-events/run-1.jsonl"));
        assert!(matches("agent-events/*.jsonl", "Agent-Events/RUN.JSONL"));
        assert!(!matches(
            "agent-events/*.jsonl",
            "agent-events/sub/run.jsonl"
        ));
        assert!(matches(
            "agent-events/**/*.jsonl",
            "agent-events/sub/x/run.jsonl"
        ));
        assert!(matches("agent-events/**/*.jsonl", "agent-events/run.jsonl"));
        assert!(matches("**/auth.json", "auth.json"));
        assert!(matches("**/auth.json", "a/b/auth.json"));
        assert!(!matches("settings.json", "settings.json.bak"));
        assert!(matches("*.lock", "x.lock"));
        assert!(matches("**", "anything/at/all"));
    }
}
