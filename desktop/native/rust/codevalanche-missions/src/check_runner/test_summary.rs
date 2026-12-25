//! Counts come from the check process, never from a report, a note, or the
//! Coordinator's optional count. Unknown formats still have an exit status.
use super::other_runners::OtherRunners;
use serde_json::{json, Value};

#[derive(Default)]
pub(super) struct Totals {
    passed: u64,
    failed: u64,
    cancelled: u64,
    skipped: u64,
    suites: usize,
}

impl Totals {
    pub(super) fn add(&mut self, passed: u64, failed: u64, cancelled: u64, skipped: u64) {
        self.passed = self.passed.saturating_add(passed);
        self.failed = self.failed.saturating_add(failed);
        self.cancelled = self.cancelled.saturating_add(cancelled);
        self.skipped = self.skipped.saturating_add(skipped);
        self.suites += 1;
    }

    fn result(self) -> Option<Value> {
        if self.suites == 0 {
            return None;
        }
        let status = if self.failed > 0 || self.cancelled > 0 {
            "failed"
        } else if self.passed == 0 {
            "empty"
        } else {
            "passed"
        };
        Some(
            json!({"status":status,"passed":self.passed,"failed":self.failed,
            "cancelled":self.cancelled,"skipped":self.skipped,"source":"app"}),
        )
    }
}

fn rust_summary(line: &str) -> Option<(u64, u64, u64)> {
    let line = line.strip_prefix("test result: ")?;
    let fields = line
        .strip_prefix("ok. ")
        .or_else(|| line.strip_prefix("FAILED. "))?;
    let (passed, fields) = fields.split_once(" passed; ")?;
    let (failed, fields) = fields.split_once(" failed; ")?;
    let (ignored, _) = fields.split_once(" ignored")?;
    Some((
        passed.parse().ok()?,
        failed.parse().ok()?,
        ignored.parse().ok()?,
    ))
}

/// Node's TAP/spec footer is a group, not isolated "pass" lines.
#[derive(Default)]
struct Node {
    tests: Option<u64>,
    pass: Option<u64>,
    fail: Option<u64>,
    cancelled: Option<u64>,
    skipped: Option<u64>,
}

impl Node {
    fn line(&mut self, line: &str, totals: &mut Totals) {
        let Some(fields) = line.strip_prefix("# ").or_else(|| line.strip_prefix("ℹ ")) else {
            return;
        };
        let Some((name, value)) = fields.split_once(' ') else {
            return;
        };
        let count = value.parse::<u64>().ok();
        match name {
            "tests" => {
                *self = Self {
                    tests: count,
                    ..Default::default()
                }
            }
            "pass" => self.pass = count,
            "fail" => self.fail = count,
            "cancelled" => self.cancelled = count,
            "skipped" => self.skipped = count,
            "todo" => {
                if let (Some(n), Some(p), Some(f), Some(c), Some(s), Some(t)) = (
                    self.tests,
                    self.pass,
                    self.fail,
                    self.cancelled,
                    self.skipped,
                    count,
                ) {
                    if [p, f, c, s, t].into_iter().map(u128::from).sum::<u128>() == u128::from(n) {
                        totals.add(p, f, c, s + t);
                    }
                }
                *self = Self::default();
            }
            _ => {}
        }
    }
}

/// `line` without its colours: a runner told to colour its output still counts.
fn plain(line: &str) -> std::borrow::Cow<'_, str> {
    if !line.contains('\u{1b}') {
        return line.into();
    }
    let mut parts = line.split("\u{1b}[");
    let mut out = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let end = part.find(|c: char| c.is_ascii_alphabetic()).map_or(part.len(), |at| at + 1);
        out.push_str(&part[end..]);
    }
    out.into()
}

pub(super) fn summaries(bytes: &[u8]) -> Option<Value> {
    let mut totals = Totals::default();
    let mut node = Node::default();
    let mut others = OtherRunners::default();
    for line in bytes.split(|b| *b == b'\n') {
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        let line = plain(line);
        let line = line.trim();
        if let Some((passed, failed, ignored)) = rust_summary(line) {
            totals.add(passed, failed, 0, ignored);
        } else {
            node.line(line, &mut totals);
            others.line(line, &mut totals);
        }
    }
    totals.result()
}
