//! Myers' O(ND) line differ with the linear-space middle-snake refinement.
//!
//! Three properties are load-bearing here, and each one is a distinct piece of
//! the implementation:
//!
//! * **Minimality** comes from the greedy D-path search. For each edit budget
//!   `d` the furthest-reaching path on every diagonal is extended by one edit;
//!   the first budget whose forward and backward searches overlap is the true
//!   edit distance. Nothing about the result depends on how the lines look, so
//!   a rename and a reindent produce the same script shape.
//! * **Linear memory** comes from the middle-snake split. Retaining the V array
//!   of every `d` would cost O(N·D) — on a 200k-line file with a large edit
//!   that is gigabytes. Instead each subproblem is split at a vertex the
//!   optimal path provably crosses, and only two diagonal vectors are ever
//!   live. Those two vectors are allocated once and reused by every subproblem.
//! * **Boundedness** comes from [`crate::limits::TextLimits::max_diff_edit_distance`].
//!   Past that budget the differ stops trying to prove minimality and reports a
//!   whole-file replacement with `degraded` set, which is a true statement about
//!   the documents rather than a refusal to answer.
//!
//! The divide-and-conquer runs on an explicit work stack. Recursion would put a
//! frame per split, and split depth is driven by the input, so a pathological
//! pair could overflow the thread stack — a crash, not a typed error. The stack
//! is a `Vec`; running out of it is an allocation failure like any other.
//!
//! One deviation from the textbook formulation is deliberate. A candidate
//! vertex that would leave the edit grid (`x > N` or `y > M`) is discarded
//! rather than stored. The textbook relies on such a vertex never being reached
//! by the overlap test; discarding it makes every stored value a real vertex,
//! so an overlap can only ever be reported where two real paths meet, and the
//! returned split point is always inside the grid.

use std::ops::Range;

use crate::diff::{DiffOp, DiffOptions, DiffStats, LineKey};
use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;

/// Diffs two documents that have already been split into lines.
///
/// Lines are compared byte-exactly: two lines that differ only in trailing
/// whitespace are a change. That is the honest default for source code, where
/// trailing whitespace is a real edit that a reviewer may want to see; callers
/// who want it ignored say so through [`diff_lines_with`] rather than getting a
/// silently lossy comparison.
///
/// The caller supplies the split because the line splitter already owns the
/// newline question. Re-splitting here would be a second answer that can
/// disagree with the first, and a diff whose line numbering disagrees with the
/// document's is worse than no diff.
///
/// Fails with [`crate::TextErrorCode::LimitExceeded`] when either side has more
/// lines than [`TextLimits::max_lines`] or carries a line longer than
/// [`TextLimits::max_line_bytes`]. It does **not** fail when the edit distance
/// exceeds [`TextLimits::max_diff_edit_distance`]: see [`diff_keys`].
pub fn diff_lines(
    old: &[&str],
    new: &[&str],
    limits: &TextLimits,
) -> TextResult<(Vec<DiffOp>, DiffStats)> {
    check_side(old.iter().map(|line| line.len()), old.len(), limits)?;
    check_side(new.iter().map(|line| line.len()), new.len(), limits)?;
    Ok(diff_slices(old, new, limits))
}

/// Diffs two documents under comparison options.
///
/// The normalization the options describe is materialized once per line as a
/// [`LineKey`] before the search starts. Normalizing inside the comparison loop
/// would turn an O(ND) algorithm into O(ND·L) — the inner loop runs millions of
/// times on a large file, and each run would re-walk and re-allocate the line.
///
/// `options.patience` is not consulted here. This function is the Myers entry
/// point; choosing between Myers and patience is a caller's decision made once,
/// not a branch buried inside the algorithm that answers a different question
/// than its name promises. `options.context_lines` belongs to hunk grouping and
/// has no effect on an edit script.
pub fn diff_lines_with(
    old: &[&str],
    new: &[&str],
    options: &DiffOptions,
    limits: &TextLimits,
) -> TextResult<(Vec<DiffOp>, DiffStats)> {
    if !normalizes(options) {
        // The identity key is the line itself; skipping the copy is free and
        // keeps the common path allocation-clean.
        return diff_lines(old, new, limits);
    }
    check_side(old.iter().map(|line| line.len()), old.len(), limits)?;
    check_side(new.iter().map(|line| line.len()), new.len(), limits)?;
    let old_keys = LineKey::build_all(old, options);
    let new_keys = LineKey::build_all(new, options);
    Ok(diff_slices(&old_keys, &new_keys, limits))
}

/// Diffs two documents that the caller has already reduced to comparison keys.
///
/// This is the primitive a heuristic differ drives: patience picks its own
/// anchors and then needs a minimal script for the gaps between them, and it
/// must not pay for a second normalization pass over lines it has already
/// keyed.
///
/// When the edit distance would exceed [`TextLimits::max_diff_edit_distance`]
/// this returns a degraded script — the common prefix and suffix as `Equal`,
/// everything between as one `Delete` plus one `Insert` — with
/// `DiffStats::degraded` set, instead of an error. The reason is what the
/// caller does next: a patch view that says "the middle of this file was
/// replaced" is true, reviewable, and applies correctly, while an error leaves
/// the user with nothing at exactly the moment the change was largest. A caller
/// that genuinely needs minimality checks the flag and refuses on its own
/// terms.
pub fn diff_keys(
    old: &[LineKey],
    new: &[LineKey],
    limits: &TextLimits,
) -> TextResult<(Vec<DiffOp>, DiffStats)> {
    check_side(old.iter().map(|key| key.0.len()), old.len(), limits)?;
    check_side(new.iter().map(|key| key.0.len()), new.len(), limits)?;
    Ok(diff_slices(old, new, limits))
}

