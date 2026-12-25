//! The closing lines of pytest, unittest, Vitest, Jest, Mocha and Playwright.
//! They end with exit code 0 when every test was skipped, so the count is what
//! tells a skipped test from a passed one. A line that is not exactly one of
//! these shapes counts nothing.
use super::test_summary::Totals;

/// What an open group of closing lines still waits for.
#[derive(Default)]
enum Open {
    #[default]
    None,
    /// unittest: "Ran N tests in 0.1s", then "OK" or "FAILED (...)".
    Unittest(u64),
    /// Mocha: "N passing (3ms)", then "N pending", "N failing".
    Mocha,
    /// Playwright: "Running N tests using M workers", then one line for each outcome.
    Playwright,
}

#[derive(Default)]
pub(super) struct OtherRunners(Open);

impl OtherRunners {
    pub(super) fn line(&mut self, line: &str, totals: &mut Totals) {
        if let Some((passed, failed, skipped)) = pytest(line).or_else(|| vitest(line)).or_else(|| jest(line)) {
            totals.add(passed, failed, 0, skipped);
        } else if let Some(ran) = line.strip_prefix("Ran ").and_then(|rest| rest.split_once(" test")).and_then(|(n, rest)| number(n).filter(|_| rest.contains(" in "))) {
            self.0 = Open::Unittest(ran);
        } else if let Some(passed) = line.split_once(" passing (").and_then(|(n, _)| number(n)) {
            totals.add(passed, 0, 0, 0);
            self.0 = Open::Mocha;
        } else if line.strip_prefix("Running ").and_then(|rest| rest.split_once(" test")).is_some_and(|(n, rest)| number(n).is_some() && rest.contains(" using ") && rest.contains(" worker")) {
            self.0 = Open::Playwright;
        } else {
            self.group(line, totals);
        }
    }

    fn group(&mut self, line: &str, totals: &mut Totals) {
        match self.0 {
            Open::None => {}
            Open::Unittest(ran) => {
                if let Some((failed, skipped)) = unittest(line) {
                    totals.add(ran.saturating_sub(failed.saturating_add(skipped)), failed, 0, skipped);
                    self.0 = Open::None;
                }
            }
            Open::Mocha => match counted(line) {
                Some((n, "pending")) => totals.add(0, 0, 0, n),
                Some((n, "failing")) => totals.add(0, n, 0, 0),
                _ => {}
            },
            Open::Playwright => match counted(line.split_once(" (").map_or(line, |(count, _)| count)) {
                Some((n, "passed" | "flaky")) => totals.add(n, 0, 0, 0),
                Some((n, "failed")) => totals.add(0, n, 0, 0),
                Some((n, "interrupted")) => totals.add(0, 0, n, 0),
                Some((n, "skipped" | "did not run")) => totals.add(0, 0, 0, n),
                _ => {}
            },
        }
    }
}

fn number(text: &str) -> Option<u64> {
    text.trim().parse().ok()
}

fn counted(text: &str) -> Option<(u64, &str)> {
    let (n, outcome) = text.trim().split_once(' ')?;
    Some((number(n)?, outcome.trim()))
}

/// Passed, failed, skipped of "1 failed, 2 passed, 1 skipped". `None` when a
/// part is not a count, or is one this runner never writes.
fn counts<'a>(parts: impl Iterator<Item = &'a str>) -> Option<(u64, u64, u64)> {
    let (mut passed, mut failed, mut skipped) = (0u64, 0u64, 0u64);
    for part in parts {
        let (n, outcome) = counted(part)?;
        let sum = match outcome {
            "passed" | "xpassed" | "expected fail" => &mut passed,
            "failed" | "error" | "errors" => &mut failed,
            // Expected to fail, so it proves nothing works (as Node's todo).
            "skipped" | "todo" | "xfailed" => &mut skipped,
            "deselected" | "warning" | "warnings" | "rerun" | "total" => continue,
            _ => return None,
        };
        *sum = sum.saturating_add(n);
    }
    Some((passed, failed, skipped))
}

/// "==== 2 passed, 1 skipped in 0.01s ====", without the rule under `-q`.
fn pytest(line: &str) -> Option<(u64, u64, u64)> {
    let (parts, time) = line.trim_matches(|c| c == '=' || c == ' ').rsplit_once(" in ")?;
    time.split_once('s').filter(|(seconds, _)| seconds.parse::<f64>().is_ok())?;
    if parts == "no tests ran" {
        return Some((0, 0, 0));
    }
    counts(parts.split(", "))
}

/// What Vitest and Jest print after "No test files " and "No tests " when nothing ran.
const EXITS_WELL: &str = "found, exiting with code 0";

/// "Tests  1 failed | 2 passed | 1 skipped (4)".
fn vitest(line: &str) -> Option<(u64, u64, u64)> {
    if line.strip_prefix("No test files ").is_some_and(|rest| rest.starts_with(EXITS_WELL)) {
        return Some((0, 0, 0));
    }
    let rest = line.strip_prefix("Tests ")?.trim();
    if rest == "no tests" {
        return Some((0, 0, 0));
    }
    let (parts, total) = rest.rsplit_once(" (")?;
    number(total.strip_suffix(')')?)?;
    counts(parts.split(" | "))
}

