//! Advisory for named tests across two snapshots. No source leaves the detector.
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

pub fn language(path: &str) -> Option<&'static str> {
    match path.rsplit_once('.')?.1 {
        "js" | "ts" | "mjs" | "mts" | "cjs" | "cts" | "jsx" | "tsx" => Some("js"),
        "py" => Some("py"),
        "rs" => Some("rs"),
        _ => None,
    }
}

/// A test file the app can name on a command line without quoting surprises.
pub fn is_test_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let js = (name.contains(".test.") || name.contains(".spec."))
        && matches!(name.rsplit('.').next(), Some("js" | "mjs" | "cjs" | "jsx" | "ts" | "mts" | "cts" | "tsx"));
    let py = name.strip_suffix(".py").is_some_and(|name| name.starts_with("test_") || name.ends_with("_test"));
    (js || py)
        && !path.starts_with('-')
        && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
}

/// Call with both complete sides. Incomplete input can misclassify moves.
pub fn analyze<'a>(files: impl IntoIterator<Item = (bool, &'a str, &'a str)>) -> Option<Value> {
    analyze_with_locations(files, |_| {})
}

/// Locations stay separate from the path-only mission advisory. The caller
/// decides which titles may be shown, using the same masks as command output.
pub struct Location<'a> {
    pub kind: &'static str,
    pub path: &'a str,
    pub name: &'a str,
    pub line: usize,
    pub from: Option<(&'a str, usize)>,
}

pub fn analyze_with_locations<'a>(
    files: impl IntoIterator<Item = (bool, &'a str, &'a str)>,
    report: impl FnMut(Location<'a>),
) -> Option<Value> {
    let (mut before, mut after) = (Vec::new(), Vec::new());
    for (new, path, source) in files {
        collect(path, source, if new { &mut after } else { &mut before });
    }
    warnings(before, after, report)
}

struct Test<'a> {
    path: &'a str,
    name: &'a str,
    body: &'a str,
    disabled: bool,
    focused: bool,
    line: usize,
    suite: bool,
}

