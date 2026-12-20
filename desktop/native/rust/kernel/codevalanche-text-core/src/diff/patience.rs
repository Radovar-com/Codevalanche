//! The patience diff: the readable answer rather than the shortest one.
//!
//! Myers answers "what is the shortest edit script". When a block of a file
//! moves, the shortest script is often one no human can read: nothing stops the
//! search from aligning the moved block's braces, blank lines and boilerplate
//! against the boilerplate of whatever now occupies its place, and the result is
//! a scatter of one-line hunks describing an edit nobody made. The script is
//! minimal and still useless for review.
//!
//! Patience answers "what would a person say changed". It considers only lines
//! that occur *exactly once on each side* — a function signature, a section
//! marker, an import — takes the longest increasing subsequence of those matches
//! as anchors, and diffs the gaps between anchors independently. A line that
//! occurs a hundred times can never be an anchor, so no amount of shared
//! boilerplate can drag two unrelated regions into alignment, and a block that
//! moved stays whole. The price is minimality: the script is usually longer than
//! Myers'. That is the trade, and it belongs to the caller, which is why this is
//! a separate entry point rather than a flag buried in the Myers search.
//!
//! ## Shape of the computation
//!
//! One region is one subproblem: trim its shared prefix and suffix, find its
//! unique-common lines, keep the longest increasing subsequence of them, emit
//! those as `Equal`, and hand the gaps back to the same procedure. A gap with no
//! unique-common line has nothing left to anchor on and goes to
//! [`myers::diff_keys`], which is where minimality re-enters.
//!
//! The subproblems run on an explicit work stack, in document order: tasks are
//! pushed in reverse so popping yields the left-to-right sequence, and every op
//! is appended at the position it belongs. Recursion would put a frame per
//! nesting level, and nesting is driven by the input, so a pathological pair
//! could overflow the thread stack — a crash, not a typed error.
//!
//! ## Bounds
//!
//! Two independent caps, and neither one refuses to answer:
//!
//! * `MAX_ANCHOR_DEPTH` bounds the nesting. Regions at one depth are disjoint,
//!   so a level costs O(n log n) at most; the cap turns the total into a
//!   constant multiple of that, where an input whose uniqueness resolves one
//!   line at a time would otherwise cost O(n²).
//! * [`TextLimits::max_diff_edit_distance`] bounds how many regions get an
//!   anchor search at all, the same belt-and-braces role the split budget plays
//!   in Myers.
//!
//! Hitting either cap drops the *heuristic*, not the answer: the region goes
//! straight to Myers, which is minimal and correct, and only the readability of
//! that one region is lost. `DiffStats::degraded` therefore means exactly what
//! it means for Myers — some region's edit distance was past budget — and never
//! "patience gave up".

use std::collections::BTreeMap;
use std::ops::Range;

use crate::diff::{myers, DiffOp, DiffOptions, DiffStats, LineKey};
use crate::error::TextResult;
use crate::limits::TextLimits;

