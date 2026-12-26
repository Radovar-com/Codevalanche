//! Pack projected rows with byte accounting identical to the final prompt.
//! Explicit labels, questions, checklists and touched files get a reserved
//! share independent of the last turns. No model or external summarizer.
use super::{text, truncate_utf8};
use serde_json::{json, Value};
use unicode_segmentation::UnicodeSegmentation;

fn marked(line: &str) -> bool {
    line.ends_with(['?', '？', '؟'])
        || line.contains("[x]")
        || line.contains("[ ]")
        || line.split_once([':', '：']).is_some_and(|(key, rest)| {
            !rest.is_empty() && key.chars().take(33).count() <= 32 && !rest.starts_with("//")
        })
}

fn prose(body: &str) -> impl Iterator<Item = &str> {
    let mut fence = None;
    body.lines().map(str::trim).filter(move |line| {
        if let Some(marker) = fence {
            if line.starts_with(marker) {
                fence = None;
            }
            return false;
        }
        if let Some(marker) = ["~~~", "```"].into_iter().find(|m| line.starts_with(m)) {
            fence = Some(marker);
            return false;
        }
        !line.is_empty()
    })
}

fn priority(row: &Value) -> bool {
    row["source"] != "material"
        && !row["acceptedMaterial"].is_object()
        && row["materialIssue"].is_null()
        && (row["changedPaths"]
            .as_array()
            .is_some_and(|paths| !paths.is_empty())
            || prose(text(&row["body"])).any(marked))
}

/// Verbatim excerpts only. Never cut the serialized JSON, and never
/// substitute the raw code block when no prose survived.
fn shorten(row: &Value, room: usize) -> Option<String> {
    let mut summary = json!({"role":row["role"], "summary":{"excerpts":[], "omittedText":true}});
    let mut left = room.checked_sub(summary.to_string().len())?;
    if left < 6 {
        return None;
    }
    let mut files = vec![];
    for path in row["changedPaths"]
        .as_array()
        .into_iter()
        .flatten()
        .take(24)
    {
        let cost = path.to_string().len() + if files.is_empty() { 18 } else { 1 };
        if cost <= left / 2 {
            files.push(path);
            left -= cost;
        }
    }
    if !files.is_empty() {
        summary["changedPaths"] = json!(files);
    }
    let excerpts = excerpts(text(&row["text"]), left);
    summary["summary"]["excerpts"] = json!(excerpts);
    let line = summary.to_string();
    (line.len() <= room && (!excerpts.is_empty() || !files.is_empty())).then_some(line)
}

fn excerpts(body: &str, mut left: usize) -> Vec<String> {
    // A long labelled line or a list of early progress updates must not
    // displace the final result and question. Keep only borrowed candidates.
    let mut head = Vec::new();
    let mut tail = std::collections::VecDeque::new();
    let mut question = None;
    let mut first = None;
    let mut last = None;
    let candidates = prose(body).flat_map(|line| {
        // Keep short lines together. In a long paragraph the final
        // sentences may contain the only completion and open question.
        let long = line.len() > left;
        (!long).then_some(line).into_iter().chain(
            long.then(|| line.split_sentence_bounds())
                .into_iter()
                .flatten(),
        )
    });
    for (i, line) in candidates
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .enumerate()
    {
        first.get_or_insert((i, line));
        last = Some((i, line));
        if !marked(line) {
            continue;
        }
        if line.ends_with(['?', '？', '؟']) {
            question = Some((i, line));
        }
        if head.len() < 5 {
            head.push((i, line));
        }
        if tail.len() == 3 {
            tail.pop_front();
        }
        tail.push_back((i, line));
    }
    let mut excerpts: Vec<(usize, String)> = Vec::new();
    let mut add = |(i, line): (usize, &str), shares: usize| {
        let line = line.trim();
        let limit = left / shares;
        if limit <= 8
            || line.is_empty()
            || excerpts
                .iter()
                .any(|(idx, s)| *idx == i || s.contains(line))
        {
            return;
        }
        // Account for escaping, including quotes and control characters.
        let mut clipped = truncate_utf8(line, limit.saturating_sub(6));
        while !clipped.is_empty() {
            let candidate = if clipped.len() < line.len() {
                format!("{clipped}...")
            } else {
                clipped.to_owned()
            };
            let cost = json!(candidate).to_string().len() + usize::from(!excerpts.is_empty());
            if cost <= limit {
                left -= cost;
                excerpts.push((i, candidate));
                break;
            }
            clipped = truncate_utf8(clipped, clipped.len() * limit / cost);
        }
    };
    let mut important = vec![];
    for pair in head
        .first()
        .copied()
        .into_iter()
        .chain(question)
        .chain(tail.into_iter().rev())
    {
        if !important.contains(&pair) {
            important.push(pair);
        }
    }
    for (shares, pair) in (1..=important.len()).rev().zip(important) {
        add(pair, shares);
    }
    for pair in head {
        add(pair, 1);
    }
    for pair in first.into_iter().chain(last) {
        add(pair, 1);
    }
    excerpts.sort_unstable_by_key(|(i, _)| *i);
    excerpts.into_iter().map(|(_, line)| line).collect()
}