impl<'a> Test<'a> {
    fn location(&self, kind: &'static str) -> Location<'a> {
        Location { kind, path: self.path, name: self.name, line: self.line, from: None }
    }
}

// node:test accepts true or a string reason. Only recognize a complete
// literal in the flat options object, never the first part of an expression.
fn node_option(options: &str, keys: &[&str], reason: bool) -> bool {
    let mut chars = options.char_indices();
    let mut start = 0;
    while let Some((i, ch)) = chars.next() {
        match ch {
            '\'' | '"' => {
                let prefix = options[start..i].trim();
                while let Some((end, c)) = chars.next() {
                    if c == '\\' {
                        let _ = chars.next();
                    } else if c == ch {
                        if reason && prefix.strip_suffix(':').is_some_and(|key| keys.contains(&key.trim())) {
                            return options[end + 1..].trim_start().starts_with([',', '}']);
                        }
                        break;
                    }
                }
            }
            ',' | '}' => {
                if let Some((key, value)) = options[start..i].split_once(':') {
                    if keys.contains(&key.trim()) && value.trim() == "true" {
                        return true;
                    }
                }
                if ch == '}' { break; }
                start = i + 1;
            }
            '\u{60}' | '{' => return false,
            _ => {}
        }
    }
    false
}

/// Only ordinary, named declarations. A matching title survives a move or
/// edit. A matching implementation survives a title change.
fn collect<'a>(path: &'a str, source: &'a str, tests: &mut Vec<Test<'a>>) {
    let Some(lang) = language(path) else { return };
    let mut pending = false;
    let mut ignored = false;
    let mut previous: Option<(usize, usize)> = None;
    let mut offset = 0;
    for (index, raw) in source.split_inclusive('\n').enumerate() {
        let start = offset;
        offset += raw.len();
        let line = raw.trim();
        if line.is_empty() || line.starts_with("//") {
            continue;
        }
        let mut focused = false;
        let (name, body, disabled, suite) = match lang {
            "js" => {
                let Some((call, args)) = line.split_once('(') else { continue };
                let call = call.trim_end();
                focused = matches!(call, "it.only" | "test.only" | "describe.only" | "test.describe.only" | "fit" | "fdescribe");
                let (disabled, suite) = match call {
                    "it" | "test" | "it.only" | "test.only" | "fit" => (false, false),
                    "it.skip" | "test.skip" | "xit" | "xtest" | "it.todo" | "test.todo" => (true, false),
                    "describe" | "test.describe" | "describe.only" | "test.describe.only" | "fdescribe" => (false, true),
                    "describe.skip" | "test.describe.skip" | "xdescribe" => (true, true),
                    _ => continue,
                };
                let args = args.trim_start();
                let Some(quote @ ('\'' | '"' | '\u{60}')) = args.chars().next() else { continue };
                let Some((name, body)) = args[1..].split_once(quote) else { continue };
                // node:test also accepts an explicit options object.
                let options = body.trim_start().strip_prefix(',')
                    .and_then(|s| s.trim_start().strip_prefix('{'));
                focused |= options.is_some_and(|s| node_option(s, &["only"], false));
                let skip = options.is_some_and(|s| node_option(s, &["skip", "todo"], true));
                (name, body, disabled || skip, suite)
            }
            "rs" => {
                let mut tail = line;
                while let Some((attr, rest)) = tail.strip_prefix("#[").and_then(|s| s.split_once(']')) {
                    pending |= matches!(attr, "test" | "tokio::test" | "async_std::test");
                    ignored |= attr == "ignore" || attr.starts_with("ignore ");
                    tail = rest.trim_start();
                }
                if tail.is_empty() { continue; }
                let test = std::mem::take(&mut pending);
                let disabled = std::mem::take(&mut ignored);
                if !test { continue; }
                let Some((name, body)) = tail.strip_prefix("async ").unwrap_or(tail)
                    .strip_prefix("fn ").and_then(|s| s.split_once('(')) else { continue };
                (name, body, disabled, false)
            }
            _ => {
                if line.starts_with('@') {
                    ignored |= matches!(line.split('(').next(), Some("@pytest.mark.skip" | "@unittest.skip" | "@skip"));
                    continue;
                }
                if line.starts_with('#') { continue; }
                let disabled = std::mem::take(&mut ignored);
                let Some((name, body)) = line.strip_prefix("async ").unwrap_or(line)
                    .strip_prefix("def test_").and_then(|s| s.split_once('(')) else { continue };
                (name, body, disabled, false)
            }
        };
        if let Some((i, from)) = previous {
            tests[i].body = source[from..start].trim();
        }
        let from = start + raw.trim_end().len() - body.len();
        previous = Some((tests.len(), from));
        tests.push(Test { path, name, body: "", disabled, focused, suite, line: index + 1 });
    }
    if let Some((i, from)) = previous {
        tests[i].body = source[from..].trim();
    }
}

