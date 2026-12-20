//! `codevalancheAgentRunStepOutput.ts`: bounded output and environment values.
use super::js::{self, LT, WS};
use super::text::{self, RootPattern};
use super::LIMITS;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

/// Word characters of an `iu` pattern: ASCII plus the two characters that
/// case-fold into it (`ſ`, the Kelvin sign).
const W: &str = r"A-Za-z0-9_\x{17F}\x{212A}";

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap()
}
static DUMP: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r#"(?i)^(?:env|printenv(?:[{WS}]+[^{WS}]+)?|set|export(?:[{WS}]+-p)?|declare[{WS}]+-x|(?:get-childitem|gci|dir|ls|get-item|gi)[{WS}]+(?:-path[{WS}]+)?['"]?env:[^{LT}]*|\$env:[a-z_][a-z0-9_]*|\[environment\]::getenvironmentvariables?\([^{LT}]*)$"#
    ))
});
/// `ENVIRONMENT_READ_PATTERN`, its `\b`s spelled out (a test, so consuming the
/// neighbouring character changes nothing).
static READ: LazyLock<Regex> = LazyLock::new(|| {
    let x = r"(?:\$env:|\$\{?[a-z_][a-z0-9_]*|%[a-z_][a-z0-9_]*%)";
    re(&format!(
        r"(?i)^(?:echo|write-output|write-host|printf|print)(?:{x}|[^{W}{LT}][^{LT}]*{x})|process\.env(?:$|[^{W}])|os\.environ(?:$|[^{W}])|(?:^|[^{W}])getenv[{WS}]*\(|\[environment\]::getenvironmentvariable"
    ))
});
static SEARCHES: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"(?i)^(?:(?:grep|egrep|fgrep|rg|ag|ack|findstr|select-string|sls)(?:$|[^{W}])|git[{WS}]+grep(?:$|[^{W}]))"
    ))
});
static SPLIT: LazyLock<Regex> = LazyLock::new(|| re(r"&&|\|\||;|\|"));
static ENV_FILE_BASE: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"(?i)^\.env(?:\.[^{LT}]*)?$")));
static ENV_FILE_SUFFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.env$"));

/// `ENVIRONMENT_FILE_PATTERN.test(text)`:
/// `(?:^|[\s'"=\\/])\.env(?:\.[\w.-]+)?(?=$|[\s'"`;|&)])` (iu).
fn environment_file(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '\u{17f}' || c == '\u{212a}';
    let ahead = |i: usize| i >= chars.len() || matches!(chars[i], '\'' | '"' | '`' | ';' | '|' | '&' | ')') || js::is_ws(chars[i]);
    let fold = |c: char, l: char| c.to_lowercase().eq(l.to_lowercase());
    for start in 0..chars.len() {
        let dot = if start == 0 && chars[0] == '.' {
            0
        } else if matches!(chars[start], '\'' | '"' | '=' | '\\' | '/') || js::is_ws(chars[start]) {
            start + 1
        } else {
            continue;
        };
        for d in [dot] {
            if d + 4 > chars.len() || chars[d] != '.' || !fold(chars[d + 1], 'e') || !fold(chars[d + 2], 'n') || !fold(chars[d + 3], 'v') {
                continue;
            }
            let end = d + 4;
            if end < chars.len() && chars[end] == '.' {
                let mut k = end + 1;
                let mut ends = vec![];
                while k < chars.len() && (word(chars[k]) || chars[k] == '.' || chars[k] == '-') {
                    k += 1;
                    ends.push(k);
                }
                if ends.iter().rev().any(|e| ahead(*e)) {
                    return true;
                }
            }
            if ahead(end) {
                return true;
            }
        }
    }
    false
}

