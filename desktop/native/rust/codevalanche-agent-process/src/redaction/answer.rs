//! The agent's kept answer: `diagnostic`, except that an assignment whose value
//! is plainly code stays as the person watched it being written. What could be a
//! key either way is masked.
use super::{diagnostic, diagnostic_fragments, is_assignment_literal, json_container_end, Rules, STANDARD};
use regex::Regex;
use std::sync::LazyLock;

pub fn answer(value: &str) -> String {
    let kept = if serde_json::from_str::<serde_json::Value>(value).is_ok() {
        diagnostic(value)
    } else {
        diagnostic_fragments(value, Rules { keep_code: true, ..STANDARD })
    };
    journal_forms(kept)
}

/// The forms the journal masks as it writes, `name` then the value. It looks at
/// one event at a time, so an answer sent in chunks has to be masked before it.
static JOURNAL: LazyLock<Option<[Regex; 6]>> = LazyLock::new(|| {
    Some([
        Regex::new(r"()(?-u:\b)eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}").ok()?,
        Regex::new(r"(?i)((?-u:\b)bearer\s+)[A-Za-z0-9._~+/-]{16,}=*").ok()?,
        Regex::new(r#"(?i)("(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)"\s*:\s*")(?:[^"\\\n]|\\[^\n])+"#).ok()?,
        Regex::new(r#"(?i)([A-Za-z0-9_.-]*(?:password|passwd|passphrase)[ \t]*=[ \t]*)[^\s"'`\\&;,<>()\[\]{}]{3,}"#).ok()?,
        Regex::new(r#"(?i)((?-u:\b)[a-z][a-z0-9+.-]{1,20}://[^\s/:@"]+:)[^\s/@"]{3,}@"#).ok()?,
        // `"A=1\nSECRET=value"`: a line break written in code hides where the name starts.
        Regex::new(&format!("{LINE_NAME}{LINE_VALUE}+")).ok()?,
    ])
});
pub(super) const LINE_NAME: &str = r#"(?i)(\\[nrt](?:export[ \t]+)?(?:API_KEY|TOKEN|SECRET)[ \t]*=[ \t]*(?:\\["']|["'])?)"#;
pub(super) const LINE_VALUE: &str = r#"[^\s"'`\\;,]"#;

/// What may follow such a name and hold no key: a placeholder, `None`, dots,
/// `settings.SECRET`, `getToken(a, b)`.
/// With spaces or plain quotes the text is more often code, so only a value
/// with a digit is taken for a key there.
fn line_holds_no_key(label: &str, value: &str) -> bool {
    let loose = label[2..].contains(char::is_whitespace) && !label[2..].to_ascii_lowercase().starts_with("export")
        || label.ends_with(['"', '\'']) && !label.ends_with("\\\"") && !label.ends_with("\\'");
    let called = value.split_once('(').is_some_and(|(name, _)| !value.bytes().any(|byte| byte.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphabetic() || "_$.".contains(c))
        && (name.contains(['_', '.']) || name.chars().skip(1).any(char::is_uppercase) && name.starts_with(char::is_lowercase)));
    called || value.contains('.') && !is_assignment_literal(value) || value.contains("REDACTED")
        || names_a_variable(value) || value.starts_with(['{', '<', '%', '$', '(', '[']) || !value.contains(char::is_alphanumeric)
        || ["None", "null", "nil", "undefined", "NULL"].contains(&value)
        || loose && !(value.starts_with(char::is_alphanumeric) && value.bytes().any(|byte| byte.is_ascii_digit()))
}

/// The latest place, up to `end`, where a text can be cut without parting a
/// value from its name: past the cut, nothing would say what the rest is.
pub(super) fn whole_values(text: &str, mut end: usize) -> usize {
    let Some(forms) = JOURNAL.as_ref() else { return end };
    while let Some(name) = forms.iter().flat_map(|form| form.captures_iter(text)).find_map(|found| {
        let (whole, name) = (found.get(0)?, found.get(1)?);
        (name.end() < end && end < whole.end()).then_some(name.end())
    }) {
        end = name;
    }
    end
}

pub(super) fn journal_forms(text: String) -> String {
    journal_forms_from(text, 0)
}
/// `journal_forms` for the part of `text` after `from`; what stands before it
/// was shown already and only says what the values are.
pub(super) fn journal_forms_from(text: String, from: usize) -> String {
    let Some(forms) = JOURNAL.as_ref() else { return "[REDACTED]".into() };
    let mut text = forms.iter().enumerate().fold(text, |text, (form, pattern)| {
        if !pattern.is_match(&text) {
            return text;
        }
        pattern.replace_all(&text, |found: &regex::Captures<'_>| {
            let (whole, label) = (&found[0], &found[1]);
            let end = if form == 4 { "@" } else { "" };
            let value = &whole[label.len()..whole.len() - end.len()];
            let start = found.get(0).map_or(0, |found| found.start());
            // `TOKEN=key&password=[REDACTED]`: what was hidden behind the key says nothing of it.
            let value = if form == 5 && value.contains("[REDACTED") { value.split('&').next().unwrap_or(value) } else { value };
            let kept = start + label.len() < from || value.contains("[REDACTED") || match form {
                1 => !value.bytes().any(|byte| byte.is_ascii_digit()),
                3 => is_code(&text[..start], label, &text[start + label.len()..]),
                4 => names_a_variable(value),
                5 => line_holds_no_key(label, value),
                _ => false,
            };
            if kept { whole.to_owned() } else { format!("{label}[REDACTED]{end}") }
        }).into_owned()
    });
    text.split_off(from)
}

const QUOTES: [&str; 5] = ["\\\"", "\\'", "\"", "'", "`"];
pub(super) fn quote_at(rest: &str) -> Option<&'static str> {
    QUOTES.into_iter().find(|quote| rest.starts_with(quote))
}

/// Where the quoted text ends, its closing quote included.
fn close_at(text: &str, quote: &str) -> Option<usize> {
    let mut at = 0;
    while at < text.len() {
        if text[at..].starts_with(quote) {
            return Some(at + quote.len());
        }
        let mut chars = text[at..].chars();
        if chars.next() == Some('\\') {
            chars.next();
        }
        at = text.len() - chars.as_str().len();
    }
    None
}

/// How far a value after an opening quote may reach, and whether the next line
/// still decides it. A quote left open hides the line after its own too, then
/// the lines of one word: a key has no spaces, the text after a stray quote does.
pub(super) fn quoted_end(rest: &str, quote: &str) -> (usize, bool) {
    let close = close_at(&rest[quote.len()..], quote).map(|at| at + quote.len());
    let (mut at, mut end) = (0, 0);
    for (number, piece) in rest.split_inclusive('\n').enumerate() {
        let line = piece.trim_end_matches(['\r', '\n']);
        let closes = close.filter(|close| *close <= at + line.len());
        let value = &rest[at..closes.unwrap_or(at + line.len())];
        let glued = closes.is_some_and(|close| rest[close..].starts_with(char::is_alphanumeric));
        if number > 0 && closes.is_none() && !value.contains(char::is_alphanumeric)
            || number > 1 && (glued || value.contains(char::is_whitespace))
        {
            return (end, false);
        }
        end = at + line.len();
        if closes.is_some() || number == 0 && line[quote.len()..].starts_with([' ', '\t']) {
            return (end, false);
        }
        at += piece.len();
    }
    (end, true)
}

/// The same for the value of a JSON name, quotes included: one on several lines
/// is no JSON, so past its first line it is a value only without spaces.
pub(super) fn field_end(value: &str) -> usize {
    let line = value.find(['\r', '\n']).unwrap_or(value.len());
    if value[line..].trim_start().contains([' ', '\t']) { line } else { value.len() }
}

/// How far a mask may reach: the end of the value's line, unless the value
/// itself goes on (a private key, a closed quote, JSON, a `\` at the line end).
pub(super) fn value_end(rest: &str) -> usize {
    let line = rest.find(['\r', '\n']).unwrap_or(rest.len());
    let first = rest[..line].to_ascii_uppercase();
    if first.contains("-----BEGIN ") && first.contains("PRIVATE KEY") {
        let end = rest.to_ascii_uppercase().find("-----END ").map(|at| at + rest[at..].find(['\r', '\n']).unwrap_or(rest.len() - at));
        return end.unwrap_or(rest.len());
    }
    if let Some(quote) = quote_at(rest) {
        return quoted_end(rest, quote).0;
    }
    if let Some(end) = rest.starts_with(['{', '[']).then(|| json_container_end(rest, 0)).flatten() {
        return end.max(line);
    }
    let mut end = 0;
    for piece in rest.split_inclusive('\n') {
        end += piece.trim_end_matches(['\r', '\n']).len();
        if !piece.trim_end_matches(['\r', '\n']).ends_with('\\') || !piece.ends_with('\n') {
            break;
        }
        end += piece.len() - piece.trim_end_matches(['\r', '\n']).len();
    }
    end
}

/// `Authorization: Bearer` closing a line, and the next line's first word.
pub(super) fn next_line_word(found: &str) -> bool {
    let word = found.rsplit(char::is_whitespace).next().unwrap_or(found);
    found.contains('\n') && word.len() < 16 && !word.contains(|c: char| c.is_ascii_digit())
}

/// `password=""`: the size of what shows that nothing is between the quotes and
/// nothing is glued to them; `Some(None)` when the text so far ends there.
fn empty_quotes(line: &str, quote: &str) -> Option<Option<usize>> {
    let after = line[quote.len()..].strip_prefix(quote)?;
    match after.chars().next() {
        Some(c) if c.is_alphanumeric() || "\"'`\\$_-+/=.~!@#%^&*[{(".contains(c) => None,
        next => Some(next.map(|c| 2 * quote.len() + c.len_utf8())),
    }
}

/// For a shell `PASSWORD=""key` is `key`: the end of a quoted value, moved past
/// the word that is glued to its closing quote.
pub(super) fn glued_end(text: &str, value: usize, end: usize) -> usize {
    let Some(quote) = quote_at(&text[value..]) else { return end };
    let empty = end == value + 2 * quote.len();
    let glued = end > value + quote.len() && text[..end].ends_with(quote)
        && text[end..].starts_with(|c: char| c.is_alphanumeric() || empty && matches!(c, '"' | '\'' | '`'));
    if glued { text[end..].find(char::is_whitespace).map_or(text.len(), |size| end + size) } else { end }
}

/// The name stands without a value, as in "add `PASSWORD=` to .env": how much
/// of `rest` shows it, so that no later text changes it.
pub(super) fn no_value(before: &str, label: &str, rest: &str) -> Option<usize> {
    let line = rest.split(['\r', '\n']).next().unwrap_or(rest);
    if let Some(quote) = quote_at(rest) {
        if let Some(size) = empty_quotes(line, quote) {
            return size;
        }
        let at = after_the_name(before, rest)?;
        let next = rest[at..].chars().next().filter(|c| !matches!(c, '\r' | '\n'))?;
        return Some(at + next.len_utf8());
    }
    let first = rest.chars().next()?;
    if "”’»›…，。、；：！？）】」』》".contains(first) {
        // `PASSWORD=”key”`: the mark opens a value when a word is glued to it.
        let after = line[first.len_utf8()..].trim_start_matches(|c: char| MARKS.contains(c));
        let next = after.chars().next()?;
        return (next.is_whitespace() || next >= '\u{2E80}').then(|| line.len() - after.len() + next.len_utf8());
    }
    if let Some(tag) = line.strip_prefix("</") {
        let end = tag.find(|c: char| !c.is_ascii_alphanumeric())?;
        return (end > 0 && end <= 10 && tag[end..].starts_with('>')).then_some(end + 3);
    }
    let end = line.find(char::is_whitespace)?;
    let word = &line[..end];
    if word.chars().all(|c| ",.:;!?)]}*_".contains(c)) {
        return Some(end + 1);
    }
    if !after_a_space(label) {
        return None;
    }
    let after = line[end..].find(|c: char| !c.is_whitespace()).map(|at| end + at)?;
    let next = line[after..].chars().next()?;
    (word.len() <= 3 && !word.contains(char::is_alphanumeric) || next != '#' && sentence_word(word)).then(|| after + next.len_utf8())
}

/// What may follow a closing mark in a sentence.
const MARKS: &str = ".,;:!?)]}*_`\"'”’»›…";

const CLOSING: [char; 12] = ['.', ',', ';', ':', '!', '?', ')', ']', '}', '`', '"', '\''];

/// The quote after `NAME=` closes one that opened before the name on its line,
/// or stands just before the one that does (`"PASSWORD='"`), and no word is
/// glued to it. Where the text after it goes on, past the punctuation.
fn after_the_name(before: &str, rest: &str) -> Option<usize> {
    let quote = |c: &char| matches!(c, '`' | '"' | '\'');
    let first = rest.chars().next().filter(quote)?;
    let mut open: Vec<char> = Vec::new();
    let mut previous = ' ';
    let mut chars = before.rsplit(['\r', '\n']).next().unwrap_or(before).chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            chars.next();
        } else if quote(&c) {
            if let Some(at) = open.iter().rposition(|opened| *opened == c) {
                open.truncate(at);
            // Not the one in `don't` or `5"`, nor one before a space.
            } else if !previous.is_alphanumeric() && chars.peek().is_none_or(|next| !next.is_whitespace()) {
                open.push(c);
            }
        }
        previous = c;
    }
    let mut after = &rest[1..];
    if !open.contains(&first) {
        after = &after[after.chars().next().filter(|c| open.contains(c))?.len_utf8()..];
    }
    let next = after.trim_start_matches(CLOSING);
    // A script that writes no spaces goes on at once.
    let alone = next.chars().next().is_none_or(|c| c.is_whitespace() || c == '…' || c >= '\u{2E80}') || after.starts_with("/`");
    alone.then(|| rest.len() - if next.is_empty() || !after.starts_with("/`") { next.len() } else { after.len() })
}

