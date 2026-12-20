//! Unified patch output with a bounded edit search.
use std::fmt::Write as _;
const CONTEXT: usize = 3;
// At most 2047 * 2048 / 2 u32 values (< 8 MiB) in the traceback.
const MAX_EDITS: usize = 2047;
const MAX_LINES: usize = 200_000;
// A file creation or deletion is already one hunk. Very dense rewrites
// use the same path after peeling off matching lines at each end. No line
// table or edit trace is allocated here, even for millions of blank lines.
fn chunks(bytes: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
    bytes.split_inclusive(|&byte| byte == b'\n')
}

fn emit_chunk(sign: char, chunk: &[u8], out: &mut String) {
    match chunk.strip_suffix(b"\n") {
        Some(line) => emit(sign, line, false, out),
        None => emit(sign, chunk, true, out),
    }
}

fn replacement(before: &[u8], after: &[u8]) -> String {
    let (mut common, mut offset) = (0usize, 0usize);
    for (a, b) in chunks(before).zip(chunks(after)) {
        if a != b {
            break;
        }
        common += 1;
        offset += a.len();
    }
    let start = common.saturating_sub(CONTEXT);
    let context_begin: usize = chunks(&before[..offset]).take(start).map(<[u8]>::len).sum();
    let (old, new) = (&before[offset..], &after[offset..]);
    let mut tail = 0;
    for (a, b) in chunks(old).rev().zip(chunks(new).rev()) {
        if a != b {
            break;
        }
        tail += a.len();
    }
    let suffix = &old[old.len() - tail..];
    let (removed, added) = (&old[..old.len() - tail], &new[..new.len() - tail]);
    let context = common - start + chunks(suffix).take(CONTEXT).count();
    let a = range(start, chunks(removed).count() + context);
    let b = range(start, chunks(added).count() + context);
    let mut out = format!("@@ -{a} +{b} @@\n");
    for line in chunks(&before[context_begin..offset]) {
        emit_chunk(' ', line, &mut out);
    }
    for line in chunks(removed) {
        emit_chunk('-', line, &mut out);
    }
    for line in chunks(added) {
        emit_chunk('+', line, &mut out);
    }
    for line in chunks(suffix).take(CONTEXT) {
        emit_chunk(' ', line, &mut out);
    }
    out
}

