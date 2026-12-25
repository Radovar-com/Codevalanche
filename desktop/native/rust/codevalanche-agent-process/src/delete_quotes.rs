//! Text that is not only text, for [`crate::delete_blocks`]: the commands a
//! double-quoted string or an open heredoc runs (`$( )`, and backticks in
//! Bash), where a heredoc ends, and where `<<` shifts a number.

/// Strings inside commands inside strings. Beyond it the rest is one command.
const DEEPEST: usize = 24;
const LONGEST_NUMBER: usize = 4096;

/// What a double-quoted string starting at `from` runs, and where it closes.
pub(crate) fn runs_in_string(text: &[char], from: usize, bash: bool) -> (Vec<String>, usize) {
    let mut found = Vec::new();
    let end = read(text, from, Some('"'), bash, 0, Some(&mut found));
    (found, end)
}

/// What the text of a heredoc with a bare tag runs. Only Bash has heredocs.
pub(crate) fn runs_in_heredoc(text: &[char]) -> Vec<String> {
    let mut found = Vec::new();
    read(text, 0, None, true, 0, Some(&mut found));
    found
}

fn read(text: &[char], from: usize, close: Option<char>, bash: bool, depth: usize, mut found: Option<&mut Vec<String>>) -> usize {
    let mut keep = |script: &[char]| if let Some(found) = found.as_mut() {
        found.push(script.iter().collect());
    };
    let mut at = from;
    while at < text.len() {
        match text[at] {
            c if Some(c) == close => return at,
            '\\' if bash => at += 1,
            '`' if !bash => at += 1,
            '`' => {
                let end = backtick(text, at + 1);
                keep(&text[at + 1..end]);
                at = end;
            }
            '$' if text.get(at + 1) == Some(&'(') => {
                let end = command(text, at + 2, bash, depth + 1);
                keep(&text[at + 2..end]);
                at = end;
            }
            _ => {}
        }
        at += 1;
    }
    text.len()
}

fn backtick(text: &[char], from: usize) -> usize {
    let mut at = from;
    while at < text.len() && text[at] != '`' {
        at += 1 + usize::from(text[at] == '\\');
    }
    at.min(text.len())
}

/// Where the `)` of a `$(` stands. The text to the end when it is not certain.
fn command(text: &[char], from: usize, bash: bool, depth: usize) -> usize {
    if depth > DEEPEST {
        return text.len();
    }
    let (mut at, mut open, mut shifts) = (from, 0usize, 0usize);
    let between = |c: Option<&char>| c.is_none_or(|c| c.is_whitespace() || matches!(c, ';' | '|' | '&' | '('));
    while at < text.len() {
        match text[at] {
            '\\' if bash => at += 1,
            '`' if !bash => at += 1,
            '\'' => at += text[at + 1..].iter().position(|&c| c == '\'').map_or(text.len() - at, |len| len + 1),
            '"' => at = read(text, at + 1, Some('"'), bash, depth, None),
            '#' if at > from && text[at - 1].is_whitespace() => at += text[at..].iter().position(|&c| c == '\n').unwrap_or(0),
            '<' if at >= shifts && text.get(at + 1) == Some(&'<') && text.get(at + 2) != Some(&'<') => {
                let tag = Tag::read(text, at + 2);
                if let Some((_, end)) = tag.text(text, line_end(text, tag.after)) {
                    // Nothing on the rest of the tag's line is weighed: a `)`
                    // there would end the command before its own text.
                    at = end;
                    continue;
                }
                at += 1;
            }
            '<' if text.get(at + 1) == Some(&'<') => at += 1,
            '(' => {
                shifts = shifts.max(arithmetic(text, at));
                open += 1;
            }
            ')' if open == 0 => return at,
            ')' => open -= 1,
            // The `)` after a pattern opens nothing.
            'c' if text[at..].starts_with(&['c', 'a', 's', 'e']) && between(text.get(at + 4)) && (at == from || between(text.get(at - 1))) => return text.len(),
            _ => {}
        }
        at += 1;
    }
    text.len()
}

/// Where `((` at `at` closes with `))`: before it `<<` shifts a number. 0
/// when it is not arithmetic.
pub(crate) fn arithmetic(text: &[char], at: usize) -> usize {
    if text.get(at + 1) != Some(&'(') {
        return 0;
    }
    let mut open = 0usize;
    for (end, c) in text.iter().enumerate().skip(at).take(LONGEST_NUMBER) {
        match c {
            '(' => open += 1,
            ')' if open == 2 && text.get(end + 1) == Some(&')') => return end,
            ')' if open <= 2 => return 0,
            ')' => open -= 1,
            _ => {}
        }
    }
    0
}