fn like_a_key(line: &str) -> bool {
    let line = line.trim_end().trim_matches(CLOSING);
    line.len() >= 8 && !line.contains(char::is_whitespace) && !line.contains("://") && line.bytes().any(|byte| byte.is_ascii_digit())
}

/// `rest` ends its line and the next written line is one word like a key: the
/// quote opened a value of several lines after all.
fn next_line_is_a_key(rest: &str) -> bool {
    rest.split_once('\n').is_some_and(|(line, below)| line.trim().is_empty() && like_a_key(below.trim_start().lines().next().unwrap_or("")))
}

/// The quote after the name ends the text so far: the next line decides it.
pub(super) fn waits_for_the_next_line(before: &str, rest: &str) -> bool {
    after_the_name(before, rest).is_some_and(|at| rest[at..].trim().is_empty())
}

/// `NAME= value`: for a shell the value is empty.
fn after_a_space(label: &str) -> bool {
    let written = label.trim_end();
    written.len() < label.len() && !written.trim_end_matches('=').ends_with([' ', '\t'])
}

fn sentence_word(word: &str) -> bool {
    let word = word.trim_start_matches('(').trim_end_matches([',', '.', ':', ';', '!', '?', ')', '…']);
    !word.is_empty() && word.chars().count() <= 12 && word.chars().all(char::is_alphabetic) && !word.chars().skip(1).any(char::is_uppercase)
}