fn lines(bytes: &[u8]) -> (Vec<&[u8]>, bool) {
    if bytes.is_empty() {
        return (Vec::new(), true);
    }
    let terminated = bytes.ends_with(b"\n");
    let body = if terminated {
        &bytes[..bytes.len() - 1]
    } else {
        bytes
    };
    (body.split(|b| *b == b'\n').collect(), terminated)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Op {
    Keep(usize, usize),
    Del(usize),
    Add(usize),
}
/// Myers' greedy O((N+M)D) shortest edit script.
fn edits(a: &[&[u8]], b: &[&[u8]]) -> Option<Vec<Op>> {
    let (n, m) = (a.len(), b.len());
    let max = (n + m).min(MAX_EDITS);
    let offset = max + 1;
    let mut v = vec![0usize; 2 * max + 3];
    if n.abs_diff(m) > max {
        return None;
    }
    let mut trace = Vec::new();
    let mut found = None;
    'outer: for d in 0..=max {
        // Only the d reachable diagonals of the preceding frontier are
        // needed for backtracking. The line budget makes u32 sufficient.
        if d > 0 {
            let previous: Vec<u32> = (offset + 1 - d..offset + d)
                .step_by(2)
                .map(|i| v[i] as u32)
                .collect();
            trace.push(previous.into_boxed_slice());
        }
        let d = d as isize;
        let mut k = -d;
        while k <= d {
            let idx = (k + offset as isize) as usize;
            let mut x = if k == -d || (k != d && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = (x as isize - k) as usize;
            while x < n && y < m && a[x] == b[y] {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            if x >= n && y >= m {
                found = Some(d as usize);
                break 'outer;
            }
            k += 2;
        }
    }
    let depth = found?;
    let mut ops = Vec::new();
    let (mut x, mut y) = (n as isize, m as isize);
    for d in (1..=depth as isize).rev() {
        let v = &trace[d as usize - 1];
        let k = x - y;
        let idx = |k: isize| ((k + d - 1) / 2) as usize;
        let prev_k = if k == -d || (k != d && v[idx(k - 1)] < v[idx(k + 1)]) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = v[idx(prev_k)] as isize;
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            ops.push(Op::Keep(x as usize, y as usize));
        }
        if x == prev_x {
            y -= 1;
            ops.push(Op::Add(y as usize));
        } else {
            x -= 1;
            ops.push(Op::Del(x as usize));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        ops.push(Op::Keep(x as usize, y as usize));
    }
    ops.reverse();
    // Git prints a change block's removals before its additions.
    let mut i = 0;
    while i < ops.len() {
        if matches!(ops[i], Op::Keep(..)) {
            i += 1;
            continue;
        }
        let end = ops[i..]
            .iter()
            .position(|op| matches!(op, Op::Keep(..)))
            .map_or(ops.len(), |n| i + n);
        ops[i..end].sort_by_key(|op| match *op {
            Op::Del(x) => (0, x),
            Op::Add(y) => (1, y),
            Op::Keep(..) => (2, 0),
        });
        i = end;
    }
    Some(ops)
}
fn emit(sign: char, line: &[u8], last_unterminated: bool, body: &mut String) {
    body.push(sign);
    body.push_str(&String::from_utf8_lossy(line));
    body.push('\n');
    if last_unterminated {
        body.push_str("\\ No newline at end of file\n");
    }
}
fn range(start: usize, count: usize) -> String {
    match count {
        0 => format!("{start},0"),
        1 => format!("{}", start + 1),
        _ => format!("{},{count}", start + 1),
    }
}
/// The hunks between two texts; empty when they are equal.
pub(super) fn hunks(before: &[u8], after: &[u8]) -> String {
    if before == after {
        return String::new();
    }
    if before.is_empty()
        || after.is_empty()
        || chunks(before)
            .chain(chunks(after))
            .take(MAX_LINES + 1)
            .count()
            > MAX_LINES
    {
        return replacement(before, after);
    }
    let (a, a_terminated) = lines(before);
    let (b, b_terminated) = lines(after);
    let Some(ops) = edits(&a, &b) else {
        return replacement(before, after);
    };
    let mut out = String::new();
    // A kept line whose final newline differs between the sides is a change.
    let differs = |op: &Op| match *op {
        Op::Keep(x, y) => {
            (x + 1 == a.len() && !a_terminated) != (y + 1 == b.len() && !b_terminated)
        }
        _ => true,
    };
    let changed: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter(|(_, op)| differs(op))
        .map(|(i, _)| i)
        .collect();
    let mut i = 0;
    let (mut scanned, mut oa, mut ob) = (0usize, 0usize, 0usize);
    while i < changed.len() {
        let start = changed[i].saturating_sub(CONTEXT);
        let mut end = changed[i];
        while i + 1 < changed.len() && changed[i + 1] <= end + 2 * CONTEXT + 1 {
            i += 1;
            end = changed[i];
        }
        let end = (end + CONTEXT + 1).min(ops.len());
        let slice = &ops[start..end];
        let (mut old_start, mut new_start) = (None, None);
        let (mut old_count, mut new_count) = (0, 0);
        // Position of the hunk on each side, even when one side is empty.
        for op in &ops[scanned..start] {
            match op {
                Op::Keep(..) => {
                    oa += 1;
                    ob += 1;
                }
                Op::Del(_) => oa += 1,
                Op::Add(_) => ob += 1,
            }
        }
        scanned = start;
        let mut body = String::new();
        for op in slice {
            match *op {
                Op::Keep(x, y) => {
                    old_start.get_or_insert(x);
                    new_start.get_or_insert(y);
                    old_count += 1;
                    new_count += 1;
                    let a_last = x + 1 == a.len() && !a_terminated;
                    let b_last = y + 1 == b.len() && !b_terminated;
                    if a_last != b_last {
                        emit('-', a[x], a_last, &mut body);
                        emit('+', b[y], b_last, &mut body);
                    } else {
                        emit(' ', a[x], a_last, &mut body);
                    }
                }
                Op::Del(x) => {
                    old_start.get_or_insert(x);
                    old_count += 1;
                    emit('-', a[x], x + 1 == a.len() && !a_terminated, &mut body);
                }
                Op::Add(y) => {
                    new_start.get_or_insert(y);
                    new_count += 1;
                    emit('+', b[y], y + 1 == b.len() && !b_terminated, &mut body);
                }
            }
        }
        let old = range(
            if old_count == 0 {
                oa
            } else {
                old_start.unwrap_or(oa)
            },
            old_count,
        );
        let new = range(
            if new_count == 0 {
                ob
            } else {
                new_start.unwrap_or(ob)
            },
            new_count,
        );
        let _ = writeln!(out, "@@ -{old} +{new} @@");
        out.push_str(&body);
        i += 1;
    }
    out
}