fn warnings<'a>(before: Vec<Test<'a>>, after: Vec<Test<'a>>, mut report: impl FnMut(Location<'a>)) -> Option<Value> {
    let mut old = vec![false; before.len()];
    let mut new = vec![false; after.len()];
    let mut disabled = BTreeSet::new();
    // Match locally first so duplicate test names in different files do not
    // steal each other's matches. Consume each occurrence only once.
    for pass in 0..3 {
        let mut available = HashMap::new();
        let key = |t: &Test<'a>| (t.suite, language(t.path), if pass == 0 { t.path } else { "" },
            if pass == 2 { t.body } else { t.name });
        for (i, t) in after.iter().enumerate().rev() {
            if !new[i] {
                available.entry(key(t)).or_insert_with(Vec::new).push(i);
            }
        }
        for (i, t) in before.iter().enumerate() {
            if old[i] { continue; }
            if let Some(j) = available.get_mut(&key(t)).and_then(Vec::pop) {
                old[i] = true;
                new[j] = true;
                if !t.disabled && after[j].disabled {
                    disabled.insert(after[j].path);
                    report(after[j].location("disabled"));
                }
                if t.path != after[j].path && !t.suite {
                    let mut moved = after[j].location("moved");
                    moved.from = Some((t.path, t.line));
                    report(moved);
                }
            }
        }
    }
    let mut removed = BTreeSet::new();
    for (t, found) in before.iter().zip(old) {
        if !found && !t.disabled && !t.suite {
            removed.insert(t.path);
            report(t.location("removed"));
        }
    }
    for (t, found) in after.iter().zip(new) {
        if !found && t.disabled {
            disabled.insert(t.path);
            report(t.location("disabled"));
        }
        if t.focused {
            report(t.location("focused"));
        }
    }
    (!removed.is_empty() || !disabled.is_empty()).then(|| json!({"removed": removed, "disabled": disabled}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compare(old: &[(&str, &str)], new: &[(&str, &str)]) -> Option<Value> {
        let (mut before, mut after) = (Vec::new(), Vec::new());
        for (path, body) in old { collect(path, body, &mut before); }
        for (path, body) in new { collect(path, body, &mut after); }
        warnings(before, after, |_| {})
    }

    #[test]
    fn mission_test_changes_ignore_moves_renames_and_existing_skips() {
        let old = "test('a', () => {\n  assert.ok(x)\n})\nit.skip('b', noop)\n";
        assert_eq!(compare(&[("a.test.ts", old)], &[
            ("b.spec.ts", "it.skip('b', noop)\n"),
            ("c.spec.ts", "test('renamed', () => {\n  assert.ok(x)\n})\n"),
        ]), None);
        assert_eq!(compare(&[("a.rs", "#[test] fn a() {}")], &[("b.rs", "#[test] fn b() {}")]), None);
        assert_eq!(compare(&[("a.py", "def test_a(): pass")], &[("b.py", "def test_b(): pass")]), None);
    }

    #[test]
    fn mission_test_changes_node_literal_skip_reason() {
        let active = [("card.test.mjs", "test('a', fn)")];
        let check = |value: &str| {
            let source = format!("test('a', {{ timeout: 50, skip: {value}, only: false }}, fn)");
            compare(&active, &[("card.test.mjs", &source)])
        };
        for value in ["'motiv'", "\"motiv\"", "'later, after repair'", r"'can\'t run'", "''", "true"] {
            assert_eq!(check(value), Some(json!({"removed": [], "disabled": ["card.test.mjs"]})), "{value}");
        }
        for value in ["false", "reason", "flag ? 'later' : false", "'a' + 'b'", "'a' && false", "'unfinished"] {
            assert_eq!(check(value), None, "{value}");
        }
        assert_eq!(check("reason('later')"), None);
        assert_eq!(check("\u{60}later\u{60}"), None);
        assert_eq!(compare(&[("a.js", "test('a', {skip:'first'}, fn)")],
            &[("a.js", "test('a', {skip:\"second\"}, fn)")]), None);
    }

    #[test]
    fn mission_test_changes_marks_explicit_disables_and_duplicate_loss() {
        assert_eq!(compare(&[("a.mts", "test('a', { skip: false }, f)")],
            &[("a.mts", "test('a', { skip: true }, f)")]),
            Some(json!({"removed": [], "disabled": ["a.mts"]})));
        let test = "test('a', noop)\n";
        let old = [("a.ts", test), ("b.ts", test), ("tests.rs", "#[test]\nfn card() {}"),
            ("test_demo.py", "def test_demo(): pass"), ("shop.ts", "describe('shop', noop)")];
        // The ignore marker below is data for `compare`, not a skipped test:
        // `\x5B` spells `[` so the repository's skipped-test count stays exact.
        let new = [("a.ts", test), ("tests.rs", "#[test]\n#\x5Bignore]\nfn card() {}"),
            ("test_demo.py", "@pytest.mark.skip(reason='later')\ndef test_demo(): pass"),
            ("shop.ts", "describe.skip('shop', noop)"), ("notes.ts", "// test.skip('comment', noop)")];
        assert_eq!(compare(&old, &new), Some(json!({
            "removed": ["b.ts"], "disabled": ["shop.ts", "test_demo.py", "tests.rs"]
        })));
    }
}
