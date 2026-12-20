//! A monitor's filter (`codevalancheDesktopWakeRegex.ts`): the model's
//! JavaScript regular expression (`new RegExp(source, "u")`) matched against
//! new log lines, bounded so a hostile pattern cannot stall the poll.
//!
//! Node compiles it in a worker with a 500 ms budget. Here it is
//! `fancy_regex` (backtracking, so lookaround and backreferences work as in
//! JavaScript) with a backtracking limit in place of the clock; a batch the
//! limit stops is `unavailable`, which the scheduler counts as unjudged lines,
//! exactly as Node's timeout. `\d`, `\w` and their negations are ASCII as in
//! JavaScript. A compile error's wording is the engine's, not V8's.
use super::super::peers::text::len16;
use fancy_regex::{Regex, RegexBuilder};

/// `CodevalancheWakeRegexResult` (no worker pool, so never `busy`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Matched {
    Indexes(Vec<usize>),
    Invalid,
    Unavailable,
}

const BACKTRACK_LIMIT: usize = 1_000_000;

/// JavaScript's ASCII `\d`, `\w` (and negations) in the engine's spelling.
fn translate(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    let mut chars = source.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(next) = chars.next() else {
                    out.push('\\');
                    break;
                };
                let ascii = match (next, in_class) {
                    ('d', true) => Some("0-9"),
                    ('w', true) => Some("A-Za-z0-9_"),
                    ('d', false) => Some("[0-9]"),
                    ('D', false) => Some("[^0-9]"),
                    ('w', false) => Some("[A-Za-z0-9_]"),
                    ('W', false) => Some("[^A-Za-z0-9_]"),
                    _ => None,
                };
                match ascii {
                    Some(text) => out.push_str(text),
                    None => {
                        out.push('\\');
                        out.push(next);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push(c);
                if chars.peek() == Some(&'^') {
                    out.push(chars.next().unwrap());
                }
                if chars.peek() == Some(&']') {
                    // JavaScript's `[]` / `[^]`: an empty class.
                    chars.next();
                    if out.ends_with("[^") {
                        out.pop();
                        out.push_str("\\s\\S]");
                    } else {
                        out.push_str("^\\s\\S]");
                    }
                    in_class = false;
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// `new RegExp(source, "u")`: the compiled filter or the error's message.
pub fn compile(source: &str) -> Result<Regex, String> {
    RegexBuilder::new(&translate(source))
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .map_err(|error| format!("Invalid regular expression: /{source}/u: {error}"))
}

/// `matchCodevalancheWakeMonitorLines`: the indexes of the lines the filter
/// matches; any line the engine gives up on makes the whole batch unavailable
/// (a failed batch never becomes an unfiltered one).
pub fn match_lines(source: &str, lines: &[String]) -> Matched {
    if len16(source) > 500 || lines.len() > 262_144 || lines.iter().map(|l| len16(l)).sum::<usize>() > 1024 * 1024 {
        return Matched::Unavailable;
    }
    let Ok(filter) = compile(source) else { return Matched::Invalid };
    let mut indexes = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        match filter.is_match(line) {
            Ok(true) => indexes.push(index),
            Ok(false) => {}
            Err(_) => return Matched::Unavailable,
        }
    }
    Matched::Indexes(indexes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn javascript_spellings() {
        let lines = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(match_lines(r"err\d+", &lines(&["err12", "err", "err٣"])), Matched::Indexes(vec![0]));
        assert_eq!(match_lines(r"(?<=WARN )disk", &lines(&["WARN disk", "INFO disk"])), Matched::Indexes(vec![0]));
        assert_eq!(match_lines(r"(a)\1", &lines(&["aa", "ab"])), Matched::Indexes(vec![0]));
        assert_eq!(match_lines(r"[\d]x", &lines(&["1x", "ax"])), Matched::Indexes(vec![0]));
        assert_eq!(match_lines("(", &lines(&["x"])), Matched::Invalid);
        assert_eq!(match_lines("a[^]b", &lines(&["a\nb", "ab"])), Matched::Indexes(vec![0]));
        assert_eq!(match_lines("a[]b", &lines(&["ab"])), Matched::Indexes(vec![]));
        assert!(compile("(").unwrap_err().starts_with("Invalid regular expression: /(/u: "));
        // A pattern without lookaround or backreferences runs on the linear
        // engine: it answers where V8 would run out of its 500 ms.
        assert_eq!(match_lines(r"(a+)+$", &lines(&[&format!("{}b", "a".repeat(40))])), Matched::Indexes(vec![]));
        // One that needs backtracking is stopped by the limit: unavailable.
        assert_eq!(match_lines(r"^(a|a)+(?=c)\1", &lines(&[&format!("{}b", "a".repeat(60))])), Matched::Unavailable);
    }
}
