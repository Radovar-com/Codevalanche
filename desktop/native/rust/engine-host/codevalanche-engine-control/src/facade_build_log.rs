//! Recognize build commands and elide only repeated compiler progress.
use serde_json::Value;

/// Require a simple build/test command as well as a recognized line grammar.
/// Any shell composition, file read, structured output or unknown tool opts out.
pub(super) fn is_build_command(name: &str, args: &str) -> bool {
    if !matches!(name, "Bash" | "PowerShell" | "run_command") { return false; }
    let Ok(input) = serde_json::from_str::<Value>(args) else { return false };
    let Some(command) = input["command"].as_str() else { return false };
    if !command.bytes().all(|b| b.is_ascii_alphanumeric() || b" -_./:".contains(&b)) {
        return false;
    }
    let mut words = command.split_ascii_whitespace();
    matches!((words.next(), words.next()),
        (Some("cargo"), Some("build" | "check" | "test" | "clippy"))
        | (Some("dotnet"), Some("build" | "test"))
        | (Some("npm" | "pnpm" | "yarn"), Some("test" | "build")))
        && !words.any(|word| word.contains("json") || word.contains("csv"))
}

/// Only contiguous runs of ordinary compiler progress and passing tests
/// qualify. Leave every other byte in place, including source snippets,
/// multi-line diagnostics, arbitrary language output, and original line endings.
fn progress_line(line: &str) -> bool {
    let line = line.trim_end_matches(['\r', '\n']).trim_start_matches(' ');
    let identifier = |value: &str| !value.is_empty() && value.bytes().all(|c|
        c.is_ascii_alphanumeric() || b"_-.:".contains(&c));
    if let Some(test) = line.strip_prefix("test ").and_then(|s| s.strip_suffix(" ... ok")) {
        return identifier(test);
    }
    if let Some(rest) = line.strip_prefix("info: compiling ") {
        return rest.split_once(" with flags ").is_some_and(|(module, flags)| {
            identifier(module) && flags.starts_with("--") && flags.split(' ').all(identifier)
        });
    }
    let mut words = line.split(' ');
    matches!(words.next(), Some("Compiling" | "Checking" | "Fresh"))
        && words.next().is_some_and(identifier)
        && words.next().and_then(|v| v.strip_prefix('v')).is_some_and(|v|
            v.starts_with(|c: char| c.is_ascii_digit()) && identifier(v))
        && words.next().is_none()
}

pub(super) fn compact_build_log(content: &str) -> Option<String> {
    if content.len() <= 24_000 { return None; }
    let mut lines = content.split_inclusive('\n').peekable();
    let mut offset = 0;
    let mut copied = 0;
    let mut output = String::new();
    while let Some(first) = lines.next() {
        offset += first.len();
        if !progress_line(first) { continue; }
        let start = offset;
        let mut last = first;
        let mut count = 1;
        while let Some(line) = lines.next_if(|line| progress_line(line)) {
            offset += line.len();
            last = line;
            count += 1;
        }
        let end = offset - last.len();
        if count < 12 || end.saturating_sub(start) < 1024 { continue; }
        // Keep both boundaries, in order, and report the exact omission.
        output.push_str(&content[copied..start]);
        output.push_str(&format!("[... {} build/test progress lines omitted ...]\n", count - 2));
        copied = end;
    }
    if copied == 0 { return None; }
    output.push_str(&content[copied..]);
    (output.len() + 2048 < content.len()).then_some(output)
}