/// Diffs two documents already split into lines, anchoring on lines that occur
/// exactly once on each side.
///
/// Use this when the output will be *read* — a review pane, a patch a human
/// approves. Use [`myers::diff_lines_with`] when the output will be *measured*,
/// because patience makes no minimality promise: on a moved block it deliberately
/// pays extra deleted and inserted lines to keep the block contiguous.
///
/// `options` supplies the comparison keys, exactly as it does for Myers, and
/// they are materialized once per line before the search: patience has to index
/// lines by the key to count occurrences, and an anchor found under one notion
/// of equality that the gap differ then compares under another would produce a
/// script that does not reconstruct.
///
/// `options.patience` is not consulted. This *is* the patience entry point;
/// re-reading the flag here would let a caller ask for patience and get Myers.
///
/// Fails with [`crate::TextErrorCode::LimitExceeded`] when either side exceeds
/// [`TextLimits::max_lines`] or carries a line longer than
/// [`TextLimits::max_line_bytes`]. Exceeding
/// [`TextLimits::max_diff_edit_distance`] is not a failure: see the module docs.
pub fn diff_lines_patience(
    old: &[&str],
    new: &[&str],
    options: &DiffOptions,
    limits: &TextLimits,
) -> TextResult<(Vec<DiffOp>, DiffStats)> {
    check_side(old, limits)?;
    check_side(new, limits)?;
    let old_keys = LineKey::build_all(old, options);
    let new_keys = LineKey::build_all(new, options);
    let (ops, degraded) = build_script(&old_keys, &new_keys, limits)?;
    let mut stats = DiffStats::from_ops(&ops);
    stats.degraded = degraded;
    Ok((ops, stats))
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/// The deepest nesting of anchor searches before a region is handed to Myers.
///
/// A line duplicated across a whole document can be unique inside one gap of it,
/// so uniqueness genuinely resolves as the regions shrink and re-anchoring is
/// worth doing. But each level only guarantees one anchor consumed, so a
/// document engineered to reveal one unique line at a time would run n levels of
/// O(n) scanning. Thirty-two levels of nested uniqueness is past anything a real
/// file exhibits; past it the scan has stopped paying for itself.
const MAX_ANCHOR_DEPTH: usize = 32;

/// A pending piece of the answer, held on the work stack in document order.
enum Task {
    /// A span of both documents still to be aligned.
    Region { old: Range<usize>, new: Range<usize>, depth: usize },
    /// Lines already known to match: an anchor, or a trimmed prefix/suffix.
    Equal { old: usize, new: usize, count: usize },
}

fn check_side(lines: &[&str], limits: &TextLimits) -> TextResult<()> {
    limits.check_lines(lines.len())?;
    for (index, line) in lines.iter().enumerate() {
        limits.check_line_bytes(line.len(), index)?;
    }
    Ok(())
}

fn common_prefix(old: &[LineKey], new: &[LineKey]) -> usize {
    old.iter().zip(new.iter()).take_while(|(a, b)| a == b).count()
}

fn common_suffix(old: &[LineKey], new: &[LineKey]) -> usize {
    old.iter().rev().zip(new.iter().rev()).take_while(|(a, b)| a == b).count()
}

/// Drives the work stack until every region has produced its ops.
///
/// Returns the script and whether any Myers leaf degraded. The two are separate
/// because a degraded leaf says something about that leaf's edit distance, not
/// about the anchors, and merging them into the ops would lose that.
fn build_script(
    old: &[LineKey],
    new: &[LineKey],
    limits: &TextLimits,
) -> TextResult<(Vec<DiffOp>, bool)> {
    let mut script = ScriptBuilder::default();
    let mut degraded = false;
    let mut analyzed = 0usize;
    let mut stack = vec![Task::Region { old: 0..old.len(), new: 0..new.len(), depth: 0 }];

    while let Some(task) = stack.pop() {
        let (mut a, mut b, depth) = match task {
            Task::Equal { old, new, count } => {
                script.push(DiffOp::Equal { old, new, count });
                continue;
            }
            Task::Region { old, new, depth } => (old, new, depth),
        };

        // Trimming before the anchor search is not just a shortcut: it removes
        // copies of a line from the region, and a line that was duplicated only
        // because the prefix held the other copy becomes an anchor candidate.
        let head = common_prefix(&old[a.clone()], &new[b.clone()]);
        if head > 0 {
            script.push(DiffOp::Equal { old: a.start, new: b.start, count: head });
            a.start += head;
            b.start += head;
        }
        let tail = common_suffix(&old[a.clone()], &new[b.clone()]);
        a.end -= tail;
        b.end -= tail;
        // Pushed before this region's children so it pops after all of them.
        if tail > 0 {
            stack.push(Task::Equal { old: a.end, new: b.end, count: tail });
        }

        if a.is_empty() && b.is_empty() {
            continue;
        }
        if a.is_empty() {
            script.push(DiffOp::Insert { new: b.start, count: b.len() });
            continue;
        }
        if b.is_empty() {
            script.push(DiffOp::Delete { old: a.start, count: a.len() });
            continue;
        }

        analyzed += 1;
        let anchors = if depth >= MAX_ANCHOR_DEPTH || analyzed > limits.max_diff_edit_distance {
            Vec::new()
        } else {
            longest_increasing_subsequence(&unique_common_pairs(old, new, &a, &b))
        };

        if anchors.is_empty() {
            let (ops, stats) = myers::diff_keys(&old[a.clone()], &new[b.clone()], limits)?;
            degraded |= stats.degraded;
            for op in ops {
                script.push(shifted(op, a.start, b.start));
            }
        } else {
            push_children(&mut stack, &anchors, &a, &b, depth + 1);
        }
    }

    Ok((script.ops, degraded))
}

/// Re-bases an op produced for a sub-slice onto the whole document.
fn shifted(op: DiffOp, old_base: usize, new_base: usize) -> DiffOp {
    match op {
        DiffOp::Equal { old, new, count } => {
            DiffOp::Equal { old: old_base + old, new: new_base + new, count }
        }
        DiffOp::Delete { old, count } => DiffOp::Delete { old: old_base + old, count },
        DiffOp::Insert { new, count } => DiffOp::Insert { new: new_base + new, count },
    }
}

/// Expands one region into its anchors and the gaps around them.
///
/// The children are pushed in reverse so that popping the stack walks them
/// left to right. Emitting in document order is what lets the script be built by
/// appending — the alternative is emitting in visit order and sorting, and a
/// sort keyed on positions that the ops themselves define is a way to turn one
/// bug into a silently plausible patch.
fn push_children(
    stack: &mut Vec<Task>,
    anchors: &[(usize, usize)],
    a: &Range<usize>,
    b: &Range<usize>,
    depth: usize,
) {
    let mut ordered: Vec<Task> = Vec::with_capacity(anchors.len() * 2 + 1);
    let mut old_cursor = a.start;
    let mut new_cursor = b.start;
    for &(old_at, new_at) in anchors {
        if old_at > old_cursor || new_at > new_cursor {
            ordered.push(Task::Region { old: old_cursor..old_at, new: new_cursor..new_at, depth });
        }
        // Adjacent anchors arrive as separate one-line Equals and the builder
        // merges them; batching here would duplicate that logic.
        ordered.push(Task::Equal { old: old_at, new: new_at, count: 1 });
        old_cursor = old_at + 1;
        new_cursor = new_at + 1;
    }
    if old_cursor < a.end || new_cursor < b.end {
        ordered.push(Task::Region { old: old_cursor..a.end, new: new_cursor..b.end, depth });
    }
    stack.extend(ordered.into_iter().rev());
}

/// Where a key sits in a region, and how many times it sits there.
struct Occurrence {
    count: usize,
    index: usize,
}

/// Pairs every line unique within `a` with its twin unique within `b`, in old
/// order.
///
/// "Unique on both sides" is the whole heuristic. A line that repeats carries no
/// information about *which* copy corresponds to which, and matching one of them
/// is how a differ ends up claiming that the closing brace of one function is
/// the closing brace of another.
///
/// The index is a [`BTreeMap`], not a hash map. `std`'s hash map is seeded from
/// a random source per process; nothing here iterates it, so the output would
/// still be stable — but "deterministic because we are careful never to iterate
/// it" is a property one future edit destroys silently, and this crate's promise
/// is byte-identical output. Ordered comparison costs a log factor and cannot be
/// broken that way.
fn unique_common_pairs(
    old: &[LineKey],
    new: &[LineKey],
    a: &Range<usize>,
    b: &Range<usize>,
) -> Vec<(usize, usize)> {
    let old_index = index_region(old, a);
    let new_index = index_region(new, b);

    let mut pairs = Vec::new();
    for (offset, key) in old[a.clone()].iter().enumerate() {
        let key = key.0.as_str();
        if !old_index.get(key).is_some_and(|slot| slot.count == 1) {
            continue;
        }
        if let Some(slot) = new_index.get(key) {
            if slot.count == 1 {
                pairs.push((a.start + offset, slot.index));
            }
        }
    }
    pairs
}

fn index_region<'k>(keys: &'k [LineKey], range: &Range<usize>) -> BTreeMap<&'k str, Occurrence> {
    let mut index: BTreeMap<&str, Occurrence> = BTreeMap::new();
    for (offset, key) in keys[range.clone()].iter().enumerate() {
        let slot = index
            .entry(key.0.as_str())
            .or_insert(Occurrence { count: 0, index: range.start + offset });
        slot.count += 1;
    }
    index
}

