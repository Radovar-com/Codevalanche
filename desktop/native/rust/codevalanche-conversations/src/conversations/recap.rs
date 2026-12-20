//! The one line under a task's title, extracted locally from the final reply.
use regex::Regex;
use std::sync::OnceLock;

/// The longest recap kept, in code points (the summary schema allows 160).
pub const REPLY_RECAP_MAX: usize = 140;

fn inline_patterns() -> &'static [(Regex, &'static str); 6] {
    static P: OnceLock<[(Regex, &'static str); 6]> = OnceLock::new();
    P.get_or_init(|| {
        [
            (Regex::new(r"!\[([^\]]*)\]\([^)]*\)").unwrap(), "$1"),
            (Regex::new(r"\[([^\]]+)\]\([^)]*\)").unwrap(), "$1"),
            (Regex::new(r"</?[A-Za-z][^<>]*>").unwrap(), ""),
            (Regex::new(r"(\*\*|__|~~)").unwrap(), ""),
            (Regex::new(r"(^|[\s(])[*_]([^\s*_][^*_]*?)[*_]").unwrap(), "$1$2"),
            (Regex::new(r"`+").unwrap(), ""),
        ]
    })
}

fn clean(line: &str) -> String {
    let mut text = line.to_string();
    for (pattern, with) in inline_patterns() {
        text = pattern.replace_all(&text, *with).into_owned();
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// "- item", "* item", "1. item", "2) item", "> quote", "[ ] task" lose their marker.
fn strip_marker(line: &str) -> (&str, bool) {
    static P: OnceLock<Regex> = OnceLock::new();
    let p = P.get_or_init(|| {
        Regex::new(r"^(?:>\s*)*(?:(?:[-*+•]|\d{1,3}[.)])\s+)?(?:\[[ xX]\]\s+)?").unwrap()
    });
    let end = p.find(line).map_or(0, |m| m.end());
    (&line[end..], end > 0 && !line.starts_with('>'))
}

fn cap(text: &str) -> String {
    if text.chars().count() <= REPLY_RECAP_MAX {
        return text.to_string();
    }
    let cut: String = text.chars().take(REPLY_RECAP_MAX - 1).collect();
    let at_word = match cut.rfind(char::is_whitespace) {
        Some(i) if cut[..i].chars().count() > REPLY_RECAP_MAX / 2 => &cut[..i],
        _ => cut.as_str(),
    };
    let trimmed = at_word.trim_end_matches(|c: char| c.is_whitespace() || ",;:-–—(".contains(c));
    format!("{trimmed}…")
}

/// Maintainer, 14 Nov 2026: a task card read "Status line for the task list: …".
/// A reply can repeat a label such as "one status line for a task list".
/// That echo goes and what follows
/// it stays; a label alone on its line (it ends in a colon, in any language)
/// is skipped and the recap is the next line.
fn strip_echoed_label(line: &str) -> &str {
    static P: OnceLock<Regex> = OnceLock::new();
    let p = P.get_or_init(|| {
        Regex::new(r"(?i)^(?:here is |here's )?(?:the |a |one )?(?:status line|status|summary|recap)(?: for (?:the |a )?task list)?\s*(?::|\s[-\u{2013}\u{2014}])\s*").unwrap()
    });
    let rest = p.find(line).map_or(line, |m| &line[m.end()..]);
    let bare = rest.trim_end();
    if bare.ends_with(':') && !bare[..bare.len() - 1].contains([':', '.', ';', ',']) && bare.split_whitespace().count() <= 8 {
        return "";
    }
    rest
}

/// Prefer readable prose or a heading, with the first code line as a fallback
/// for a code-only reply. The existing limit and punctuation rules still apply.
pub fn reply_recap(raw: &str) -> Option<String> {
    let quotes = |c: char| c.is_whitespace() || "\"'`\u{201c}\u{201d}\u{201e}\u{00ab}\u{00bb}\u{300c}\u{300d}".contains(c);
    let mut fence = None;
    let mut code = None;
    for line in raw.lines().map(str::trim) {
        let delimiter = line.chars().next().filter(|c| matches!(c, '`' | '~'));
        let width = delimiter.map_or(0, |c| line.chars().take_while(|ch| *ch == c).count());
        if let Some((kind, minimum)) = fence {
            if delimiter == Some(kind) && width >= minimum && line[width..].trim().is_empty() {
                fence = None;
            } else if code.is_none() && line.chars().any(char::is_alphanumeric) {
                let signature = line.trim_end_matches(['{', ';']).trim_end();
                code = Some(cap(signature));
            }
            continue;
        }
        if width >= 3 {
            fence = delimiter.map(|kind| (kind, width));
            continue;
        }
        let cleaned = clean(strip_marker(line.trim_start_matches('#').trim()).0);
        let text = strip_echoed_label(&cleaned)
            .trim_matches(quotes)
            .trim_end_matches(['.', '\u{3002}'])
            .trim_matches(quotes);
        if text.chars().any(char::is_alphanumeric) {
            return Some(cap(text));
        }
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_becomes_one_clean_line() {
        assert_eq!(reply_recap("\"Testele trec; lansarea 1.1.36 e gata.\"\n").as_deref(), Some("Testele trec; lansarea 1.1.36 e gata"));
        assert_eq!(reply_recap("\n\n- **Export fixed** on Safari\nmore").as_deref(), Some("Export fixed on Safari"));
        assert_eq!(reply_recap("# 5 agents ready, waiting for the launcher").as_deref(), Some("5 agents ready, waiting for the launcher"));
        assert_eq!(reply_recap("\u{300c}\u{30c6}\u{30b9}\u{30c8}\u{5b8c}\u{4e86}\u{3002}\u{300d}").as_deref(), Some("\u{30c6}\u{30b9}\u{30c8}\u{5b8c}\u{4e86}"));
        let long = reply_recap(&"word ".repeat(80)).unwrap();
        assert!(long.chars().count() <= REPLY_RECAP_MAX && long.ends_with('\u{2026}'));
    }

    #[test]
    fn a_long_reply_prefers_prose_and_a_code_only_reply_gets_a_label() {
        let code = format!("```rust\nfn refresh_index() {{\n{}}}\n```", "    refresh_page();\n".repeat(150));
        assert!(code.len() > 2_000);
        let markdown = format!("{code}\n\n## **Indexul este gata**\n\n{}", "Am verificat rezultatul.\n".repeat(100));
        assert_eq!(reply_recap(&markdown).as_deref(), Some("Indexul este gata"));
        assert_eq!(reply_recap(&code).as_deref(), Some("fn refresh_index()"));
    }

    #[test]
    fn an_echoed_instruction_label_never_reaches_the_task_card() {
        // The leaked card (Maintainer, 14 Nov 2026), and the other ways a model repeats the label.
        assert_eq!(reply_recap("Status line for the task list: DONE-A, BANANA written").as_deref(), Some("DONE-A, BANANA written"));
        assert_eq!(reply_recap("Status line for the task list:\nLogin fixed, tests pass").as_deref(), Some("Login fixed, tests pass"));
        assert_eq!(reply_recap("**Status line:** Export fixed on Safari.").as_deref(), Some("Export fixed on Safari"));
        assert_eq!(reply_recap("Summary - 3 of 4 tests pass").as_deref(), Some("3 of 4 tests pass"));
        assert_eq!(reply_recap("Rezumat:\nTestele trec").as_deref(), Some("Testele trec"));
        assert_eq!(reply_recap("Status line for the task list:"), None, "a bare label keeps the old recap");
        // A real recap that merely has a colon, or starts like a label word, stays as it is.
        assert_eq!(reply_recap("Build ready: waiting for the owner").as_deref(), Some("Build ready: waiting for the owner"));
        assert_eq!(reply_recap("Statusbar fixed on macOS").as_deref(), Some("Statusbar fixed on macOS"));
        assert_eq!(reply_recap("Summary page loads again").as_deref(), Some("Summary page loads again"));
    }

    #[test]
    fn an_empty_or_punctuation_only_answer_keeps_the_old_recap() {
        assert_eq!(reply_recap(""), None);
        assert_eq!(reply_recap("  \n ``` \n\"\"\n..."), None);
    }
}
