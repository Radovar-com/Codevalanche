//! Terminal control sequences are presentation bytes, not engine diagnostics.
pub fn strip_ansi_csi(raw: &str) -> String {
    let mut chars = raw.chars().peekable();
    let mut output = String::with_capacity(raw.len());
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for ch in chars.by_ref() { if ('\u{40}'..='\u{7e}').contains(&ch) { break; } }
        } else { output.push(ch); }
    }
    output
}

/// Masks credential-shaped runs in engine diagnostics before they are retained.
/// The heuristic also covers digit-bearing identifiers with 32 or more characters.
pub fn redact_long_secret_runs(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        if run.len() >= 32 && run.chars().any(|c| c.is_ascii_digit()) {
            out.push_str("[redacted]");
        } else {
            out.push_str(run);
        }
        run.clear();
    };
    for ch in line.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            run.push(ch);
        } else {
            flush(&mut run, &mut out);
            out.push(ch);
        }
    }
    flush(&mut run, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_runs_need_thirty_two_characters_and_a_digit() {
        let below = format!("{}1", "a".repeat(30));
        let without_digit = "b".repeat(32);
        let boundary = format!("{}-1", "c".repeat(30));
        let longer = format!("d_{}2", "d".repeat(31));
        assert_eq!(
            redact_long_secret_runs(&format!("Țară {below} / {without_digit} | {boundary}:{longer} 終")),
            format!("Țară {below} / {without_digit} | [redacted]:[redacted] 終"),
        );
        assert_eq!(redact_long_secret_runs(""), "");
    }

    #[test]
    fn startup_diagnostic_loses_colour_but_preserves_unicode_and_message() {
        assert_eq!(strip_ansi_csi("\x1b[31mGGUF: Țară 日本語\x1b[0m"), "GGUF: Țară 日本語");
        assert_eq!(strip_ansi_csi("plain startup refusal"), "plain startup refusal");
        assert_eq!(strip_ansi_csi("before\x1b[38;5;196mafter"), "beforeafter");
    }
}