/// `no_value`, with the line known to end where the text does.
fn stands_alone(before: &str, label: &str, rest: &str) -> bool {
    if no_value(before, label, rest).is_some() {
        return true;
    }
    let line = rest.split(['\r', '\n']).next().unwrap_or(rest);
    if let Some(quote) = quote_at(rest) {
        if empty_quotes(line, quote).is_some() {
            return true;
        }
        if let Some(at) = after_the_name(before, rest) {
            return !next_line_is_a_key(&rest[at..]);
        }
        let left = &line[quote.len()..];
        return left.starts_with([' ', '\t']) && close_at(left, quote).is_none() && !left.split_whitespace().next().is_some_and(like_a_key)
            || left.is_empty() && (rest[quote.len()..].trim().is_empty() || quoted_end(rest, quote).0 == line.len());
    }
    if line == "\\" {
        return rest[1..].trim_start_matches(['\r', '\n']).chars().next().is_none_or(char::is_whitespace);
    }
    let word = line.trim_end();
    if !word.is_empty() && word.chars().all(|c| ",.:;!?)]}*_”’»›…，。、；：！？）】」』》".contains(c)) {
        return true;
    }
    // `PASSWORD= hunter` alone on its line may be a value; after words, or
    // before a full stop, it is a sentence.
    let written = |word: &str| word.chars().all(char::is_alphabetic) && !["export", "set", "setx", "env", "arg"].contains(&word.to_lowercase().as_str());
    after_a_space(label) && sentence_word(word)
        && (word.ends_with([',', '.', ':', '!', '?', ')', '…']) || before.rsplit('\n').next().unwrap_or(before).split_whitespace().any(written))
}