pub(super) struct Line {
    pub text: String,
    pub summarized: bool,
}

const MIN_LINE: usize = 25;

fn candidate(
    row: &Value,
    room: usize,
    project: &impl Fn(&Value) -> Value,
    shorten_to: Option<usize>,
) -> Option<Line> {
    // When refilling a compact envelope, leave large rows for the next
    // delivery if even an empty excerpt would not fit. Small complete rows
    // still get a chance. Never skip projection in the full-context pass.
    if room < MIN_LINE || (shorten_to.is_some() && room < 64 && text(&row["body"]).len() > room) {
        return None;
    }
    let public = project(row);
    let can_shorten = row["source"] != "material"
        && !row["acceptedMaterial"].is_object()
        && row["materialIssue"].is_null();
    let max = if can_shorten {
        room.min(shorten_to.unwrap_or(room))
    } else {
        room
    };
    if text(&public["text"]).len() <= max {
        let line = public.to_string();
        if line.len() <= max {
            return Some(Line {
                text: line,
                summarized: false,
            });
        }
    }
    if can_shorten && shorten_to.is_some() {
        return shorten(&public, max).map(|text| Line {
            text,
            summarized: true,
        });
    }
    None
}

pub(super) fn lines(
    delta: &[&Value],
    project: &impl Fn(&Value) -> Value,
    available: usize,
    compact: bool,
    attempted_through: Option<(&str, &str)>,
) -> Vec<Option<Line>> {
    let mut remaining = available;
    let mut lines: Vec<_> = (0..delta.len()).map(|_| None).collect();
    if remaining < MIN_LINE {
        return lines;
    }
    // Project only candidates that could fit. Omitted bodies can be megabytes
    // of code, and none of their text or paths belong in the receipt.
    let mut overflow = false;
    for (i, row) in delta.iter().enumerate().rev() {
        if let Some(line) = candidate(row, remaining.saturating_sub(1), project, None) {
            remaining -= line.text.len() + 1;
            lines[i] = Some(line);
        } else {
            overflow = true;
            if compact {
                break;
            }
        }
    }
    if !overflow || !compact {
        return lines;
    }
    lines.fill_with(|| None);
    remaining = available;
    // Reserve the newest request before shortening older examples. Account
    // for the projected JSON, including escaping, and its line separator.
    let request = delta.iter().rposition(|row| {
        row["role"] == "user"
            && row["source"] != "material"
            && !row["acceptedMaterial"].is_object()
            && row["materialIssue"].is_null()
    });
    if let Some(i) = request {
        if let Some(line) = candidate(delta[i], remaining - 1, project, None) {
            remaining -= line.text.len() + 1;
            lines[i] = Some(line);
        }
    }
    // A previous partial receipt for this same session leaves gaps eligible
    // for full delivery. Do not send the same clipped request on every turn.
    let take = |i: usize, room, cap| {
        let retry = delta[i]["role"] == "user"
            && attempted_through.is_some_and(|end| super::chronology(delta[i]) <= end);
        candidate(delta[i], room, project, (!retry).then_some(cap))
    };
    let recent = delta.len().saturating_sub(4);
    // Keep an early constraint alongside recent progress. Do not let a
    // long series of file changes displace both ends of a conversation.
    let mut earlier = remaining / 2;
    let first = delta[..recent].iter().position(|row| priority(row));
    for i in first.into_iter().chain((0..recent).rev()) {
        if earlier < 64 {
            break;
        }
        if lines[i].is_some() || !priority(delta[i]) {
            continue;
        }
        if let Some(line) = take(i, earlier - 1, 420) {
            earlier -= line.text.len() + 1;
            remaining -= line.text.len() + 1;
            lines[i] = Some(line);
        }
    }
    for i in (0..delta.len()).rev() {
        if remaining <= MIN_LINE {
            break;
        }
        if lines[i].is_some() {
            continue;
        }
        let max = if i >= recent { 2400 } else { 420 };
        if let Some(line) = take(i, remaining - 1, max) {
            remaining -= line.text.len() + 1;
            lines[i] = Some(line);
        }
    }
    lines
}
