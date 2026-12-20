//! The existing spoken Markdown projection used by heard-prefix validation.
use super::util::*;
use crate::js_space;
fn strip_inline(raw: &str) -> String {
    let mut out = regex::Regex::new(r"!\[([^\]]*)\]\([^)]*\)")
        .unwrap()
        .replace_all(raw, "$1")
        .into_owned();
    for (pattern, replacement) in [(r"\[([^\]]*)\]\([^)]*\)", "$1"), (r"`([^`]*)`", "$1")] {
        out = regex::Regex::new(pattern)
            .unwrap()
            .replace_all(&out, replacement)
            .into_owned();
    }
    for pattern in [r"\*\*(.+?)\*\*|__(.+?)__", r"\*(.+?)\*|_(.+?)_"] {
        out = regex::Regex::new(pattern)
            .unwrap()
            .replace_all(&out, |captures: &regex::Captures<'_>| {
                captures
                    .get(1)
                    .or_else(|| captures.get(2))
                    .unwrap()
                    .as_str()
                    .to_owned()
            })
            .into_owned();
    }
    let url = regex::Regex::new(&format!(
        r"https?://[^{}]+",
        JS_WS.trim_start_matches('[').trim_end_matches(']')
    ))
    .unwrap();
    out = url
        .replace_all(&out, |captures: &regex::Captures<'_>| {
            let trailing = regex::Regex::new(r"[.,;:!?)\]]+$").unwrap();
            let punctuation = trailing
                .find(&captures[0])
                .map(|value| value.as_str())
                .unwrap_or("");
            format!("link{punctuation}")
        })
        .into_owned();
    if re(r"^\s*[-*_]{3,}\s*$").is_match(&out) {
        return String::new();
    }
    out.split(js_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
fn ends_sentence(value: &str) -> bool {
    regex::Regex::new(r#"[.!?]["'’”)}\]]*$"#)
        .unwrap()
        .is_match(value.trim_end_matches(js_space))
}
pub fn prepare_speech_text(markdown: &str, max_chars: usize) -> String {
    fn flush(paragraph: &mut Vec<String>, blocks: &mut Vec<String>) {
        if !paragraph.is_empty() {
            let value = strip_inline(&paragraph.join(" "));
            if !value.is_empty() {
                blocks.push(value);
            }
            paragraph.clear();
        }
    }
    let lines: Vec<&str> = markdown
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let mut blocks = vec![];
    let mut paragraph = vec![];
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if let Some(fence) = re(r"^\s*(`{3,}|~{3,})").captures(line) {
            flush(&mut paragraph, &mut blocks);
            let marker = fence.get(1).unwrap().as_str();
            let closing = re(&format!(
                r"^\s*{}{{{},}}\s*$",
                regex::escape(&marker[..1]),
                marker.len()
            ));
            index += 1;
            while index < lines.len() && !closing.is_match(lines[index]) {
                index += 1;
            }
            index += 1;
            blocks.push("Code block".into());
            continue;
        }
        if trimmed(line).is_empty() {
            flush(&mut paragraph, &mut blocks);
            index += 1;
            continue;
        }
        let mut special = None;
        for pattern in [
            r"^\s*#{1,6}\s+(.*)$",
            r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$",
            r"^\s*>\s?(.*)$",
        ] {
            if let Some(captures) = re(pattern).captures(line) {
                special = Some(captures.get(1).unwrap().as_str().to_owned());
                break;
            }
        }
        if let Some(value) = special {
            flush(&mut paragraph, &mut blocks);
            let value = strip_inline(&value);
            if !value.is_empty() {
                blocks.push(value);
            }
            index += 1;
            continue;
        }
        if let Some(row) = re(r"^\s*\|(.*)\|?\s*$").captures(line) {
            flush(&mut paragraph, &mut blocks);
            let body = row.get(1).unwrap().as_str();
            if !re(r"^[\s|:-]+$").is_match(body) {
                let value = strip_inline(
                    &body
                        .split('|')
                        .map(trimmed)
                        .filter(|cell| !cell.is_empty())
                        .collect::<Vec<_>>()
                        .join(" "),
                );
                if !value.is_empty() {
                    blocks.push(value);
                }
            }
            index += 1;
            continue;
        }
        paragraph.push(trimmed(line).to_owned());
        index += 1;
    }
    flush(&mut paragraph, &mut blocks);
    let mut joined = String::new();
    for block in blocks {
        if joined.is_empty() {
            joined = block;
        } else {
            joined.push_str(if ends_sentence(&joined) { " " } else { ". " });
            joined.push_str(&block);
        }
    }
    if max_chars == 0 || utf16_len(&joined) <= max_chars {
        return joined;
    }
    let window = units(&joined, max_chars);
    if let Some((at, ch)) = window
        .char_indices()
        .rev()
        .find(|(_, ch)| matches!(ch, '.' | '!' | '?'))
    {
        return trimmed(&window[..at + ch.len_utf8()]).into();
    }
    let at = window
        .rfind(' ')
        .filter(|at| *at > 0)
        .unwrap_or(window.len());
    trimmed(&window[..at]).into()
}
