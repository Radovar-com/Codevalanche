//! `createExternalAgentDiagnosticTail`: a masked stderr stream and its last 8000 UTF-16 units.
use super::diagnostic;

#[derive(Default)]
pub struct DiagnosticTail {
    pending: String,
    private_key: bool,
    /// The last 8000 UTF-16 units published so far (`createExternalAgentDiagnosticTail`'s `tail`).
    tail: String,
}
/// `String.prototype.trim`: ECMAScript white space and line terminators.
pub fn trim_ecma(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(c, '\u{9}' | '\u{B}' | '\u{C}' | ' ' | '\u{A0}' | '\u{FEFF}' | '\u{A}' | '\u{D}' | '\u{2028}' | '\u{2029}')
            || (c != '\u{85}' && c != '\u{180E}' && c.is_whitespace() && !c.is_ascii())
    })
}
/// `text.slice(-max)` in UTF-16 units; a split surrogate pair is dropped whole.
fn last_utf16(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, ch) in text.char_indices().rev() {
        units += ch.len_utf16();
        if units > max {
            return &text[at + ch.len_utf8()..];
        }
    }
    text
}
impl DiagnosticTail {
    fn keep(&mut self, safe: &str) {
        self.tail.push_str(safe);
        let start = self.tail.len() - last_utf16(&self.tail, 8000).len();
        if start > 0 {
            self.tail.drain(..start);
        }
    }
    /// `text()`: what was published plus the masked pending part, the last
    /// 8000 UTF-16 units, trimmed.
    pub fn text(&self) -> String {
        let preview = if self.private_key {
            String::new()
        } else {
            diagnostic(&self.pending)
        };
        let joined = format!("{}{preview}", self.tail);
        trim_ecma(last_utf16(&joined, 8000)).to_owned()
    }
    pub fn append(&mut self, chunk: &str) -> String {
        let out = self.append_inner(chunk);
        self.keep(&out);
        out
    }
    fn append_inner(&mut self, chunk: &str) -> String {
        self.pending.push_str(chunk);
        let mut out = String::new();
        loop {
            if self.pending.is_empty() {
                break;
            }
            let re = regex::Regex::new(if self.private_key {
                r"(?i)-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----"
            } else {
                r"(?i)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----"
            })
            .unwrap();
            if let Some(m) = re.find(&self.pending) {
                if !self.private_key {
                    out.push_str(&diagnostic(&format!(
                        "{}[REDACTED]",
                        &self.pending[..m.start()]
                    )))
                }
                self.pending = self.pending[m.end()..].into();
                self.private_key = !self.private_key;
                continue;
            }
            if self.private_key {
                let upper = self.pending.to_uppercase();
                let at = upper.rfind("-----END ");
                self.pending = at
                    .map(|at| self.pending[at..].to_owned())
                    .filter(|candidate| {
                        candidate.encode_utf16().count() <= 8000
                            && candidate
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || c == b' ' || c == b'-')
                    })
                    .unwrap_or_else(|| partial_marker(&self.pending, "-----END "));
                break;
            }
            if let Some(n) = self.pending.find('\n') {
                out.push_str(&diagnostic(&self.pending[..n + 1]));
                self.pending = self.pending[n + 1..].into();
                continue;
            }
            if self.pending.encode_utf16().count() > 8000 {
                let upper = self.pending.to_uppercase();
                let carry = upper
                    .rfind("-----BEGIN ")
                    .map(|at| self.pending[at..].to_owned())
                    .filter(|s| {
                        s.len() <= 64
                            && regex::Regex::new(r"(?i)^-----BEGIN [A-Z0-9 ]*-{0,4}$")
                                .unwrap()
                                .is_match(s)
                    })
                    .unwrap_or_else(|| partial_marker(&self.pending, "-----BEGIN "));
                out.push_str(&diagnostic(
                    &self.pending[..self.pending.len() - carry.len()],
                ));
                self.pending = carry;
            }
            break;
        }
        out
    }
    pub fn finish(&mut self) -> String {
        let text = std::mem::take(&mut self.pending);
        let safe = if self.private_key {
            String::new()
        } else {
            diagnostic(&text)
        };
        self.keep(&safe);
        safe
    }
}

fn partial_marker(text: &str, marker: &str) -> String {
    let upper = text.to_uppercase();
    for length in (1..marker.len().min(text.len() + 1)).rev() {
        if upper.ends_with(&marker[..length]) {
            return text[text.len() - length..].to_owned();
        }
    }
    String::new()
}

