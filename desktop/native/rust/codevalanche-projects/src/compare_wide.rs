//! Exact line counts for comparisons that do not fit the editable LCS table.
//! The displayed fragment is always read-only. Exceeding either work budget
//! yields no guessed rows or counts.
use serde_json::{json, Value};
use std::collections::HashMap;
use sha2::Sha256;

pub(super) fn line_key(line: &str, ignore: bool) -> String {
    if !ignore {
        return line.to_owned();
    }
    let mut key = String::new();
    for word in line.split_whitespace() {
        if !key.is_empty() { key.push(' '); }
        key.push_str(word);
    }
    key
}

// Preserve the historical digest (including the trailing separator) without
// allocating an array of strings for every line of an added/deleted file.
pub(super) fn content_id(content: &str) -> String {
    use sha2::Digest;
    let mut digest = Sha256::new();
    for line in content.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        digest.update(line.len().to_string());
        digest.update(b":");
        digest.update(line.as_bytes());
        digest.update(b";");
    }
    format!("{:x}", digest.finalize())
}

const MAX_LINES: usize = 32_768;
// Three u32s per match, below the small LCS table's peak storage on x64.
const MAX_MATCHES: usize = 128 * 1024;
const SAMPLE_PER_SIDE: usize = 20;

struct Link {
    old: u32,
    new: u32,
    previous: Option<std::num::NonZeroU32>,
}

// Hunt–Szymanski. Process matching new positions backwards so a line on
// the old side cannot extend its own subsequence. Backtrack one complete
// longest common subsequence before identifying any removed/added lines.
fn unmatched(old: &[String], new: &[String]) -> Option<(Vec<bool>, Vec<bool>)> {
    let mut locations = HashMap::<&str, Vec<usize>>::new();
    for (j, line) in new.iter().enumerate() {
        locations.entry(line).or_default().push(j);
    }
    let mut tails = Vec::<usize>::new();
    let mut links = Vec::<Link>::new();
    for (i, line) in old.iter().enumerate() {
        let Some(matches) = locations.get(line.as_str()) else { continue };
        if links.len() + matches.len() > MAX_MATCHES {
            return None;
        }
        for &j in matches.iter().rev() {
            let at = tails.partition_point(|&idx| links[idx].new < j as u32);
            let previous = at.checked_sub(1).and_then(|k| std::num::NonZeroU32::new(tails[k] as u32 + 1));
            if at == tails.len() {
                tails.push(links.len());
            } else {
                tails[at] = links.len();
            }
            links.push(Link { old: i as u32, new: j as u32, previous });
        }
    }
    let mut removed = vec![true; old.len()];
    let mut added = vec![true; new.len()];
    let mut tail = tails.last().copied();
    while let Some(idx) = tail {
        let link = &links[idx];
        removed[link.old as usize] = false;
        added[link.new as usize] = false;
        tail = link.previous.map(|n| n.get() as usize - 1);
    }
    Some((removed, added))
}

pub(super) fn compare(
    before: &str,
    after: &str,
    prefix: usize,
    old: usize,
    new: usize,
    ignore: bool,
    preview: &mut Vec<Value>,
) -> Option<(usize, usize)> {
    if old + new > MAX_LINES {
        return None;
    }
    let lines = |text: &str, count| text.lines().skip(prefix).take(count)
        .map(|line| line_key(line, ignore)).collect::<Vec<_>>();
    let (removed, added) = unmatched(&lines(before, old), &lines(after, new))?;
    let mut cursor = (0, 0);
    let mut left = before.lines().skip(prefix);
    let mut right = after.lines().skip(prefix);
    let (mut del, mut add) = (0, 0);
    let mut gap = false;
    while cursor.0 < old || cursor.1 < new {
        let (kind, line) = if removed.get(cursor.0) == Some(&true) {
            cursor.0 += 1;
            del += 1;
            ("remove", left.next()?)
        } else if added.get(cursor.1) == Some(&true) {
            cursor.1 += 1;
            add += 1;
            ("add", right.next()?)
        } else {
            cursor.0 += 1;
            cursor.1 += 1;
            left.next()?;
            right.next()?;
            gap = true;
            continue;
        };
        if (kind == "add" && add > SAMPLE_PER_SIDE) || (kind == "remove" && del > SAMPLE_PER_SIDE) {
            gap = true;
            continue;
        }
        if preview.len() + usize::from(gap) >= 2 * SAMPLE_PER_SIDE + 1 {
            continue;
        }
        if gap && !preview.is_empty() {
            preview.push(json!({"type":"context","value":"...","sourceLine":null}));
        }
        gap = false;
        let source = prefix + if kind == "add" { cursor.1 } else { cursor.0 };
        preview.push(json!({"type":kind,"value":line,"sourceLine":source}));
    }
    Some((add, del))
}