pub(crate) fn line_end(text: &[char], from: usize) -> usize {
    text.iter().skip(from).position(|&c| c == '\n').map_or(text.len(), |len| from + len)
}

/// The word after `<<`.
pub(crate) struct Tag {
    word: String,
    /// Nothing in a quoted heredoc runs.
    pub quoted: bool,
    pub after: usize,
}

impl Tag {
    /// `from` is the place after `<<`.
    pub(crate) fn read(text: &[char], from: usize) -> Self {
        let mut at = from + usize::from(text.get(from) == Some(&'-'));
        at += text.iter().skip(at).take_while(|c| **c == ' ').count();
        let (mut word, mut quoted, mut open) = (String::new(), false, None);
        while let Some(&c) = text.get(at) {
            match c {
                '\n' => break,
                c if open == Some(c) => open = None,
                c if open.is_some() => word.push(c),
                '\'' | '"' => (open, quoted) = (Some(c), true),
                '\\' => quoted = true,
                c if c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '<' | '>') => break,
                c => word.push(c),
            }
            at += 1;
        }
        Self { word, quoted, after: at }
    }

    /// The text of the heredoc that starts after the line ending at `line`, as
    /// the place it begins and the one after its closing tag. `None` when no
    /// line closes it: then it may be no heredoc at all, and it is read on.
    pub(crate) fn text(&self, text: &[char], line: usize) -> Option<(usize, usize)> {
        let begins = line + 1;
        let mut line = begins;
        while !self.word.is_empty() && line < text.len() {
            let end = line_end(text, line);
            if text[line..end].iter().collect::<String>().trim() == self.word {
                return Some((begins, end));
            }
            line = end + 1;
        }
        None
    }
}

/// The length of a string that `quote` opened. A backtick escapes a quote in
/// PowerShell; in Bash it closes the command another one opened.
pub(crate) fn quoted(text: &[char], quote: char, escapes: bool) -> usize {
    let mut backticks = 0;
    let mut at = 0;
    while at < text.len() && text[at] != quote {
        let escape = quote == '"' && match text[at] {
            '`' => { backticks += 1; backticks % 2 == 1 }
            '\\' => escapes,
            _ => false,
        };
        let skips = escape && text.get(at + 1).is_some_and(|&next| next == quote || (next == '\\' && text[at] == '\\'));
        backticks += usize::from(skips && text[at] == '`');
        at += 1 + usize::from(skips);
    }
    at.min(text.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runs(text: &str, bash: bool) -> (Vec<String>, String) {
        let text: Vec<char> = text.chars().collect();
        let (found, end) = runs_in_string(&text, 0, bash);
        (found, text[end..].iter().collect())
    }

    #[test]
    fn only_what_a_string_runs_is_a_command() {
        for (text, bash, scripts, rest) in [
            ("a $(rm x) b\" c", true, vec!["rm x"], "\" c"),
            ("$(rm \"x y\")\" c", true, vec!["rm \"x y\""], "\" c"),
            ("$(echo ')' ; rm x)\"", true, vec!["echo ')' ; rm x"], "\""),
            ("$(echo \"$(rm x)\")\"", true, vec!["echo \"$(rm x)\""], "\""),
            ("`rm x` \\`rm y\\`\"", true, vec!["rm x"], "\""),
            ("`rm x` `\"\"", false, vec![], "\""),
            ("\\$(rm x)\"", true, vec![], "\""),
            ("`$(rm x)\"", false, vec![], "\""),
            ("$((1<<3)) $(rm x)\"", true, vec!["(1<<3)", "rm x"], "\""),
            ("$(cat <<'E'\nit's :)\nE\n) $(rm x)\"", true, vec!["cat <<'E'\nit's :)\nE\n", "rm x"], "\""),
            ("$(case a in a) rm x;; esac)\"", true, vec!["case a in a) rm x;; esac)\""], ""),
        ] {
            assert_eq!(runs(text, bash), (scripts.into_iter().map(str::to_owned).collect(), rest.to_owned()), "{text}");
        }
    }

    #[test]
    fn deep_nesting_ends() {
        for text in ["\"$(".repeat(20_000), "(".repeat(20_000), "$(cat <<E\n".repeat(2_000)] {
            runs(&text, true);
            runs(&text, false);
        }
    }
}
