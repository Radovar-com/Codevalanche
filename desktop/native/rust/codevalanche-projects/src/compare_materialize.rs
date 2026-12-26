//! Exact reconstruction of complete, reviewed text hunks.
use super::range_mismatch as mismatch;
use crate::ProjectsResult;
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) fn records(s: &str) -> Vec<&str> {
    // Match str::lines() coordinates but keep the exact terminators.
    s.split_inclusive('\n').collect()
}

fn line_text(record: &str) -> &str {
    // proposal has already excluded lone CRs.
    record.trim_end_matches(['\r', '\n'])
}

// A restored line can lack a separator only at EOF. Never erase a final
// empty line or join it to the next line when undoing an insertion/deletion.
fn restored_ending<'a>(source: &'a str, disk: &[&'a str], pos: usize, last: bool) -> &'a str {
    let pos = pos.min(disk.len().saturating_sub(1));
    let record = if last && !line_text(source).is_empty() {
        disk.last()
    } else {
        disk.get(pos)
            .filter(|s| s.ends_with('\n'))
            .or_else(|| pos.checked_sub(1).and_then(|i| disk.get(i)))
    };
    let record = record.copied().unwrap_or(source);
    &record[line_text(record).len()..]
}

pub(super) fn materialize(
    hunks: &[Value],
    b: &[&str],
    a: &[&str],
    choices: &BTreeMap<String, bool>,
) -> ProjectsResult<String> {
    let current = choices.values().any(|&keep| keep);
    let mut result = String::new();
    let gap = |out: &mut String, before: &[&str], after: &[&str]| -> ProjectsResult<()> {
        if before.len() != after.len() {
            return Err(mismatch());
        }
        for (&old, &new) in before.iter().zip(after) {
            if line_text(old) != line_text(new) {
                return Err(mismatch());
            }
            out.push_str(if current { new } else { old });
        }
        Ok(())
    };
    let (mut old, mut new) = (0, 0);
    for h in hunks {
        let coordinate = |key: &str| {
            h[key].as_u64().and_then(|n| usize::try_from(n).ok()).ok_or_else(mismatch)
        };
        let range = |start: usize, count: usize, cursor: usize, limit: usize| {
            let from = start.checked_sub(usize::from(count > 0)).ok_or_else(mismatch)?;
            let end = from.checked_add(count).ok_or_else(mismatch)?;
            if from < cursor || end > limit {
                return Err(mismatch());
            }
            Ok((from, end))
        };
        let (oi, old_end) = range(coordinate("oldStart")?, coordinate("oldCount")?, old, b.len())?;
        let (ni, new_end) = range(coordinate("newStart")?, coordinate("newCount")?, new, a.len())?;
        let id = h["id"].as_str().ok_or_else(mismatch)?;
        let keep = *choices.get(id).ok_or_else(mismatch)?;
        gap(&mut result, &b[old..oi], &a[new..ni])?;
        (old, new) = (old_end, new_end);
        if keep {
            result.extend(a[ni..new].iter().copied());
        } else if !current {
            result.extend(b[oi..old].iter().copied());
        } else {
            // Restore rejected text. Pair replacements by position within each
            // edit, resynchronizing on context even if the line counts differ.
            let (mut i, mut j) = (oi, ni);
            let rows = h["lines"].as_array().ok_or_else(mismatch)?;
            for (n, edit) in rows.split(|r| r["type"] == "context").enumerate() {
                let context = usize::from(n != 0);
                let removed = edit.iter().filter(|r| r["type"] == "remove").count();
                let added = edit.len() - removed;
                let end = j + context + added;
                if i + context + removed > old || end > new {
                    return Err(mismatch());
                }
                for k in 0..context + removed {
                    let source = b[i];
                    result.push_str(line_text(source));
                    result.push_str(restored_ending(source, a, (j + k).min(end), i + 1 == b.len()));
                    i += 1;
                }
                j = end;
            }
            if (i, j) != (old, new) {
                return Err(mismatch());
            }
        }
    }
    gap(&mut result, &b[old..], &a[new..])?;
    Ok(result)
}