/// `isEnvironmentValueCommand`.
pub(crate) fn environment_value_command(command: &str) -> bool {
    let text = js::trim(command);
    if text.is_empty() {
        return false;
    }
    if environment_file(text) {
        return true;
    }
    SPLIT.split(text).map(js::trim).any(|part| {
        let searches = SEARCHES.is_match(part);
        DUMP.is_match(part) || (!searches && READ.is_match(part))
    })
}
/// `isEnvironmentFilePath`.
pub(crate) fn environment_file_path(path: &str) -> bool {
    let base = js::trim(path).rsplit(['\\', '/']).next().unwrap_or("");
    ENV_FILE_BASE.is_match(base) || ENV_FILE_SUFFIX.is_match(base)
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Mode {
    Tail,
    Head,
}
pub(crate) fn mode_for(kind: &str) -> Mode {
    if kind == "file_edit" || kind == "file_read" {
        Mode::Head
    } else {
        Mode::Tail
    }
}
#[derive(Clone, Debug)]
pub(crate) struct OutputBuffer {
    pub mode: Mode,
    pub lines: Vec<String>,
    pub partial: String,
    pub partial_overflow: bool,
    pub pending_cr: bool,
    pub omitted: usize,
}
impl OutputBuffer {
    pub(crate) fn new(mode: Mode) -> Self {
        Self {
            mode,
            lines: vec![],
            partial: String::new(),
            partial_overflow: false,
            pending_cr: false,
            omitted: 0,
        }
    }
    /// `appendOutputText`.
    pub(crate) fn append(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut chunk = text.to_string();
        if self.pending_cr {
            self.pending_cr = false;
            if !chunk.starts_with('\n') {
                self.partial.clear();
            }
        }
        if self.mode == Mode::Head && self.lines.len() >= LIMITS.output_lines {
            self.omitted += chunk.matches('\n').count();
            return;
        }
        let keep = (LIMITS.output_lines + 2) * (LIMITS.line_chars + 2);
        if self.mode == Mode::Tail && js::ulen(&chunk) > keep * 2 {
            let u = js::to_units(&chunk);
            let from = u.len() - keep;
            if let Some(cut) = u[..=from].iter().rposition(|c| *c == b'\n' as u16) {
                if cut > 0 {
                    self.omitted += u[..=cut].iter().filter(|c| **c == b'\n' as u16).count() + self.lines.len();
                    self.lines.clear();
                    self.partial.clear();
                    self.partial_overflow = false;
                    chunk = js::from_units(&u[cut + 1..]);
                }
            }
        }
        let segments: Vec<&str> = chunk.split('\n').collect();
        let last = segments.len() - 1;
        for (index, segment) in segments.into_iter().enumerate() {
            if index > 0 {
                self.commit();
            }
            let mut segment = segment;
            if let Some(s) = segment.strip_suffix('\r') {
                if index == last {
                    self.pending_cr = true;
                }
                segment = s;
            }
            if let Some(cr) = segment.rfind('\r') {
                self.partial.clear();
                self.partial_overflow = false;
                segment = &segment[cr + 1..];
            }
            self.append_partial(segment);
        }
    }
    fn append_partial(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let room = (LIMITS.line_chars * 2) as isize - js::ulen(&self.partial) as isize;
        if room <= 0 {
            self.partial_overflow = true;
            return;
        }
        if js::ulen(text) as isize > room {
            self.partial_overflow = true;
        }
        self.partial.push_str(&js::uprefix(text, room as usize));
    }
    fn commit(&mut self) {
        let line = finish_line(&self.partial, self.partial_overflow);
        self.partial.clear();
        self.partial_overflow = false;
        if self.mode == Mode::Head {
            if self.lines.len() < LIMITS.output_lines {
                self.lines.push(line)
            } else {
                self.omitted += 1
            }
            return;
        }
        self.lines.push(line);
        if self.lines.len() > LIMITS.output_lines {
            self.lines.remove(0);
            self.omitted += 1;
        }
    }
    /// `presentOutput`: `{lines, omittedLineCount, omitted}` or null.
    pub(crate) fn present(&self, root: Option<&RootPattern>) -> Option<Value> {
        let mut lines = self.lines.clone();
        let mut omitted = self.omitted;
        if !self.partial.is_empty() {
            let partial = finish_line(&self.partial, self.partial_overflow);
            if self.mode == Mode::Tail {
                lines.push(partial);
                if lines.len() > LIMITS.output_lines {
                    lines.remove(0);
                    omitted += 1;
                }
            } else if lines.len() < LIMITS.output_lines {
                lines.push(partial);
            } else {
                omitted += 1;
            }
        }
        while lines.last().is_some_and(|l| js::trim(l).is_empty()) {
            lines.pop();
        }
        while lines.first().is_some_and(|l| js::trim(l).is_empty()) {
            lines.remove(0);
        }
        if lines.is_empty() {
            return None;
        }
        let lines: Vec<String> = lines
            .iter()
            .map(|l| text::redact(&text::strip_root(l, root)))
            .collect();
        Some(json!({
            "lines": lines,
            "omittedLineCount": omitted,
            "omitted": if self.mode == Mode::Tail { "before" } else { "after" },
        }))
    }
    pub(crate) fn has_text(&self) -> bool {
        !self.lines.is_empty() || !self.partial.is_empty()
    }
}
fn finish_line(text: &str, overflow: bool) -> String {
    let clean = text::strip_control(&text::strip_ansi(text));
    if js::ulen(&clean) > LIMITS.line_chars || overflow {
        format!("{}…", js::trim_end(&js::uprefix(&clean, LIMITS.line_chars)))
    } else {
        clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn environment() {
        assert!(environment_value_command("env"));
        assert!(environment_value_command("cat .env"));
        assert!(environment_value_command("echo $HOME"));
        assert!(!environment_value_command("grep -r process.env src"));
        assert!(!environment_value_command("npm install"));
        assert!(environment_value_command("cat .env.local"));
        assert!(!environment_value_command("cat .environment"));
        assert!(environment_file_path("C:/p/.env.local"));
    }
}