/// "Tests:       1 skipped, 2 passed, 3 total".
fn jest(line: &str) -> Option<(u64, u64, u64)> {
    if line.strip_prefix("No tests ").is_some_and(|rest| rest.starts_with(EXITS_WELL)) {
        return Some((0, 0, 0));
    }
    let rest = line.strip_prefix("Tests: ")?.trim();
    rest.ends_with(" total").then(|| counts(rest.split(", ")))?
}

/// Failed and skipped of "OK (skipped=3)" or "FAILED (failures=1, errors=2)".
fn unittest(line: &str) -> Option<(u64, u64)> {
    let rest = line.strip_prefix("OK").or_else(|| line.strip_prefix("FAILED")).or_else(|| line.strip_prefix("NO TESTS RAN"))?.trim();
    let (mut failed, mut skipped) = (0u64, 0u64);
    if !rest.is_empty() {
        for part in rest.strip_prefix('(')?.strip_suffix(')')?.split(", ") {
            let (name, n) = part.split_once('=')?;
            let n = number(n)?;
            match name {
                "failures" | "errors" => failed = failed.saturating_add(n),
                "skipped" | "expected failures" => skipped = skipped.saturating_add(n),
                "unexpected successes" => failed = failed.saturating_add(n),
                _ => return None,
            }
        }
    }
    Some((failed, skipped))
}

#[cfg(test)]
mod tests {
    use super::super::test_summary::summaries;

    fn read(output: &str) -> Option<(String, u64, u64, u64)> {
        let s = summaries(output.as_bytes())?;
        Some((s["status"].as_str()?.to_owned(), s["passed"].as_u64()?, s["failed"].as_u64()?, s["skipped"].as_u64()?))
    }
    fn is(output: &str, status: &str, passed: u64, failed: u64, skipped: u64) {
        assert_eq!(read(output), Some((status.to_owned(), passed, failed, skipped)), "{output}");
    }

    #[test]
    fn each_runner_tells_a_skipped_test_from_a_passed_one() {
        is("collected 3 items\nt.py sss  [100%]\n===== 3 skipped in 0.01s =====\n", "empty", 0, 0, 3);
        is("..s\n2 passed, 1 skipped, 4 warnings in 61.20s (0:01:01)\n", "passed", 2, 0, 1);
        is("==== 1 failed, 2 passed, 1 error, 1 xfailed in 1.5s ====\n", "failed", 2, 2, 1);
        is("==== no tests ran in 0.00s ====\n", "empty", 0, 0, 0);
        is(" Test Files  1 skipped (1)\n      Tests  5 skipped (5)\n", "empty", 0, 0, 5);
        is(" Test Files  2 passed (2)\n      Tests  7 passed | 1 skipped | 1 todo (9)\n", "passed", 7, 0, 2);
        is("\u{1b}[2m      Tests \u{1b}[22m \u{1b}[1m\u{1b}[33m5 skipped\u{1b}[39m\u{1b}[22m\u{1b}[90m (5)\u{1b}[39m\n", "empty", 0, 0, 5);
        is("Test Suites: 1 skipped, 0 of 1 total\nTests:       2 skipped, 2 total\nSnapshots:   0 total\n", "empty", 0, 0, 2);
        is("Tests:       1 failed, 2 skipped, 3 passed, 6 total\n", "failed", 3, 1, 2);
        is("No tests found, exiting with code 0\n", "empty", 0, 0, 0);
        is("sss\n------\nRan 3 tests in 0.000s\n\nOK (skipped=3)\n", "empty", 0, 0, 3);
        is("Ran 3 tests in 0.000s\n\nFAILED (failures=1, skipped=1)\n", "failed", 1, 1, 1);
        is("Ran 1 test in 0.000s\n\nOK\n", "passed", 1, 0, 0);
        is("  0 passing (2ms)\n  3 pending\n", "empty", 0, 0, 3);
        is("  4 passing (2ms)\n  1 failing\n", "failed", 4, 1, 0);
        is("Running 3 tests using 1 worker\n  3 skipped\n", "empty", 0, 0, 3);
        is("Running 3 tests using 2 workers\n  1 skipped\n  2 passed (3.4s)\n", "passed", 2, 0, 1);
    }

    #[test]
    fn ordinary_text_counts_nothing() {
        for text in ["3 skipped\n2 passed (3.4s)\n", "Copied 3 files in 0.2s\n", "3 files in 0.2s\n", "Tests are in tests/\n", "Tests  3 rows (3)\n",
            "OK\n", "OK (skipped=3)\n", "Running 3 tests using 1 worker\nall good\n", "1 pending\n", "Ran 3 tests in the morning\n"] {
            assert_eq!(read(text), None, "{text}");
        }
    }
}