/// The longest subsequence of `pairs` whose second coordinates strictly
/// increase, by patience sorting with a binary search per element.
///
/// The pairs already increase in their first coordinate, so this is what turns a
/// bag of candidate matches into an alignment: a set of anchors that cross each
/// other cannot all be honoured, and keeping the longest non-crossing set is
/// exactly the choice that leaves a moved block reported as moved rather than
/// shredded. O(n log n) matters because the candidate set is the whole document
/// in the common case where most lines are unique.
fn longest_increasing_subsequence(pairs: &[(usize, usize)]) -> Vec<(usize, usize)> {
    if pairs.is_empty() {
        return Vec::new();
    }
    // `piles[len - 1]` is the index of the smallest tail among the increasing
    // subsequences of length `len` seen so far, so the pile tails increase and
    // can be binary searched.
    let mut piles: Vec<usize> = Vec::new();
    let mut previous: Vec<Option<usize>> = vec![None; pairs.len()];

    for (index, pair) in pairs.iter().enumerate() {
        let value = pair.1;
        let mut low = 0usize;
        let mut high = piles.len();
        while low < high {
            let mid = low + (high - low) / 2;
            if pairs[piles[mid]].1 < value {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        if low > 0 {
            previous[index] = Some(piles[low - 1]);
        }
        if low == piles.len() {
            piles.push(index);
        } else {
            piles[low] = index;
        }
    }

    let mut chain = Vec::with_capacity(piles.len());
    let mut cursor = *piles.last().expect("a non-empty candidate set fills at least one pile");
    loop {
        chain.push(pairs[cursor]);
        match previous[cursor] {
            Some(index) => cursor = index,
            None => break,
        }
    }
    chain.reverse();
    chain
}

/// Accumulates the script in document order, merging as it goes.
///
/// Merging on append rather than in a pass afterwards is what keeps the
/// canonical form true at every intermediate state: the region that emitted an
/// `Equal` and the anchor that follows it are produced by different code paths
/// and neither can see the other, so the only place their adjacency can be
/// noticed is here.
#[derive(Default)]
struct ScriptBuilder {
    ops: Vec<DiffOp>,
    old_cursor: usize,
    new_cursor: usize,
}

impl ScriptBuilder {
    fn push(&mut self, op: DiffOp) {
        let (old_len, new_len) = (op.old_len(), op.new_len());
        if old_len == 0 && new_len == 0 {
            return;
        }
        debug_assert!(
            match op {
                DiffOp::Equal { old, new, .. } => old == self.old_cursor && new == self.new_cursor,
                DiffOp::Delete { old, .. } => old == self.old_cursor,
                DiffOp::Insert { new, .. } => new == self.new_cursor,
            },
            "{op:?} does not start at ({}, {})",
            self.old_cursor,
            self.new_cursor
        );
        debug_assert!(
            !(matches!(op, DiffOp::Delete { .. })
                && matches!(self.ops.last(), Some(DiffOp::Insert { .. }))),
            "a Delete may not follow an Insert at the same position"
        );

        let merged = match (self.ops.last_mut(), &op) {
            (Some(DiffOp::Equal { count, .. }), DiffOp::Equal { count: extra, .. })
            | (Some(DiffOp::Delete { count, .. }), DiffOp::Delete { count: extra, .. })
            | (Some(DiffOp::Insert { count, .. }), DiffOp::Insert { count: extra, .. }) => {
                *count += *extra;
                true
            }
            _ => false,
        };
        if !merged {
            self.ops.push(op);
        }
        self.old_cursor += old_len;
        self.new_cursor += new_len;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::myers::{diff_lines, diff_lines_with, validate_script};
    use crate::error::TextErrorCode;

    /// Applies a script to `old`, taking inserted material from `new`. A script
    /// that does not rebuild `new` is wrong however readable it is, and
    /// readability is the only thing patience is allowed to trade for.
    fn reconstruct<T: Clone>(old: &[T], new: &[T], ops: &[DiffOp]) -> Vec<T> {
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

    /// Diffs under explicit options and limits, asserting every invariant that
    /// must hold for every input.
    ///
    /// Reconstruction is checked against the comparison keys, not the raw bytes.
    /// Under a normalizing option an `Equal` op asserts equality *of the keys*,
    /// so the old line's bytes are what a patch consumer keeps; demanding the
    /// new line's bytes back would be testing a promise the option withdrew.
    fn check_with(
        old: &[&str],
        new: &[&str],
        options: &DiffOptions,
        limits: &TextLimits,
    ) -> (Vec<DiffOp>, DiffStats) {
        let (ops, stats) = diff_lines_patience(old, new, options, limits).expect("diff");
        validate_script(&ops, old.len(), new.len()).expect("canonical script");
        let old_keys = LineKey::build_all(old, options);
        let new_keys = LineKey::build_all(new, options);
        assert_eq!(reconstruct(&old_keys, &new_keys, &ops), new_keys, "reconstruction mismatch");
        assert_eq!(stats.equal_lines + stats.deleted_lines, old.len());
        assert_eq!(stats.equal_lines + stats.inserted_lines, new.len());
        (ops, stats)
    }

    /// The default-options case: byte-exact reconstruction, plus the standing
    /// relationship with Myers — Myers is minimal, so patience can never emit a
    /// shorter script.
    fn check(old: &[&str], new: &[&str]) -> (Vec<DiffOp>, DiffStats) {
        let (ops, stats) = check_with(old, new, &DiffOptions::DEFAULT, &TextLimits::DEFAULT);
        assert_eq!(reconstruct(old, new, &ops), new, "byte reconstruction mismatch");
        let (_, minimal) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        if !stats.degraded && !minimal.degraded {
            assert!(
                stats.changed_lines() >= minimal.changed_lines(),
                "patience beat the minimal script for {old:?} -> {new:?}"
            );
        }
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

    // -- the motivating case: a block that moved ----------------------------

    const FILLER: [&str; 4] = ["  hits = 0", "  misses = 0", "  ratio = 1.0", "  stale = false"];

    /// One `# region NAME` … `# endregion NAME` stanza whose interior is drawn
    /// from a repeating four-line cycle, so every stanza body is a subsequence
    /// of every longer stanza body. The markers are the only lines that occur
    /// once; the body is the shared boilerplate a minimal differ is free — and
    /// on this input, obliged — to match across the move.
    fn stanza(name: &str, filler: usize) -> Vec<String> {
        let mut out = Vec::with_capacity(filler + 2);
        out.push(format!("# region {name}"));
        for index in 0..filler {
            out.push(FILLER[index % FILLER.len()].to_string());
        }
        out.push(format!("# endregion {name}"));
        out
    }

    /// A 50-line file whose leading 20-line stanza moved to the bottom.
    fn moved_block_documents() -> (Vec<String>, Vec<String>) {
        let block = stanza("alpha", 18);
        let mut rest = Vec::new();
        for name in ["echo", "foxtrot", "golf"] {
            rest.extend(stanza(name, 8));
        }
        let mut old = block.clone();
        old.extend(rest.clone());
        let mut new = rest;
        new.extend(block);
        (old, new)
    }

    #[test]
    fn a_moved_block_stays_whole_under_patience_and_is_shredded_by_myers() {
        let (owned_old, owned_new) = moved_block_documents();
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        assert_eq!(old.len(), 50);
        assert_eq!(old[0..20], new[30..50], "the fixture moves the block verbatim");

        let (ops, stats) = check(&old, &new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Delete { old: 0, count: 20 },
                DiffOp::Equal { old: 20, new: 0, count: 30 },
                DiffOp::Insert { new: 30, count: 20 },
            ],
            "the block must leave the top whole and arrive at the bottom whole"
        );

        let (minimal, minimal_stats) = diff_lines(&old, &new, &TextLimits::DEFAULT).unwrap();
        validate_script(&minimal, old.len(), new.len()).unwrap();
        assert_eq!(reconstruct(&old, &new, &minimal), new, "Myers is unreadable, not wrong");

        // Myers is strictly shorter, and that is the whole problem: it buys the
        // twenty extra matched lines by cutting the block into pieces.
        assert_eq!(minimal_stats.changed_lines(), 20);
        assert_eq!(stats.changed_lines(), 40);
        assert!(minimal.len() > 3 * ops.len(), "Myers emitted {} ops", minimal.len());
        assert!(
            !minimal.iter().any(|op| matches!(op, DiffOp::Delete { count: 20, .. })),
            "Myers never reports the block as one deletion"
        );
        assert!(
            !minimal.iter().any(|op| matches!(op, DiffOp::Insert { count: 20, .. })),
            "Myers never reports the block as one insertion"
        );
    }

    #[test]
    fn a_small_move_is_reported_as_a_move_not_as_an_overlap() {
        // "u" is the only line occurring once on each side, so it anchors and
        // the repeated lines are reported as leaving and arriving whole. Myers
        // prefers to match the two "d"s and call "u" the thing that moved.
        let old: &[&str] = &["u", "d", "d"];
        let new: &[&str] = &["d", "d", "u"];
        let (ops, stats) = check(old, new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Insert { new: 0, count: 2 },
                DiffOp::Equal { old: 0, new: 2, count: 1 },
                DiffOp::Delete { old: 1, count: 2 },
            ]
        );
        let (_, minimal) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        assert_eq!(minimal.changed_lines(), 2);
        assert_eq!(stats.changed_lines(), 4);
    }

    // -- the fallback: nothing to anchor on ---------------------------------

    #[test]
    fn no_unique_common_line_is_exactly_myers() {
        // Every shared line repeats, so no candidate survives the uniqueness
        // test and patience has nothing to add.
        let old: &[&str] = &["x", "dup", "y", "dup", "z"];
        let new: &[&str] = &["p", "dup", "q", "dup", "r"];
        let (ops, stats) = check(old, new);
        let (minimal, minimal_stats) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        assert_eq!(ops, minimal);
        assert_eq!(stats, minimal_stats);
    }

    #[test]
    fn documents_with_no_shared_lines_at_all_fall_back_cleanly() {
        let old: &[&str] = &["one", "two", "three"];
        let new: &[&str] = &["four", "five"];
        let (ops, _) = check(old, new);
        assert_eq!(
            ops,
            vec![DiffOp::Delete { old: 0, count: 3 }, DiffOp::Insert { new: 0, count: 2 }]
        );
    }

    #[test]
    fn all_lines_unique_and_in_order_matches_myers() {
        let old: &[&str] = &["a", "b", "c", "d", "e"];
        let new: &[&str] = &["a", "b", "X", "d", "e"];
        let (ops, _) = check(old, new);
        let (minimal, _) = diff_lines(old, new, &TextLimits::DEFAULT).unwrap();
        assert_eq!(ops, minimal);
    }

    // -- the anchor set -----------------------------------------------------

    #[test]
    fn a_repeated_line_is_never_an_anchor() {
        let old = LineKey::build_all(&["a", "dup", "dup", "b"], &DiffOptions::DEFAULT);
        let new = LineKey::build_all(&["dup", "a", "dup", "c"], &DiffOptions::DEFAULT);
        // "a" occurs once on each side; "dup" repeats on both; "b" and "c" are
        // unique but have no twin.
        assert_eq!(unique_common_pairs(&old, &new, &(0..4), &(0..4)), vec![(0, 1)]);
    }

    #[test]
    fn uniqueness_is_measured_inside_the_region_not_the_document() {
        let old = LineKey::build_all(&["t", "a", "t"], &DiffOptions::DEFAULT);
        let new = LineKey::build_all(&["t", "b", "t"], &DiffOptions::DEFAULT);
        assert!(unique_common_pairs(&old, &new, &(0..3), &(0..3)).is_empty());
        // Restricted to the first half, each side holds exactly one "t".
        assert_eq!(unique_common_pairs(&old, &new, &(0..2), &(0..2)), vec![(0, 0)]);
        // Offsets are absolute, not relative to the region.
        assert_eq!(unique_common_pairs(&old, &new, &(2..3), &(2..3)), vec![(2, 2)]);
    }

    #[test]
    fn the_longest_increasing_subsequence_keeps_the_larger_non_crossing_set() {
        // Four anchors landing late against six landing early: honouring both
        // groups is impossible, and the six win.
        let pairs: Vec<(usize, usize)> = vec![
            (0, 30),
            (1, 35),
            (2, 40),
            (3, 45),
            (4, 0),
            (5, 5),
            (6, 10),
            (7, 15),
            (8, 20),
            (9, 25),
        ];
        let chain = longest_increasing_subsequence(&pairs);
        assert_eq!(chain, pairs[4..].to_vec());
    }

    #[test]
    fn the_longest_increasing_subsequence_handles_its_edges() {
        assert!(longest_increasing_subsequence(&[]).is_empty());
        assert_eq!(longest_increasing_subsequence(&[(7, 3)]), vec![(7, 3)]);

        let rising: Vec<(usize, usize)> = (0..8).map(|i| (i, i * 2)).collect();
        assert_eq!(longest_increasing_subsequence(&rising), rising);

        // Strictly decreasing: every anchor crosses every other, so exactly one
        // survives and the rest become a deletion plus an insertion.
        let falling: Vec<(usize, usize)> = (0..8).map(|i| (i, 7 - i)).collect();
        assert_eq!(longest_increasing_subsequence(&falling).len(), 1);

        // Equal second coordinates cannot both be kept: the subsequence must be
        // strictly increasing or two anchors would claim one new line.
        let flat: Vec<(usize, usize)> = (0..4).map(|i| (i, 2)).collect();
        assert_eq!(longest_increasing_subsequence(&flat).len(), 1);
    }

    #[test]
    fn every_anchor_chain_is_strictly_increasing_in_both_coordinates() {
        let mut rng = Lcg(0x1234_5678_9abc_def0);
        for _ in 0..400 {
            let count = rng.below(24);
            let pairs: Vec<(usize, usize)> = (0..count).map(|i| (i, rng.below(64))).collect();
            let chain = longest_increasing_subsequence(&pairs);
            for window in chain.windows(2) {
                assert!(window[0].0 < window[1].0);
                assert!(window[0].1 < window[1].1);
            }
            for anchor in &chain {
                assert!(pairs.contains(anchor));
            }
        }
    }

    // -- recursion ----------------------------------------------------------

    #[test]
    fn a_line_duplicated_across_the_file_can_anchor_inside_one_gap() {
        // "t" occurs twice on each side, so it is not an anchor at the top
        // level. "H" is, and once it has split the document each half holds
        // exactly one "t" — which is why the search recurses instead of
        // anchoring once and handing everything else to Myers.
        let old: &[&str] = &["t", "a", "H", "t", "b"];
        let new: &[&str] = &["c", "t", "H", "d", "t"];
        let (ops, _) = check(old, new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Insert { new: 0, count: 1 },
                DiffOp::Equal { old: 0, new: 1, count: 1 },
                DiffOp::Delete { old: 1, count: 1 },
                DiffOp::Equal { old: 2, new: 2, count: 1 },
                DiffOp::Insert { new: 3, count: 1 },
                DiffOp::Equal { old: 3, new: 4, count: 1 },
                DiffOp::Delete { old: 4, count: 1 },
            ]
        );
    }

    #[test]
    fn adjacent_anchors_merge_into_one_equal() {
        let old: &[&str] = &["p", "q", "r", "zzz"];
        let new: &[&str] = &["p", "q", "r", "www"];
        let (ops, _) = check(old, new);
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 3 },
                DiffOp::Delete { old: 3, count: 1 },
                DiffOp::Insert { new: 3, count: 1 },
            ]
        );
    }

    #[test]
    fn nested_stanzas_recurse_and_still_reconstruct() {
        // Three levels of structure whose inner markers only become unique once
        // the outer ones have split the document.
        let mut owned_old: Vec<String> = Vec::new();
        let mut owned_new: Vec<String> = Vec::new();
        for outer in 0..6 {
            owned_old.push(format!("## outer {outer}"));
            owned_new.push(format!("## outer {outer}"));
            for inner in 0..4 {
                owned_old.push("  field".to_string());
                owned_new.push("  field".to_string());
                owned_old.push(format!("  # inner {}", (outer + inner) % 4));
                owned_new.push(format!("  # inner {}", (outer + inner + 1) % 4));
            }
        }
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        let (ops, stats) = check(&old, &new);
        assert!(!ops.is_empty());
        assert!(stats.equal_lines > 0);
    }

    // -- Unicode ------------------------------------------------------------

    #[test]
    fn multibyte_lines_anchor_by_content_not_by_byte_length() {
        let old: &[&str] = &["日本語のヘッダ", "共通", "日本語のテキスト", "共通", "末尾"];
        let new: &[&str] = &["日本語のヘッダ", "共通", "変更された行", "共通", "末尾"];
        let (ops, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(ops.len(), 4);
    }

    #[test]
    fn a_combining_mark_is_not_the_precomposed_character() {
        let old: &[&str] = &["cafe\u{301}", "shared"];
        let new: &[&str] = &["café", "shared"];
        let (ops, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(
            ops,
            vec![
                DiffOp::Delete { old: 0, count: 1 },
                DiffOp::Insert { new: 0, count: 1 },
                DiffOp::Equal { old: 1, new: 1, count: 1 },
            ]
        );
    }

    #[test]
    fn an_emoji_header_anchors_a_moved_stanza() {
        // The emoji headers occur once each; the bodies repeat, so only the
        // headers can carry the alignment.
        let old: &[&str] = &["🚀 launch", "  step", "  step", "🧊 freeze", "  step", "  step"];
        let new: &[&str] = &["🧊 freeze", "  step", "  step", "🚀 launch", "  step", "  step"];
        let (ops, stats) = check(old, new);
        assert_eq!(reconstruct(old, new, &ops), new);
        assert!(stats.equal_lines >= 3);
    }

    #[test]
    fn a_family_emoji_sequence_is_compared_whole() {
        let old: &[&str] = &["👨‍👩‍👧‍👦 family", "tail"];
        let new: &[&str] = &["👨‍👩‍👧 family", "tail"];
        let (_, stats) = check(old, new);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(stats.equal_lines, 1);
    }

    // -- CRLF ---------------------------------------------------------------

    #[test]
    fn a_carriage_return_is_a_real_difference_by_default() {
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
        let (ops, stats) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert!(stats.is_identical());
        assert_eq!(ops, vec![DiffOp::Equal { old: 0, new: 0, count: 3 }]);
    }

    #[test]
    fn anchors_are_found_on_the_normalized_key_not_the_raw_line() {
        // Under CRLF the markers differ byte for byte; without normalization
        // nothing is unique-common and the whole file is a replacement.
        let old: &[&str] = &["# head\r", "  body\r", "  body\r", "# tail\r"];
        let new: &[&str] = &["# head", "  body", "  body", "# tail"];
        let (_, exact) = check(old, new);
        assert_eq!(exact.equal_lines, 0);

        let options = DiffOptions { ignore_trailing_whitespace: true, ..DiffOptions::DEFAULT };
        let (ops, stats) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert!(stats.is_identical());
        assert_eq!(ops, vec![DiffOp::Equal { old: 0, new: 0, count: 4 }]);
    }

    // -- options ------------------------------------------------------------

    #[test]
    fn ascii_case_folding_lets_a_renamed_marker_still_anchor() {
        let old: &[&str] = &["HEADER", "body", "body", "FOOTER"];
        let new: &[&str] = &["header", "body", "body", "footer"];
        let (_, exact) = check(old, new);
        assert_eq!(exact.equal_lines, 2);

        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let (_, folded) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert!(folded.is_identical());
    }

    #[test]
    fn ascii_case_folding_does_not_touch_non_ascii() {
        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let old: &[&str] = &["HELLO", "ÉCOLE"];
        let new: &[&str] = &["hello", "école"];
        let (ops, stats) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert_eq!(stats.equal_lines, 1);
        assert_eq!(stats.changed_lines(), 2);
        assert_eq!(ops[0], DiffOp::Equal { old: 0, new: 0, count: 1 });
    }

    #[test]
    fn whitespace_run_collapsing_changes_which_lines_are_unique() {
        let old: &[&str] = &["let  x   =  1;", "keep"];
        let new: &[&str] = &["let x = 1;", "keep"];
        let (_, exact) = check(old, new);
        assert_eq!(exact.changed_lines(), 2);

        let options = DiffOptions { ignore_whitespace_runs: true, ..DiffOptions::DEFAULT };
        let (_, collapsed) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert!(collapsed.is_identical());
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
        let (_, stats) = check_with(old, new, &options, &TextLimits::DEFAULT);
        assert!(stats.is_identical());
    }

    #[test]
    fn the_patience_flag_in_the_options_is_not_consulted() {
        // Reading it here would let a caller ask this function for patience and
        // be handed Myers instead.
        let (owned_old, owned_new) = moved_block_documents();
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        let off = DiffOptions { patience: false, ..DiffOptions::DEFAULT };
        let on = DiffOptions { patience: true, ..DiffOptions::DEFAULT };
        assert_eq!(
            diff_lines_patience(&old, &new, &off, &TextLimits::DEFAULT).unwrap(),
            diff_lines_patience(&old, &new, &on, &TextLimits::DEFAULT).unwrap()
        );
    }

    #[test]
    fn context_lines_belong_to_hunk_grouping_and_change_nothing_here() {
        let old: &[&str] = &["a", "b", "c"];
        let new: &[&str] = &["a", "x", "c"];
        let narrow = DiffOptions { context_lines: 0, ..DiffOptions::DEFAULT };
        let wide = DiffOptions { context_lines: 40, ..DiffOptions::DEFAULT };
        assert_eq!(
            diff_lines_patience(old, new, &narrow, &TextLimits::DEFAULT).unwrap(),
            diff_lines_patience(old, new, &wide, &TextLimits::DEFAULT).unwrap()
        );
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
            (vec!["u", "d", "d", "d", "u2"], vec!["d", "d", "d", "u2", "u"]),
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
            let first =
                diff_lines_patience(&old, &new, &DiffOptions::DEFAULT, &TextLimits::DEFAULT);
            let second =
                diff_lines_patience(&old, &new, &DiffOptions::DEFAULT, &TextLimits::DEFAULT);
            assert_eq!(first.unwrap(), second.unwrap());
        }
    }

    #[test]
    fn pseudo_random_small_documents_reconstruct() {
        const ALPHABET: [&str; 6] = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
        let mut rng = Lcg(0x5eed_1234_9876_abcd);
        for _ in 0..1_200 {
            let old: Vec<&str> = (0..rng.below(10)).map(|_| ALPHABET[rng.below(6)]).collect();
            let new: Vec<&str> = (0..rng.below(10)).map(|_| ALPHABET[rng.below(6)]).collect();
            check(&old, &new);
        }
    }

    #[test]
    fn pseudo_random_documents_with_many_unique_lines_reconstruct() {
        let mut rng = Lcg(0xfeed_face_dead_beef);
        let owned: Vec<String> = (0..40).map(|i| format!("u{i}")).collect();
        let pool: Vec<&str> = owned.iter().map(String::as_str).collect();
        for _ in 0..300 {
            let old: Vec<&str> = (0..rng.below(30)).map(|_| pool[rng.below(40)]).collect();
            let new: Vec<&str> = (0..rng.below(30)).map(|_| pool[rng.below(40)]).collect();
            check(&old, &new);
            check(&new, &old);
        }
    }

    // -- limits -------------------------------------------------------------

    #[test]
    fn too_many_lines_is_a_typed_refusal() {
        let owned: Vec<String> = (0..300).map(|i| i.to_string()).collect();
        let long: Vec<&str> = owned.iter().map(String::as_str).collect();
        let error =
            diff_lines_patience(&long, &[], &DiffOptions::DEFAULT, &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);

        let error =
            diff_lines_patience(&[], &long, &DiffOptions::DEFAULT, &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn an_oversized_line_is_refused_and_located() {
        let giant = "x".repeat(2_000);
        let old: &[&str] = &["ok", giant.as_str()];
        let error = diff_lines_patience(old, &["ok"], &DiffOptions::DEFAULT, &TextLimits::TINY)
            .unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert_eq!(error.line, Some(2));

        let error = diff_lines_patience(&["ok"], old, &DiffOptions::DEFAULT, &TextLimits::TINY)
            .unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
        assert_eq!(error.line, Some(2));
    }

    #[test]
    fn limits_are_checked_before_the_keys_are_built() {
        // Normalization allocates a key per line; refusing first is what keeps a
        // hostile document from costing a full copy before it is rejected.
        let giant = "Y".repeat(2_000);
        let old: &[&str] = &[giant.as_str()];
        let options = DiffOptions { ignore_ascii_case: true, ..DiffOptions::DEFAULT };
        let error = diff_lines_patience(old, &["y"], &options, &TextLimits::TINY).unwrap_err();
        assert_eq!(error.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn a_document_exactly_at_the_limits_is_accepted() {
        let edge = "e".repeat(TextLimits::TINY.max_line_bytes);
        let (_, stats) = check_with(
            &[edge.as_str()],
            &[edge.as_str()],
            &DiffOptions::DEFAULT,
            &TextLimits::TINY,
        );
        assert!(stats.is_identical());

        let owned: Vec<String> = (0..TextLimits::TINY.max_lines).map(|i| i.to_string()).collect();
        let full: Vec<&str> = owned.iter().map(String::as_str).collect();
        let (_, stats) = check_with(&full, &full, &DiffOptions::DEFAULT, &TextLimits::TINY);
        assert!(stats.is_identical());
    }

    // -- the edit-distance budget -------------------------------------------

    #[test]
    fn a_zero_region_budget_hands_everything_to_myers() {
        // The first region is already past the budget, so no anchor search runs
        // and the answer is whatever Myers says — here, degraded.
        let limits = TextLimits { max_diff_edit_distance: 0, ..TextLimits::DEFAULT };
        let old: &[&str] = &["a", "b"];
        let new: &[&str] = &["a", "c"];
        let (ops, stats) = check_with(old, new, &DiffOptions::DEFAULT, &limits);
        let (minimal, minimal_stats) = diff_lines(old, new, &limits).unwrap();
        assert_eq!(ops, minimal);
        assert!(stats.degraded);
        assert_eq!(stats.degraded, minimal_stats.degraded);
    }

    #[test]
    fn a_starved_budget_still_answers_the_moved_block_correctly() {
        let (owned_old, owned_new) = moved_block_documents();
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        let limits = TextLimits { max_diff_edit_distance: 0, ..TextLimits::DEFAULT };
        // Correctness survives; only the readability of the block does not.
        let (ops, _) = check_with(&old, &new, &DiffOptions::DEFAULT, &limits);
        assert_ne!(
            ops,
            vec![
                DiffOp::Delete { old: 0, count: 20 },
                DiffOp::Equal { old: 20, new: 0, count: 30 },
                DiffOp::Insert { new: 30, count: 20 },
            ]
        );
    }

    #[test]
    fn one_region_of_budget_anchors_once_and_then_falls_back() {
        let limits = TextLimits { max_diff_edit_distance: 1, ..TextLimits::DEFAULT };
        let old: &[&str] = &["t", "a", "H", "t", "b"];
        let new: &[&str] = &["c", "t", "H", "d", "t"];
        let (ops, _) = check_with(old, new, &DiffOptions::DEFAULT, &limits);
        assert_eq!(reconstruct(old, new, &ops), new);
        // The top region spent the budget, so the two gaps went to Myers rather
        // than anchoring on the "t" that became unique inside each of them.
        assert_ne!(ops.len(), 7);
    }

    #[test]
    fn a_degraded_myers_leaf_propagates_its_flag() {
        // The markers anchor; the bodies between them are further apart than the
        // TINY edit budget allows, so those leaves degrade and say so.
        let mut owned_old = vec!["# head".to_string()];
        owned_old.extend((0..60).map(|i| format!("old{i}")));
        owned_old.push("# tail".to_string());
        let mut owned_new = vec!["# head".to_string()];
        owned_new.extend((0..60).map(|i| format!("new{i}")));
        owned_new.push("# tail".to_string());
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();

        let (ops, stats) = check_with(&old, &new, &DiffOptions::DEFAULT, &TextLimits::TINY);
        assert!(stats.degraded, "a distance of 120 is past the TINY budget of 64");
        assert_eq!(
            ops,
            vec![
                DiffOp::Equal { old: 0, new: 0, count: 1 },
                DiffOp::Delete { old: 1, count: 60 },
                DiffOp::Insert { new: 1, count: 60 },
                DiffOp::Equal { old: 61, new: 61, count: 1 },
            ]
        );
    }

    #[test]
    fn a_diff_inside_the_budget_is_not_flagged() {
        let owned_old: Vec<String> = (0..30).map(|i| format!("old{i}")).collect();
        let owned_new: Vec<String> = (0..30).map(|i| format!("new{i}")).collect();
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        let (_, stats) = check_with(&old, &new, &DiffOptions::DEFAULT, &TextLimits::TINY);
        assert!(!stats.degraded);
        assert_eq!(stats.changed_lines(), 60);
    }

    // -- adversarial --------------------------------------------------------

    #[test]
    fn fully_alternating_documents_have_no_anchors_and_still_reconstruct() {
        let old: Vec<&str> = (0..200).map(|i| if i % 2 == 0 { "a" } else { "b" }).collect();
        let new: Vec<&str> = (0..200).map(|i| if i % 2 == 0 { "b" } else { "a" }).collect();
        check(&old, &new);
    }

    #[test]
    fn reversed_unique_documents_leave_exactly_one_anchor() {
        let owned: Vec<String> = (0..80).map(|i| format!("u{i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let new: Vec<&str> = old.iter().rev().copied().collect();
        let (ops, stats) = check(&old, &new);
        // Every candidate crosses every other, so the increasing subsequence has
        // length one and the rest of the file is reported as replaced whole.
        assert_eq!(ops.len(), 3);
        assert_eq!(stats.equal_lines, 1);
    }

    #[test]
    fn one_repeated_line_against_unique_lines() {
        let owned: Vec<String> = (0..120).map(|i| format!("q{i}")).collect();
        let unique: Vec<&str> = owned.iter().map(String::as_str).collect();
        let repeated = vec!["q0"; 120];
        check(&unique, &repeated);
        check(&repeated, &unique);
    }

    #[test]
    fn a_shuffled_document_terminates_and_reconstructs() {
        // Anchors here are everywhere and cross constantly, which is the shape
        // that drives the deepest re-anchoring.
        let owned: Vec<String> = (0..400).map(|i| format!("row {i}")).collect();
        let old: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut new = old.clone();
        let mut rng = Lcg(0x0123_4567_89ab_cdef);
        for index in (1..new.len()).rev() {
            new.swap(index, rng.below(index + 1));
        }
        let (ops, stats) = check(&old, &new);
        assert!(!stats.degraded);
        validate_script(&ops, old.len(), new.len()).unwrap();
    }

    #[test]
    fn a_document_of_one_line_repeated_is_trimmed_not_searched() {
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

    #[test]
    fn many_small_blocks_swapped_pairwise_stay_readable() {
        let mut owned_old: Vec<String> = Vec::new();
        let mut owned_new: Vec<String> = Vec::new();
        for pair in 0..20 {
            let first = format!("## block {}", pair * 2);
            let second = format!("## block {}", pair * 2 + 1);
            owned_old.push(first.clone());
            owned_old.push("  body".to_string());
            owned_old.push(second.clone());
            owned_old.push("  body".to_string());
            owned_new.push(second);
            owned_new.push("  body".to_string());
            owned_new.push(first);
            owned_new.push("  body".to_string());
        }
        let old: Vec<&str> = owned_old.iter().map(String::as_str).collect();
        let new: Vec<&str> = owned_new.iter().map(String::as_str).collect();
        let (_, stats) = check(&old, &new);
        assert!(stats.equal_lines > 0);
    }

    #[test]
    fn the_two_entry_points_agree_wherever_patience_finds_nothing_to_anchor() {
        let mut rng = Lcg(0xdead_c0de_1234_5678);
        for _ in 0..200 {
            // A two-symbol alphabet makes unique lines vanishingly rare, so most
            // of these fall all the way through to Myers.
            let old: Vec<&str> =
                (0..rng.below(12)).map(|_| if rng.below(2) == 0 { "0" } else { "1" }).collect();
            let new: Vec<&str> =
                (0..rng.below(12)).map(|_| if rng.below(2) == 0 { "0" } else { "1" }).collect();
            let (ops, _) = check(&old, &new);
            let options = DiffOptions::DEFAULT;
            let (minimal, _) = diff_lines_with(&old, &new, &options, &TextLimits::DEFAULT).unwrap();

            // The anchor search runs on the *trimmed* core, and trimming is what
            // makes a line unique. Asking about the untrimmed document would
            // wrongly predict a fallback for a pair that does anchor.
            let old_keys = LineKey::build_all(&old, &options);
            let new_keys = LineKey::build_all(&new, &options);
            let head = common_prefix(&old_keys, &new_keys);
            let tail = common_suffix(&old_keys[head..], &new_keys[head..]);
            let core_old = head..old_keys.len() - tail;
            let core_new = head..new_keys.len() - tail;
            if core_old.is_empty() || core_new.is_empty() {
                continue;
            }
            let anchors = longest_increasing_subsequence(&unique_common_pairs(
                &old_keys, &new_keys, &core_old, &core_new,
            ));
            if anchors.is_empty() {
                assert_eq!(ops, minimal, "{old:?} -> {new:?}");
            }
        }
    }
}
