//! What a wake copies of an agent's answer: its start and its conclusion.
//! The whole answer stays in the agent's conversation, one read away.

/// An agent's answer up to this many characters is copied whole into a wake.
pub const EXCERPT_WHOLE_CHARS: usize = 600;
/// The lines a wake copies from the start of a longer answer, and from its
/// end when the answer carries no report.
pub const EXCERPT_LINES: usize = 3;
/// The most characters of one copied line.
pub const EXCERPT_LINE_CHARS: usize = 240;
/// The most characters of the report a wake copies.
pub const EXCERPT_REPORT_CHARS: usize = 800;

/// What a wake copies of an agent's answer (`excerpt`).
#[derive(Debug, Clone, PartialEq)]
pub struct Excerpt {
    pub text: String,
    /// The answer was short enough to copy as it is.
    pub whole: bool,
    /// The answer's lines that are not empty.
    pub lines: usize,
    /// How many of them were copied from its start, and from its end.
    pub head: usize,
    pub tail: usize,
    /// The end is the agent's report (status, summary, result, what remains, questions).
    pub report: bool,
}

impl Excerpt {
    /// The words before the copy: which part of the answer follows and where the rest is.
    pub fn intro(&self) -> String {
        if self.whole {
            return " Its answer:\n".to_owned();
        }
        let end = match (self.report, self.tail) {
            (true, _) => " and its report".to_owned(),
            (false, 0) => String::new(),
            (false, tail) => format!(" and its last {tail}"),
        };
        format!(
            " Its answer has {} {}. Copied here: its first {}{end}. missions_read_agent returns all of it.\n",
            self.lines,
            if self.lines == 1 { "line" } else { "lines" },
            self.head,
        )
    }
}

/// One line as a wake copies it: at most `EXCERPT_LINE_CHARS` characters.
fn excerpt_line(line: &str) -> String {
    let line = line.trim_end();
    if line.chars().count() <= EXCERPT_LINE_CHARS {
        return line.to_owned();
    }
    format!("{}…", line.chars().take(EXCERPT_LINE_CHARS).collect::<String>().trim_end())
}

/// The agent's report as a wake copies it: the fields that say how the work
/// ended, on one line. The files, the tests and the notes stay in the answer.
fn excerpt_report(report: &crate::report::Report) -> Option<String> {
    let mut out = serde_json::Map::new();
    if let Some(status) = report.status {
        out.insert("status".into(), serde_json::json!(status.as_str()));
    }
    if let Some(summary) = &report.summary {
        out.insert("summary".into(), serde_json::json!(summary));
    }
    if let Some(result) = &report.result {
        out.insert("result".into(), serde_json::json!(result));
    }
    if !report.remaining.is_empty() {
        out.insert("remaining".into(), serde_json::json!(report.remaining));
    }
    if !report.questions.is_empty() {
        out.insert("questions".into(), serde_json::json!(report.questions));
    }
    if out.is_empty() {
        return None;
    }
    let line = serde_json::Value::Object(out).to_string();
    Some(if line.chars().count() <= EXCERPT_REPORT_CHARS {
        line
    } else {
        format!("{}…", line.chars().take(EXCERPT_REPORT_CHARS).collect::<String>())
    })
}

/// What a wake copies of an agent's answer. A short answer whole. Of a longer
/// one its first lines and its conclusion: the agent's report when it wrote
/// one, otherwise its last lines. The middle is cut, never the end (a cut at
/// the end lost the conclusion and the report); the whole answer stays one
/// `missions_read_agent` away.
pub fn excerpt(answer: &str) -> Excerpt {
    let answer = answer.trim();
    let lines: Vec<&str> = answer.lines().filter(|l| !l.trim().is_empty()).collect();
    if answer.chars().count() <= EXCERPT_WHOLE_CHARS {
        return Excerpt { text: answer.to_owned(), whole: true, lines: lines.len(), head: lines.len(), tail: 0, report: false };
    }
    let report = match crate::report::extract(answer) {
        crate::report::Extracted::Present(report) => excerpt_report(&report),
        _ => None,
    };
    // The report's own fence is not prose: the start stops where it begins.
    let prose = lines.iter().position(|l| l.trim_start().starts_with("```") && l.contains(crate::report::LABEL)).filter(|_| report.is_some()).unwrap_or(lines.len());
    let head: Vec<String> = lines[..prose].iter().take(EXCERPT_LINES).map(|l| excerpt_line(l)).collect();
    let tail: Vec<String> = match &report {
        Some(_) => Vec::new(),
        None => lines[head.len()..].iter().rev().take(EXCERPT_LINES).rev().map(|l| excerpt_line(l)).collect(),
    };
    let mut text = head.join("\n");
    let skipped = lines.len().saturating_sub(head.len() + tail.len());
    if skipped > 0 || report.is_some() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str("[...]");
    }
    for line in &tail {
        text.push('\n');
        text.push_str(line);
    }
    if let Some(report) = &report {
        text.push_str("\nIts report: ");
        text.push_str(report);
    }
    Excerpt { text, whole: false, lines: lines.len(), head: head.len(), tail: tail.len(), report: report.is_some() }
}