/// Checks the canonical form every edit script in this crate must satisfy.
///
/// Hunk grouping, unified serialization and patch application all walk a script
/// with a running cursor and assume the ops are contiguous, non-empty, merged,
/// and that a replacement is spelled `Delete` then `Insert`. A script that
/// breaks any of those produces a patch that is subtly wrong rather than
/// obviously broken — off by one line, or with two hunks where there should be
/// one. Checking here turns that class of defect into a typed refusal at the
/// point it is introduced.
pub fn validate_script(ops: &[DiffOp], old_len: usize, new_len: usize) -> TextResult<()> {
    let mut old_cursor = 0usize;
    let mut new_cursor = 0usize;
    let mut previous: Option<&DiffOp> = None;
    for (index, op) in ops.iter().enumerate() {
        match *op {
            DiffOp::Equal { old, new, count } => {
                if count == 0 {
                    return Err(TextError::malformed_diff(format!("op {index} is an empty Equal")));
                }
                if old != old_cursor || new != new_cursor {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} starts at ({old}, {new}), expected ({old_cursor}, {new_cursor})"
                    )));
                }
                if matches!(previous, Some(DiffOp::Equal { .. })) {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} continues the previous Equal instead of merging with it"
                    )));
                }
            }
            DiffOp::Delete { old, count } => {
                if count == 0 {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} is an empty Delete"
                    )));
                }
                if old != old_cursor {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} starts at old line {old}, expected {old_cursor}"
                    )));
                }
                match previous {
                    Some(DiffOp::Delete { .. }) => {
                        return Err(TextError::malformed_diff(format!(
                            "op {index} continues the previous Delete instead of merging with it"
                        )));
                    }
                    Some(DiffOp::Insert { .. }) => {
                        return Err(TextError::malformed_diff(format!(
                            "op {index} deletes after an insert at the same position; Delete must come first"
                        )));
                    }
                    _ => {}
                }
            }
            DiffOp::Insert { new, count } => {
                if count == 0 {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} is an empty Insert"
                    )));
                }
                if new != new_cursor {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} starts at new line {new}, expected {new_cursor}"
                    )));
                }
                if matches!(previous, Some(DiffOp::Insert { .. })) {
                    return Err(TextError::malformed_diff(format!(
                        "op {index} continues the previous Insert instead of merging with it"
                    )));
                }
            }
        }
        old_cursor += op.old_len();
        new_cursor += op.new_len();
        previous = Some(op);
    }
    if old_cursor != old_len || new_cursor != new_len {
        return Err(TextError::malformed_diff(format!(
            "script covers ({old_cursor}, {new_cursor}) lines, documents have ({old_len}, {new_len})"
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// A forward diagonal with no reachable vertex at this edit budget. It loses
/// every `max`, so a neighbour never inherits a position that does not exist.
const FORWARD_MISSING: isize = -1;

/// The backward counterpart: it loses every `min`, and it can never satisfy an
/// overlap test against a real forward position.
const BACKWARD_MISSING: isize = isize::MAX;

fn normalizes(options: &DiffOptions) -> bool {
    options.ignore_trailing_whitespace
        || options.ignore_whitespace_runs
        || options.ignore_ascii_case
}

fn check_side(
    lengths: impl Iterator<Item = usize>,
    count: usize,
    limits: &TextLimits,
) -> TextResult<()> {
    limits.check_lines(count)?;
    for (index, bytes) in lengths.enumerate() {
        limits.check_line_bytes(bytes, index)?;
    }
    Ok(())
}

fn common_prefix<T: PartialEq>(old: &[T], new: &[T]) -> usize {
    old.iter().zip(new.iter()).take_while(|(a, b)| a == b).count()
}

fn common_suffix<T: PartialEq>(old: &[T], new: &[T]) -> usize {
    old.iter().rev().zip(new.iter().rev()).take_while(|(a, b)| a == b).count()
}

/// The whole pipeline: trim, search, canonicalize — or degrade.
///
/// Trimming first is what makes the common case nearly free. A one-line edit in
/// a 10k-line file leaves a 1x1 search after the prefix and suffix are gone, so
/// the O(ND) machinery never runs on the 9999 lines nobody touched.
fn diff_slices<T: PartialEq>(
    old: &[T],
    new: &[T],
    limits: &TextLimits,
) -> (Vec<DiffOp>, DiffStats) {
    let old_len = old.len();
    let new_len = new.len();
    let prefix = common_prefix(old, new);
    let suffix = common_suffix(&old[prefix..], &new[prefix..]);
    let core_old = prefix..old_len - suffix;
    let core_new = prefix..new_len - suffix;

    let mut deleted = vec![false; old_len];
    let mut inserted = vec![false; new_len];

    let complete = if core_old.is_empty() || core_new.is_empty() {
        // One side of the change is empty, so there is nothing to align: the
        // whole core is a pure insertion or a pure deletion.
        deleted[core_old].fill(true);
        inserted[core_new].fill(true);
        true
    } else {
        split_and_mark(old, new, core_old, core_new, &mut deleted, &mut inserted, limits)
    };

    let ops = if complete {
        canonical_ops(&deleted, &inserted)
    } else {
        degraded_ops(old_len, new_len, prefix, suffix)
    };
    let mut stats = DiffStats::from_ops(&ops);
    stats.degraded = !complete;
    (ops, stats)
}

/// Marks every changed line by splitting the problem at middle snakes until
/// only trivial subproblems remain. Returns false when the edit budget (or the
/// defensive split budget) ran out, in which case the marks are meaningless and
/// the caller degrades.
///
/// Marks rather than ops: the work stack visits subproblems in an order that
/// has nothing to do with document order, and appending ops in visit order
/// would produce a scrambled script that then needs sorting. Two bit vectors
/// are order-free, and a single left-to-right pass over them is where the
/// canonical form is imposed.
fn split_and_mark<T: PartialEq>(
    old: &[T],
    new: &[T],
    core_old: Range<usize>,
    core_new: Range<usize>,
    deleted: &mut [bool],
    inserted: &mut [bool],
    limits: &TextLimits,
) -> bool {
    let edit_cap = limits.max_diff_edit_distance;
    let span = core_old.len() + core_new.len();
    // Half the edit budget, because each search step spends one edit at each
    // end; `span` bounds it for small inputs so tiny diffs allocate tiny arrays.
    let d_bound = edit_cap.div_ceil(2).min(span.div_ceil(2) + 1);
    // Diagonals touched are bounded both by the document shape and by how far
    // the search may travel from the centre diagonal, which is `delta` and is
    // itself no larger than the edit budget for any non-degraded diff.
    let reach = (core_old.len().max(core_new.len()) + 2).min(edit_cap + d_bound + 2);
    let mut forward = DiagonalBand::new(reach, FORWARD_MISSING);
    let mut backward = DiagonalBand::new(reach, BACKWARD_MISSING);

    // Every split consumes at least one edit and the two halves inherit at most
    // half the remaining distance each, so the number of splits cannot exceed
    // the edit distance. The budget is belt and braces: a bug that failed to
    // shrink a subproblem would spin forever without it.
    let split_budget = 2 * edit_cap.min(span) + 8;
    let mut splits = 0usize;

    let mut stack = vec![(core_old, core_new)];
    while let Some((mut a, mut b)) = stack.pop() {
        let head = common_prefix(&old[a.clone()], &new[b.clone()]);
        a.start += head;
        b.start += head;
        let tail = common_suffix(&old[a.clone()], &new[b.clone()]);
        a.end -= tail;
        b.end -= tail;

        if a.is_empty() {
            inserted[b].fill(true);
            continue;
        }
        if b.is_empty() {
            deleted[a].fill(true);
            continue;
        }

        splits += 1;
        if splits > split_budget {
            return false;
        }
        let Some((x, y)) = find_middle_snake(
            &old[a.clone()],
            &new[b.clone()],
            &mut forward,
            &mut backward,
            d_bound,
            edit_cap,
        ) else {
            return false;
        };
        // Both halves are strictly smaller: the split point is never a corner
        // of the subproblem, which is what guarantees this loop terminates.
        stack.push((a.start + x..a.end, b.start + y..b.end));
        stack.push((a.start..a.start + x, b.start..b.start + y));
    }
    true
}

/// Finds a vertex that some shortest edit path is guaranteed to pass through,
/// by running the forward and backward greedy searches one edit at a time until
/// they overlap.
///
/// Returning a single vertex rather than the whole snake keeps the caller
/// trivial: the two halves are diffed independently, and the snake itself
/// reappears as the common prefix of the second half, where the trimming loop
/// consumes it for free.
///
/// Returns `None` when no overlap is found inside `d_bound` steps or when the
/// distance it would report exceeds `edit_cap`. Both mean the same thing to the
/// caller — this diff is not worth proving minimal.
fn find_middle_snake<T: PartialEq>(
    old: &[T],
    new: &[T],
    forward: &mut DiagonalBand,
    backward: &mut DiagonalBand,
    d_bound: usize,
    edit_cap: usize,
) -> Option<(usize, usize)> {
    let n = old.len() as isize;
    let m = new.len() as isize;
    debug_assert!(n > 0 && m > 0, "callers trim empty sides before searching");

    // Diagonals outside [-m, n] hold no vertex at all. Clamping the band there
    // is what keeps the search from wandering off the grid and what bounds the
    // diagonal vectors to the document, not to the edit budget.
    let dmin = -m;
    let dmax = n;
    let delta = n - m;
    let odd = delta & 1 != 0;
    let d_bound = d_bound.min((old.len() + new.len()) / 2 + 2) as isize;

    forward.set(0, 0);
    backward.set(delta, n);
    let (mut fmin, mut fmax) = (0isize, 0isize);
    let (mut bmin, mut bmax) = (delta, delta);

    let mut c: isize = 1;
    while c <= d_bound {
        // Widen the forward band by one diagonal in each direction, or shrink it
        // when the grid edge is already reached. The sentinel write is what lets
        // the recurrence read a neighbour unconditionally.
        if fmin > dmin {
            fmin -= 1;
            forward.set(fmin - 1, FORWARD_MISSING);
        } else {
            fmin += 1;
        }
        if fmax < dmax {
            fmax += 1;
            forward.set(fmax + 1, FORWARD_MISSING);
        } else {
            fmax -= 1;
        }

        let mut k = fmax;
        while k >= fmin {
            let mut x = FORWARD_MISSING;
            // A deletion: step right from the furthest reach on diagonal k-1.
            // The candidate vertex is (from_left + 1, from_left + 1 - k), and
            // both of its coordinates have to stay inside the grid.
            let from_left = forward.get(k - 1);
            if from_left >= 0 && from_left < n && from_left < m + k {
                x = from_left + 1;
            }
            // An insertion: step down from the furthest reach on diagonal k+1,
            // which keeps x and moves y one row further.
            let from_above = forward.get(k + 1);
            if from_above >= 0 && from_above <= n && from_above <= m + k && from_above > x {
                x = from_above;
            }
            if x < 0 {
                forward.set(k, FORWARD_MISSING);
                k -= 2;
                continue;
            }
            let mut y = x - k;
            while x < n && y < m && old[x as usize] == new[y as usize] {
                x += 1;
                y += 1;
            }
            forward.set(k, x);
            // With an odd delta the two searches can only meet during a forward
            // step, against a backward path one step shorter.
            if odd && bmin <= k && k <= bmax && backward.get(k) <= x {
                let distance = (2 * c - 1) as usize;
                return (distance <= edit_cap).then_some((x as usize, y as usize));
            }
            k -= 2;
        }

        if bmin > dmin {
            bmin -= 1;
            backward.set(bmin - 1, BACKWARD_MISSING);
        } else {
            bmin += 1;
        }
        if bmax < dmax {
            bmax += 1;
            backward.set(bmax + 1, BACKWARD_MISSING);
        } else {
            bmax -= 1;
        }

        let mut k = bmax;
        while k >= bmin {
            let mut x = BACKWARD_MISSING;
            // An insertion, walked backwards: step up from diagonal k-1, which
            // keeps x. `x >= k` is the same statement as `y >= 0`: a stored
            // value is always a real vertex, so only the far edge needs a test.
            let from_below = backward.get(k - 1);
            if from_below < BACKWARD_MISSING && from_below >= k {
                x = from_below;
            }
            // A deletion, walked backwards: step left from diagonal k+1.
            let from_right = backward.get(k + 1);
            if from_right < BACKWARD_MISSING
                && from_right > 0
                && from_right > k
                && from_right - 1 < x
            {
                x = from_right - 1;
            }
            if x == BACKWARD_MISSING {
                backward.set(k, BACKWARD_MISSING);
                k -= 2;
                continue;
            }
            let mut y = x - k;
            while x > 0 && y > 0 && old[(x - 1) as usize] == new[(y - 1) as usize] {
                x -= 1;
                y -= 1;
            }
            backward.set(k, x);
            // With an even delta the meeting happens during a backward step,
            // against a forward path of the same length.
            if !odd && fmin <= k && k <= fmax && x <= forward.get(k) {
                let distance = (2 * c) as usize;
                return (distance <= edit_cap).then_some((x as usize, y as usize));
            }
            k -= 2;
        }

        c += 1;
    }
    None
}

/// Furthest-reaching positions indexed by edit-graph diagonal, which is
/// negative for the insertion side.
///
/// Out-of-range access answers with the "no vertex here" sentinel instead of
/// panicking. An index outside the band means the search would have had to
/// travel further from the centre diagonal than the edit budget allows, and the
/// honest consequence of that is a degraded diff — not a crash inside a kernel
/// the whole product calls.
struct DiagonalBand {
    cells: Vec<isize>,
    reach: isize,
    missing: isize,
}

impl DiagonalBand {
    fn new(reach: usize, missing: isize) -> Self {
        Self { cells: vec![missing; 2 * reach + 3], reach: reach as isize, missing }
    }

    #[inline]
    fn slot(&self, diagonal: isize) -> Option<usize> {
        let index = diagonal + self.reach + 1;
        if index < 0 {
            return None;
        }
        let index = index as usize;
        (index < self.cells.len()).then_some(index)
    }

    #[inline]
    fn get(&self, diagonal: isize) -> isize {
        match self.slot(diagonal) {
            Some(index) => self.cells[index],
            None => self.missing,
        }
    }

    #[inline]
    fn set(&mut self, diagonal: isize, value: isize) {
        if let Some(index) = self.slot(diagonal) {
            self.cells[index] = value;
        }
    }
}

/// Turns the per-line marks into the canonical op sequence.
///
/// Canonical means: no empty op, no two adjacent ops of the same kind, and a
/// replacement always spelled `Delete` then `Insert`. Runs are maximal by
/// construction here, which is cheaper and more reliable than emitting freely
/// and merging afterwards.
fn canonical_ops(deleted: &[bool], inserted: &[bool]) -> Vec<DiffOp> {
    let old_len = deleted.len();
    let new_len = inserted.len();
    let mut ops = Vec::new();
    let mut i = 0usize;
    let mut j = 0usize;
    while i < old_len || j < new_len {
        let mut equal = 0usize;
        while i + equal < old_len
            && j + equal < new_len
            && !deleted[i + equal]
            && !inserted[j + equal]
        {
            equal += 1;
        }
        if equal > 0 {
            ops.push(DiffOp::Equal { old: i, new: j, count: equal });
            i += equal;
            j += equal;
            continue;
        }
        // `j == old exhausted` and `i == new exhausted` keep this total: with
        // well-formed marks the remainder is already all-marked, and with
        // malformed marks it still terminates instead of spinning.
        let mut removed = 0usize;
        while i + removed < old_len && (deleted[i + removed] || j == new_len) {
            removed += 1;
        }
        let mut added = 0usize;
        while j + added < new_len && (inserted[j + added] || i == old_len) {
            added += 1;
        }
        if removed > 0 {
            ops.push(DiffOp::Delete { old: i, count: removed });
            i += removed;
        }
        if added > 0 {
            ops.push(DiffOp::Insert { new: j, count: added });
            j += added;
        }
    }
    ops
}

/// The script produced when the edit distance is past its budget: everything
/// between the shared prefix and suffix is one deletion and one insertion.
///
/// The prefix and suffix are kept because they are free — they were already
/// computed, they are certainly correct, and they are what stops "the file
/// changed" from meaning "every line moved" for a file with a stable header.
fn degraded_ops(old_len: usize, new_len: usize, prefix: usize, suffix: usize) -> Vec<DiffOp> {
    let mut ops = Vec::new();
    if prefix > 0 {
        ops.push(DiffOp::Equal { old: 0, new: 0, count: prefix });
    }
    let removed = old_len - suffix - prefix;
    let added = new_len - suffix - prefix;
    if removed > 0 {
        ops.push(DiffOp::Delete { old: prefix, count: removed });
    }
    if added > 0 {
        ops.push(DiffOp::Insert { new: prefix, count: added });
    }
    if suffix > 0 {
        ops.push(DiffOp::Equal { old: old_len - suffix, new: new_len - suffix, count: suffix });
    }
    ops
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::TextErrorCode;

    /// Applies a script to `old`, taking inserted material from `new`. This is
    /// the property that matters: a script that does not rebuild `new` exactly
    /// is a wrong script no matter how short it is.
    fn reconstruct<'a>(old: &[&'a str], new: &[&'a str], ops: &[DiffOp]) -> Vec<&'a str> {
        let mut out = Vec::new();
        for op in ops {
            match *op {
                DiffOp::Equal { old: at, count, .. } => out.extend_from_slice(&old[at..at + count]),
                DiffOp::Delete { .. } => {}
                DiffOp::Insert { new: at, count } => out.extend_from_slice(&new[at..at + count]),
            }
        }
        out
    }

    /// The minimal edit distance, computed by the O(NM) DP nobody would ship but
    /// everybody should test against.
    fn dp_distance(old: &[&str], new: &[&str]) -> usize {
        let mut prev = vec![0usize; new.len() + 1];
        let mut cur = vec![0usize; new.len() + 1];
        for old_line in old {
            cur[0] = 0;
            for (j, new_line) in new.iter().enumerate() {
                cur[j + 1] =
                    if old_line == new_line { prev[j] + 1 } else { prev[j + 1].max(cur[j]) };
            }
            std::mem::swap(&mut prev, &mut cur);
        }
        let lcs = prev[new.len()];
        (old.len() - lcs) + (new.len() - lcs)
    }

    /// Diffs, then asserts every invariant that must hold for every input.
    fn check(old: &[&str], new: &[&str]) -> (Vec<DiffOp>, DiffStats) {
        let (ops, stats) = diff_lines(old, new, &TextLimits::DEFAULT).expect("diff");
        validate_script(&ops, old.len(), new.len()).expect("canonical script");
        assert_eq!(reconstruct(old, new, &ops), new, "reconstruction mismatch");
        assert!(!stats.degraded, "unexpected degradation");
        assert_eq!(stats.equal_lines + stats.deleted_lines, old.len());
        assert_eq!(stats.equal_lines + stats.inserted_lines, new.len());
        assert_eq!(
            stats.changed_lines(),
            dp_distance(old, new),
            "script is not minimal for {old:?} -> {new:?}"
        );
        (ops, stats)
    }

    struct Lcg(u64);

    impl Lcg {
        fn step(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            self.0 >> 33
        }

        fn below(&mut self, bound: usize) -> usize {
            (self.step() % bound as u64) as usize
        }
    }

    const ALPHABET: [&str; 4] = ["alpha", "beta", "gamma", "delta"];

    // -- happy path ---------------------------------------------------------

    #[test]
    fn identical_documents_collapse_to_one_equal() {
        let doc: &[&str] = &["one", "two", "three"];
        let (ops, stats) = check(doc, doc);
        assert_eq!(ops, vec![DiffOp::Equal { old: 0, new: 0, count: 3 }]);
        assert!(stats.is_identical());
    }

    #[test]
    fn both_sides_empty_produces_no_ops() {
        let empty: &[&str] = &[];
        let (ops, stats) = check(empty, empty);
        assert!(ops.is_empty());
        assert_eq!(stats, DiffStats::default());
    }

    #[test]
    fn empty_old_is_pure_insertion() {
        let (ops, stats) = check(&[], &["a", "b"]);
        assert_eq!(ops, vec![DiffOp::Insert { new: 0, count: 2 }]);
        assert_eq!(stats.inserted_lines, 2);
    }

    #[test]
    fn empty_new_is_pure_deletion() {
        let (ops, stats) = check(&["a", "b"], &[]);
        assert_eq!(ops, vec![DiffOp::Delete { old: 0, count: 2 }]);
        assert_eq!(stats.deleted_lines, 2);
    }

    #[test]
    fn changed_middle_line_is_delete_then_insert() {
        let (ops, _) = check(&["a", "b", "c"], &["a", "x", "c"]);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 1 },
                DiffOp::Delete { old: 1, count: 1 },
                DiffOp::Insert { new: 1, count: 1 },
                DiffOp::Equal { old: 2, new: 2, count: 1 },
            ]
        );
    }

    #[test]
    fn complete_replacement_has_no_equal_ops() {
        let (ops, _) = check(&["a", "b", "c"], &["x", "y"]);
        assert_eq!(
            ops,
            vec![DiffOp::Delete { old: 0, count: 3 }, DiffOp::Insert { new: 0, count: 2 }]
        );
    }

    #[test]
    fn interleaved_changes_stay_separate_ops() {
        let (ops, _) = check(&["a", "b", "c", "d", "e"], &["a", "B", "c", "D", "e"]);
        assert_eq!(ops.len(), 7);
        assert_eq!(ops[0], DiffOp::Equal { old: 0, new: 0, count: 1 });
        assert_eq!(ops[1], DiffOp::Delete { old: 1, count: 1 });
        assert_eq!(ops[2], DiffOp::Insert { new: 1, count: 1 });
    }

    #[test]
    fn moved_block_is_expressed_as_delete_plus_insert() {
        let (ops, stats) = check(&["a", "b", "c", "d"], &["c", "d", "a", "b"]);
        assert_eq!(
            stats.changed_lines(),
            dp_distance(&["a", "b", "c", "d"], &["c", "d", "a", "b"])
        );
        assert!(ops.iter().any(|op| matches!(op, DiffOp::Insert { .. })));
    }

    // -- trimming is what makes big files cheap -----------------------------

    #[test]
    fn one_inserted_line_in_a_ten_thousand_line_file_is_three_ops() {
        let owned: Vec<String> = (0..10_000).map(|i| format!("line {i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut new = old.clone();
        new.insert(5_000, "inserted");

        let (ops, stats) = check(&old, &new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 5_000 },
                DiffOp::Insert { new: 5_000, count: 1 },
                DiffOp::Equal { old: 5_000, new: 5_001, count: 5_000 },
            ]
        );
        assert_eq!(stats.changed_lines(), 1);
    }

    #[test]
    fn one_changed_line_in_a_ten_thousand_line_file_is_four_ops() {
        let owned: Vec<String> = (0..10_000).map(|i| format!("line {i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut new = old.clone();
        new[5_000] = "changed";

        let (ops, _) = check(&old, &new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 5_000 },
                DiffOp::Delete { old: 5_000, count: 1 },
                DiffOp::Insert { new: 5_000, count: 1 },
                DiffOp::Equal { old: 5_001, new: 5_001, count: 4_999 },
            ]
        );
    }

    #[test]
    fn five_thousand_lines_with_a_different_middle() {
        let owned: Vec<String> = (0..5_000).map(|i| format!("row {i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut new = old.clone();
        new[2_500] = "row 2500 (edited)";

        let (ops, stats) = check(&old, &new);
        assert_eq!(ops.len(), 4);
        assert_eq!(stats.equal_lines, 4_999);
        assert_eq!(stats.changed_lines(), 2);
    }

    #[test]
    fn change_at_the_very_first_line() {
        let (ops, _) = check(&["a", "b", "c"], &["z", "b", "c"]);
        assert_eq!(
            ops,
            vec![
                DiffOp::Delete { old: 0, count: 1 },
                DiffOp::Insert { new: 0, count: 1 },
                DiffOp::Equal { old: 1, new: 1, count: 2 },
            ]
        );
    }

    #[test]
    fn change_at_the_very_last_line() {
        let (ops, _) = check(&["a", "b", "c"], &["a", "b", "z"]);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 2 },
                DiffOp::Delete { old: 2, count: 1 },
                DiffOp::Insert { new: 2, count: 1 },
            ]
        );
    }

    #[test]
    fn prefix_and_suffix_cannot_claim_the_same_line() {
        // "a" is both a prefix and a suffix candidate; counting it twice would
        // produce a negative-length core.
        let (ops, _) = check(&["a"], &["a", "a"]);
        assert_eq!(
            ops,
            vec![DiffOp::Equal { old: 0, new: 0, count: 1 }, DiffOp::Insert { new: 1, count: 1 },]
        );
        let (ops, _) = check(&["a", "a"], &["a"]);
        assert_eq!(
            ops,
            vec![DiffOp::Equal { old: 0, new: 0, count: 1 }, DiffOp::Delete { old: 1, count: 1 },]
        );
    }

    #[test]
    fn repeated_identical_lines_trim_to_a_tail_deletion() {
        let old = vec!["x"; 500];
        let new = vec!["x"; 300];
        let (ops, _) = check(&old, &new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 300 },
                DiffOp::Delete { old: 300, count: 200 },
            ]
        );
    }

    // -- Unicode ------------------------------------------------------------

    #[test]
    fn multibyte_lines_diff_by_content_not_by_byte_length() {
        let old: &[&str] = &["héllo", "日本語のテキスト", "ok"];
        let new: &[&str] = &["héllo", "日本語のテスト", "ok"];
        let (ops, _) = check(old, new);
        assert_eq!(ops.len(), 4);
    }

    #[test]
    fn combining_mark_is_not_the_precomposed_character() {
        let old: &[&str] = &["cafe\u{301}"];
        let new: &[&str] = &["café"];
        let (ops, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(
            ops,
            vec![DiffOp::Delete { old: 0, count: 1 }, DiffOp::Insert { new: 0, count: 1 }]
        );
    }

    #[test]
    fn emoji_sequences_are_compared_whole() {
        let old: &[&str] = &["👨‍👩‍👧‍👦 family", "🙂", "tail"];
        let new: &[&str] = &["👨‍👩‍👧 family", "🙂", "tail"];
        let (_, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(stats.equal_lines, 2);
    }

    #[test]
    fn identical_emoji_documents_produce_no_change() {
        let doc: &[&str] = &["🧪", "🚀", "🧊"];
        let (_, stats) = check(doc, doc);
        assert!(stats.is_identical());
    }

    // -- CRLF ---------------------------------------------------------------

    #[test]
    fn carriage_return_is_a_real_difference_by_default() {
        let old: &[&str] = &["one\r", "two\r", "three\r"];
        let new: &[&str] = &["one", "two\r", "three\r"];
        let (_, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
    }

    #[test]
    fn ignoring_trailing_whitespace_absorbs_a_crlf_conversion() {
        let old: &[&str] = &["one\r", "two\r", "three\r"];
        let new: &[&str] = &["one", "two", "three"];
        let options = DiffOptions { ignore_trailing_whitespace: true, ..DiffOptions::DEFAULT };
        let (ops, stats) = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        validate_script(&ops, old.len(), new.len()).unwrap();
        assert!(stats.is_identical());
        assert_eq!(ops, vec![DiffOp::Equal { old: 0, new: 0, count: 3 }]);
    }

    // -- options ------------------------------------------------------------

    #[test]
    fn whitespace_run_collapsing_changes_the_alignment() {
        let old: &[&str] = &["let  x   =  1;", "keep"];
        let new: &[&str] = &["let x = 1;", "keep"];
        let (_, exact) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        assert_eq!(exact.changed_lines(), 2);

        let options = DiffOptions { ignore_whitespace_runs: true, ..DiffOptions::DEFAULT };
        let (ops, stats) = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        validate_script(&ops, old.len(), new.len()).unwrap();
        assert!(stats.is_identical());
    }

    #[test]
    fn ascii_case_folding_does_not_touch_non_ascii() {
        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let old: &[&str] = &["HELLO", "ÉCOLE"];
        let new: &[&str] = &["hello", "école"];
        let (ops, stats) = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        validate_script(&ops, old.len(), new.len()).unwrap();
        // Line 0 folds, line 1 does not: ASCII folding is the promise made.
        assert_eq!(stats.equal_lines, 1);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(ops[0], DiffOp::Equal { old: 0, new: 0, count: 1 });
    }

    #[test]
    fn combined_options_are_all_applied() {
        let options = DiffOptions {
            ignore_trailing_whitespace: true,
            ignore_whitespace_runs: true,
            ignore_ascii_case: true,
            ..DiffOptions::DEFAULT
        };
        let old: &[&str] = &["Fn   Main( )   ", "body"];
        let new: &[&str] = &["fn main( )", "body"];
        let (_, stats) = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        assert!(stats.is_identical());
    }

    #[test]
    fn options_without_normalization_match_the_plain_differ() {
        let old: &[&str] = &["a", "b", "c"];
        let new: &[&str] = &["a", "c", "d"];
        let plain = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        let with = diff_lines_with(old, new, &DiffOptions::DEFAULT, &TextLimits::DEFAULT).unwrap();
        assert_eq!(plain, with);
    }

    #[test]
    fn patience_flag_is_not_consulted_by_the_myers_entry_point() {
        let old: &[&str] = &["a", "b", "c"];
        let new: &[&str] = &["a", "x", "c"];
        let options = DiffOptions { patience: true, ..DiffOptions::DEFAULT };
        let (ops, _) = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        let (plain, _) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        assert_eq!(ops, plain);
    }

    #[test]
    fn diff_keys_agrees_with_the_line_entry_point() {
        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let old: &[&str] = &["Alpha", "beta", "GAMMA"];
        let new: &[&str] = &["alpha", "BETA", "delta"];
        let old_keys = LineKey::build_all(old, &options);
        let new_keys = LineKey::build_all(new, &options);
        let via_keys = diff_keys(&old_keys, &new_keys, &TextLimits::DEFAULT).unwrap();
        let via_lines = diff_lines_with(old, new, &options, &TextLimits::DEFAULT).unwrap();
        assert_eq!(via_keys, via_lines);
        assert_eq!(via_keys.1.equal_lines, 2);
    }

    // -- the reconstruction table -------------------------------------------

    fn table() -> Vec<(Vec<&'static str>, Vec<&'static str>)> {
        vec![
            (vec![], vec![]),
            (vec![], vec!["a"]),
            (vec!["a"], vec![]),
            (vec!["a"], vec!["a"]),
            (vec!["a"], vec!["b"]),
            (vec!["a", "b"], vec!["b", "a"]),
            (vec!["a", "b", "c"], vec!["a", "b", "c"]),
            (vec!["a", "b", "c"], vec!["a", "c"]),
            (vec!["a", "c"], vec!["a", "b", "c"]),
            (vec!["a", "b", "c"], vec!["c", "b", "a"]),
            (vec!["a", "a", "a"], vec!["a", "a", "a", "a"]),
            (vec!["a", "a", "a", "a"], vec!["a"]),
            (vec!["x", "y", "z"], vec!["1", "2", "3"]),
            (vec!["k", "1", "2", "k"], vec!["k", "2", "1", "k"]),
            (vec!["head", "body", "tail"], vec!["head", "tail"]),
            (vec!["head", "tail"], vec!["head", "body", "tail"]),
            (vec!["1", "2", "3", "4", "5"], vec!["1", "3", "5"]),
            (vec!["1", "3", "5"], vec!["1", "2", "3", "4", "5"]),
            (vec!["a", "b", "a", "b", "a"], vec!["b", "a", "b", "a", "b"]),
            (vec!["dup", "dup", "dup"], vec!["dup", "other", "dup"]),
            (vec!["", "", ""], vec!["", "x", ""]),
            (vec!["  ", "\t", ""], vec!["", "\t", "  "]),
            (vec!["é", "ü", "ß"], vec!["e", "u", "s"]),
            (vec!["日", "本", "語"], vec!["日", "語"]),
            (vec!["🙂", "🙃"], vec!["🙃", "🙂"]),
            (vec!["a\r", "b\r"], vec!["a", "b"]),
            (vec!["only"], vec!["only", "only", "only"]),
            (vec!["p", "q", "r", "s", "t"], vec!["p", "Q", "r", "S", "t"]),
            (vec!["one", "two", "three", "four"], vec!["four", "three", "two", "one"]),
            (vec!["same"; 12], vec!["same"; 7]),
        ]
    }

    #[test]
    fn every_table_pair_reconstructs_and_stays_canonical() {
        for (old, new) in table() {
            check(&old, &new);
        }
    }

    #[test]
    fn table_pairs_are_stable_across_runs() {
        for (old, new) in table() {
            let first = diff_lines(&old, &new, &TextLimits::DEFAULT).unwrap();
            let second = diff_lines(&old, &new, &TextLimits::DEFAULT).unwrap();
            assert_eq!(first, second);
        }
    }

    #[test]
    fn five_thousand_line_pair_with_a_single_differing_middle_row() {
        let left: Vec<String> = (0..5_000).map(|i| format!("l{i}")).collect();
        let old: Vec<&str> = left.iter().map(String::as_str).collect();
        let mut new = old.clone();
        new[2_499] = "MIDDLE";
        let (ops, stats) = check(&old, &new);
        assert_eq!(ops.len(), 4);
        assert_eq!(stats.changed_lines(), 2);
    }

    // -- minimality against the reference DP --------------------------------

    #[test]
    fn exhaustive_binary_documents_up_to_four_lines_are_minimal() {
        fn documents() -> Vec<Vec<&'static str>> {
            let mut out = vec![Vec::new()];
            for len in 1..=4usize {
                for mask in 0..(1u32 << len) {
                    let doc: Vec<&str> = (0..len)
                        .map(|bit| if mask & (1 << bit) == 0 { "0" } else { "1" })
                        .collect();
                    out.push(doc);
                }
            }
            out
        }
        let docs = documents();
        for old in &docs {
            for new in &docs {
                check(old, new);
            }
        }
    }

    #[test]
    fn pseudo_random_small_documents_are_minimal() {
        let mut rng = Lcg(0x5eed_1234_9876_abcd);
        for _ in 0..1_500 {
            let old: Vec<&str> = (0..rng.below(9)).map(|_| ALPHABET[rng.below(3)]).collect();
            let new: Vec<&str> = (0..rng.below(9)).map(|_| ALPHABET[rng.below(3)]).collect();
            check(&old, &new);
        }
    }

    #[test]
    fn pseudo_random_lopsided_documents_are_minimal() {
        // Very unequal lengths push the diagonal band against the grid edge,
        // which is exactly where an off-by-one in the search shows up.
        let mut rng = Lcg(0xfeed_face_dead_beef);
        for _ in 0..300 {
            let old: Vec<&str> = (0..rng.below(41)).map(|_| ALPHABET[rng.below(4)]).collect();
            let new: Vec<&str> = (0..rng.below(6)).map(|_| ALPHABET[rng.below(4)]).collect();
            check(&old, &new);
            check(&new, &old);
        }
    }

    #[test]
    fn pseudo_random_medium_documents_exercise_the_split_recursion() {
        let mut rng = Lcg(0x0123_4567_89ab_cdef);
        for _ in 0..120 {
            let old: Vec<&str> = (0..rng.below(60)).map(|_| ALPHABET[rng.below(3)]).collect();
            let new: Vec<&str> = (0..rng.below(60)).map(|_| ALPHABET[rng.below(3)]).collect();
            let (_, stats) = check(&old, &new);
            let _ = stats;
        }
    }

    // -- adversarial --------------------------------------------------------

    #[test]
    fn fully_alternating_documents_still_reconstruct() {
        let old: Vec<&str> = (0..200).map(|i| if i % 2 == 0 { "a" } else { "b" }).collect();
        let new: Vec<&str> = (0..200).map(|i| if i % 2 == 0 { "b" } else { "a" }).collect();
        let (_, stats) = check(&old, &new);
        assert_eq!(stats.changed_lines(), dp_distance(&old, &new));
    }

    #[test]
    fn reversed_unique_documents_are_the_worst_case_and_stay_correct() {
        let owned: Vec<String> = (0..80).map(|i| format!("u{i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let new: Vec<&str> = old.iter().rev().copied().collect();
        check(&old, &new);
    }

    #[test]
    fn a_document_of_one_repeated_line_against_unique_lines() {
        let owned: Vec<String> = (0..120).map(|i| format!("q{i}")).collect();
        let unique: Vec<&str> = owned.iter().map(String::as_str).collect();
        let repeated = vec!["q0"; 120];
        check(&unique, &repeated);
        check(&repeated, &unique);
    }

    #[test]
    fn long_shared_blocks_between_changes() {
        let mut old: Vec<&str> = Vec::new();
        let mut new: Vec<&str> = Vec::new();
        for block in 0..8 {
            for _ in 0..50 {
                old.push("shared");
                new.push("shared");
            }
            if block % 2 == 0 {
                old.push("only-old");
            } else {
                new.push("only-new");
            }
        }
        check(&old, &new);
    }

    // -- degradation --------------------------------------------------------

    #[test]
    fn edit_distance_past_the_budget_degrades_instead_of_failing() {
        let left: Vec<String> = (0..60).map(|i| format!("old{i}")).collect();
        let right: Vec<String> = (0..60).map(|i| format!("new{i}")).collect();
        let old: Vec<&str> = left.iter().map(String::as_str).collect();
        let new: Vec<&str> = right.iter().map(String::as_str).collect();

        let (ops, stats) = diff_lines(&old, &new, &TextLimits::TINY).expect("no error");
        assert!(stats.degraded, "distance 120 must exceed the TINY budget of 64");
        validate_script(&ops, old.len(), new.len()).unwrap();
        assert_eq!(
            ops,
            vec![DiffOp::Delete { old: 0, count: 60 }, DiffOp::Insert { new: 0, count: 60 }]
        );
        assert_eq!(reconstruct(&old, &new, &ops), new);
    }

    #[test]
    fn a_degraded_script_still_keeps_the_shared_prefix_and_suffix() {
        let mut left = vec!["header".to_string(), "header2".to_string()];
        left.extend((0..60).map(|i| format!("old{i}")));
        left.push("footer".to_string());
        let mut right = vec!["header".to_string(), "header2".to_string()];
        right.extend((0..60).map(|i| format!("new{i}")));
        right.push("footer".to_string());
        let old: Vec<&str> = left.iter().map(String::as_str).collect();
        let new: Vec<&str> = right.iter().map(String::as_str).collect();

        let (ops, stats) = diff_lines(&old, &new, &TextLimits::TINY).unwrap();
        assert!(stats.degraded);
        validate_script(&ops, old.len(), new.len()).unwrap();
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 2 },
                DiffOp::Delete { old: 2, count: 60 },
                DiffOp::Insert { new: 2, count: 60 },
                DiffOp::Equal { old: 62, new: 62, count: 1 },
            ]
        );
        assert_eq!(reconstruct(&old, &new, &ops), new);
        assert_eq!(stats.equal_lines, 3);
    }

    #[test]
    fn a_diff_just_inside_the_budget_is_still_minimal() {
        // 30 deletions plus 30 insertions is exactly 60, under TINY's 64.
        let left: Vec<String> = (0..30).map(|i| format!("old{i}")).collect();
        let right: Vec<String> = (0..30).map(|i| format!("new{i}")).collect();
        let old: Vec<&str> = left.iter().map(String::as_str).collect();
        let new: Vec<&str> = right.iter().map(String::as_str).collect();
        let (ops, stats) = diff_lines(&old, &new, &TextLimits::TINY).unwrap();
        assert!(!stats.degraded);
        assert_eq!(stats.changed_lines(), 60);
        assert_eq!(reconstruct(&old, &new, &ops), new);
    }

    #[test]
    fn a_zero_edit_budget_degrades_every_real_change_but_not_equality() {
        let limits = TextLimits { max_diff_edit_distance: 0, ..TextLimits::DEFAULT };
        let (_, same) = diff_lines(&["a", "b"], &["a", "b"], &limits).unwrap();
        assert!(!same.degraded, "trimming alone answers an identical pair");

        let (ops, changed) = diff_lines(&["a", "b"], &["a", "c"], &limits).unwrap();
        assert!(changed.degraded);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 1 },
                DiffOp::Delete { old: 1, count: 1 },
                DiffOp::Insert { new: 1, count: 1 },
            ]
        );
    }

    #[test]
    fn the_budget_boundary_is_exact_for_an_even_distance() {
        let old: &[&str] = &["a", "b"];
        let new: &[&str] = &["x", "y"];
        // Distance is exactly 4: two deletions and two insertions.
        let inside = TextLimits { max_diff_edit_distance: 4, ..TextLimits::DEFAULT };
        let (_, stats) = diff_lines(old, new, &inside).unwrap();
        assert!(!stats.degraded, "a distance equal to the budget is inside it");

        let outside = TextLimits { max_diff_edit_distance: 3, ..TextLimits::DEFAULT };
        let (_, stats) = diff_lines(old, new, &outside).unwrap();
        assert!(stats.degraded);
    }

    #[test]
    fn the_budget_boundary_is_exact_for_an_odd_distance() {
        let old: &[&str] = &["a"];
        let new: &[&str] = &["x", "y"];
        // Distance is exactly 3: one deletion and two insertions.
        let inside = TextLimits { max_diff_edit_distance: 3, ..TextLimits::DEFAULT };
        let (_, stats) = diff_lines(old, new, &inside).unwrap();
        assert!(!stats.degraded);
        assert_eq!(stats.changed_lines(), 3);

        let outside = TextLimits { max_diff_edit_distance: 2, ..TextLimits::DEFAULT };
        let (_, stats) = diff_lines(old, new, &outside).unwrap();
        assert!(stats.degraded);
    }

    #[test]
    fn a_large_length_difference_fits_inside_a_generous_budget() {
        // The centre diagonal of the backward search sits at `old - new`, so a
        // lopsided pair pushes the diagonal vectors far from zero. Sizing them
        // off the edit budget alone would silently degrade this.
        let owned: Vec<String> = (0..600).map(|i| format!("line {i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let new: Vec<&str> = old.iter().take(20).copied().collect();
        let limits = TextLimits { max_diff_edit_distance: 1_000, ..TextLimits::DEFAULT };
        let (ops, stats) = diff_lines(&old, &new, &limits).unwrap();
        assert!(!stats.degraded);
        validate_script(&ops, old.len(), new.len()).unwrap();
        assert_eq!(reconstruct(&old, &new, &ops), new);
        assert_eq!(stats.changed_lines(), dp_distance(&old, &new));
    }

    #[test]
    fn a_pure_insertion_never_degrades_however_large() {
        // No alignment search is needed when one side of the core is empty, so
        // the edit budget is irrelevant: the answer is exact and cheap.
        let owned: Vec<String> = (0..200).map(|i| format!("n{i}")).collect();
        let new: Vec<&str> = owned.iter().map(String::as_str).collect();
        let (ops, stats) = diff_lines(&[], &new, &TextLimits::TINY).unwrap();
        assert!(!stats.degraded, "200 insertions dwarf the 64-edit budget");
        assert_eq!(ops, vec![DiffOp::Insert { new: 0, count: 200 }]);
    }

    // -- limits -------------------------------------------------------------

    #[test]
    fn too_many_lines_is_a_typed_refusal() {
        let owned: Vec<String> = (0..300).map(|i| i.to_string()).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let error = diff_lines(&old, &[], &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);

        let error = diff_lines(&[], &old, &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn an_oversized_line_is_refused_and_located() {
        let giant = "x".repeat(2_000);
        let old: &[&str] = &["ok", giant.as_str()];
        let error = diff_lines(old, &["ok"], &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert_eq!(error.line, Some(2));
    }

    #[test]
    fn limits_are_checked_before_keys_are_built() {
        let giant = "y".repeat(2_000);
        let old: &[&str] = &[giant.as_str()];
        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let error = diff_lines_with(old, &["y"], &options, &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn diff_keys_enforces_the_same_limits() {
        let keys: Vec<LineKey> = (0..300).map(|i| LineKey(i.to_string())).collect();
        let error = diff_keys(&keys, &[], &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);

        let long = vec![LineKey("z".repeat(2_000))];
        let error = diff_keys(&long, &[], &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert_eq!(error.line, Some(1));
    }

    #[test]
    fn a_line_exactly_at_the_byte_limit_is_accepted() {
        let edge = "e".repeat(TextLimits::TINY.max_line_bytes);
        let old: &[&str] = &[edge.as_str()];
        let (_, stats) = diff_lines(old, old, &TextLimits::TINY).unwrap();
        assert!(stats.is_identical());
    }

    #[test]
    fn a_document_exactly_at_the_line_limit_is_accepted() {
        let owned: Vec<String> = (0..TextLimits::TINY.max_lines).map(|i| i.to_string()).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let (_, stats) = diff_lines(&old, &old, &TextLimits::TINY).unwrap();
        assert!(stats.is_identical());
    }

    // -- the canonical-form validator ---------------------------------------

    #[test]
    fn validator_accepts_a_well_formed_script() {
        let ops = vec![
            DiffOp::Equal { old: 0, new: 0, count: 2 },
            DiffOp::Delete { old: 2, count: 1 },
            DiffOp::Insert { new: 2, count: 3 },
            DiffOp::Equal { old: 3, new: 5, count: 1 },
        ];
        validate_script(&ops, 4, 6).unwrap();
    }

    #[test]
    fn validator_rejects_an_empty_op() {
        for ops in [
            vec![DiffOp::Equal { old: 0, new: 0, count: 0 }],
            vec![DiffOp::Delete { old: 0, count: 0 }],
            vec![DiffOp::Insert { new: 0, count: 0 }],
        ] {
            let error = validate_script(&ops, 0, 0).unwrap_err();
            assert_eq!(error.code, TextErrorCode::MalformedDiff);
        }
    }

    #[test]
    fn validator_rejects_unmerged_neighbours() {
        let ops = vec![
            DiffOp::Equal { old: 0, new: 0, count: 1 },
            DiffOp::Equal { old: 1, new: 1, count: 1 },
        ];
        assert_eq!(validate_script(&ops, 2, 2).unwrap_err().code, TextErrorCode::MalformedDiff);

        let ops = vec![DiffOp::Delete { old: 0, count: 1 }, DiffOp::Delete { old: 1, count: 1 }];
        assert_eq!(validate_script(&ops, 2, 0).unwrap_err().code, TextErrorCode::MalformedDiff);

        let ops = vec![DiffOp::Insert { new: 0, count: 1 }, DiffOp::Insert { new: 1, count: 1 }];
        assert_eq!(validate_script(&ops, 0, 2).unwrap_err().code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn validator_rejects_insert_before_delete_at_one_position() {
        let ops = vec![DiffOp::Insert { new: 0, count: 1 }, DiffOp::Delete { old: 0, count: 1 }];
        let error = validate_script(&ops, 1, 1).unwrap_err();
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn validator_rejects_a_discontinuous_cursor() {
        let ops =
            vec![DiffOp::Equal { old: 0, new: 0, count: 1 }, DiffOp::Delete { old: 5, count: 1 }];
        assert_eq!(validate_script(&ops, 6, 1).unwrap_err().code, TextErrorCode::MalformedDiff);

        let ops = vec![DiffOp::Insert { new: 4, count: 1 }];
        assert_eq!(validate_script(&ops, 0, 5).unwrap_err().code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn validator_rejects_a_script_that_does_not_cover_the_documents() {
        let ops = vec![DiffOp::Equal { old: 0, new: 0, count: 1 }];
        let error = validate_script(&ops, 3, 1).unwrap_err();
        assert_eq!(error.code, TextErrorCode::MalformedDiff);
    }

    #[test]
    fn validator_accepts_the_empty_script_only_for_empty_documents() {
        validate_script(&[], 0, 0).unwrap();
        assert_eq!(validate_script(&[], 1, 0).unwrap_err().code, TextErrorCode::MalformedDiff);
    }
}