/// `def login(user, password=None):` gives no key, and masking it cut the line's
/// end off; `max_token=4096` counts tokens.
pub(crate) fn is_no_key(name: &str, environment: bool, value: &str) -> bool {
    let word = value.trim_end_matches([',', ')', ']', '}', ':']);
    let name = name.to_ascii_lowercase();
    let counts = name.ends_with("_token") && ["max_", "min_", "num_", "total_"].iter().any(|count| name.starts_with(count));
    !environment && ["None", "null", "nil", "undefined", "NULL"].contains(&word)
        || counts && (1..=7).contains(&word.len()) && word.bytes().all(|byte| byte.is_ascii_digit())
}

/// `label` is `name =` with its spaces; `before` and `rest` stand around it.
pub(super) fn is_code(before: &str, label: &str, rest: &str) -> bool {
    if stands_alone(before, label, rest) {
        return true;
    }
    let line = rest.split(['\r', '\n']).next().unwrap_or(rest);
    let written = label.trim_end();
    let name = written.trim_end_matches('=').trim_end();
    let spaced = name.len() + 1 < written.len() && written.len() < label.len();
    // `NAME=value` is how a shell and a .env file write a key.
    let environment = !spaced && !name.chars().any(|c| c.is_ascii_lowercase());
    if line.starts_with('>') {
        return true;
    }
    // `token == other`: a comparison, unless the value itself starts with `=`.
    if line.starts_with(['=', '~']) {
        return line.trim_start_matches(['=', '~']).starts_with([' ', '\t']);
    }
    if let Some(template) = line.strip_prefix('`') {
        return template.split('`').next().is_some_and(|body| body.contains("${"));
    }
    if line.starts_with(['"', '\'', '\\']) {
        return false;
    }
    let end = line.find(|c: char| c.is_whitespace() || matches!(c, ';' | '\'' | '"' | '`')).unwrap_or(line.len());
    let value = &line[..end];
    if value == "[REDACTED]" || names_a_variable(value) || value.starts_with("$(") {
        return true;
    }
    let closed = |open: char, close: char| value.starts_with(open) && line.contains(close);
    if closed('(', ')') || closed('{', '}') || closed('[', ']') {
        return !environment;
    }
    let word = value.trim_end_matches([',', ')', ']', '}']);
    if is_no_key(name, environment, word) {
        return true;
    }
    let fold = |text: &str| text.to_lowercase().replace(['_', '$'], "");
    // `CSRF_TOKEN=csrf_token(request)` calls what it is named after.
    if value.split_once('(').is_some_and(|(called, _)| called.contains('_') && fold(called) == fold(name)) && line.contains(')') && !line.contains(['"', '\'', '`']) {
        return true;
    }
    let called = word.find(['(', '[']).is_some_and(|at| word[..at].chars().all(|c| c.is_ascii_alphanumeric() || "_$.&".contains(c)))
        || value.ends_with("()");
    if called {
        // `os.getenv("X")` in a constant is code; `PASSWORD=abc(def)` may not be.
        let known = word.split_once('.').is_some_and(|(receiver, _)| !is_assignment_literal(&format!("{receiver}.x")));
        return known || !environment && line.contains([')', ']']);
    }
    if !is_assignment_literal(word) {
        return !word.starts_with(['(', '{', '[', '<']);
    }
    let identifier = !word.is_empty() && word.chars().all(|c| c.is_ascii_alphabetic() || "_$.".contains(c));
    let operator = line[end..].trim_start().starts_with(['?', '+', '-', '*', '/', '%', '|', '&', '=', '!', '<', '>']);
    identifier && !environment && (fold(word) == fold(name) || spaced && operator)
}

/// `$TOKEN`, `${TOKEN}`, `%TOKEN%`, `<your token>`: a name that stands for the key.
pub(super) fn names_a_variable(value: &str) -> bool {
    let value = value.rsplit(char::is_whitespace).next().unwrap_or(value).trim_end_matches([',', ')', ']']);
    let named = |text: &str| !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !text.starts_with(|c: char| c.is_ascii_digit());
    let inside = |open: &str, close: &str| value.strip_prefix(open).and_then(|text| text.strip_suffix(close));
    value.strip_prefix('$').is_some_and(named) || inside("${", "}").is_some_and(named) || inside("%", "%").is_some_and(named)
        || inside("<", ">").is_some_and(|text| text.chars().all(|c| c.is_ascii_alphabetic() || "_-".contains(c)))
}
