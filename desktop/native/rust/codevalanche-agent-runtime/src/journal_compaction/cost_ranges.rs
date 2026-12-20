//! Ordered, disjoint source intervals used for charging and signed cursors.
use super::{json, BTreeMap, CResult, Value};

pub(super) fn input_document(ranges: &Ranges, generation: &str, streams: Vec<String>) -> Value {
    let mut intervals = Vec::new();
    let mut d = 0u64;
    for (id, rows) in ranges {
        for &(a, b) in rows {
            d += b - a;
            intervals.push(json!({"fileId":id,"start":a,"endExclusive":b}));
        }
    }
    json!({"generation":generation,"uniqueBytes":d,"intervals":intervals,"transformSourceFileIds":streams})
}

pub(super) fn add_range(ranges: &mut Vec<(u64, u64)>, start: u64, end: u64) {
    if end <= start {
        return;
    }
    let first = ranges.partition_point(|(_, b)| *b < start);
    let past = ranges.partition_point(|(a, _)| *a <= end);
    let start = ranges
        .get(first)
        .filter(|_| first < past)
        .map_or(start, |(a, _)| start.min(*a));
    let end = past
        .checked_sub(1)
        .filter(|_| first < past)
        .map_or(end, |i| end.max(ranges[i].1));
    ranges.splice(first..past, [(start, end)]);
}

pub(super) type Ranges = BTreeMap<String, Vec<(u64, u64)>>;

pub(super) fn ranges_from(list: &Value) -> CResult<Ranges> {
    let mut result = Ranges::new();
    for row in list.as_array().ok_or("archive_checkpoint_cost_invalid")? {
        let id = row["fileId"].as_str().ok_or("archive_checkpoint_cost_invalid")?;
        let a = row["start"].as_u64().ok_or("archive_checkpoint_cost_invalid")?;
        let b = row["endExclusive"]
            .as_u64()
            .filter(|v| *v >= a)
            .ok_or("archive_checkpoint_cost_invalid")?;
        add_range(result.entry(id.into()).or_default(), a, b);
    }
    Ok(result)
}

// The syscall may return any short prefix. Stop at the first change of
// coverage so unobserved bytes later in a request cannot fund its prefix.
pub(super) fn window(ranges: &[(u64, u64)], offset: u64) -> (bool, u64) {
    match ranges.get(ranges.partition_point(|(_, b)| *b <= offset)) {
        Some((a, b)) if *a <= offset => (true, b - offset),
        Some((a, _)) => (false, a - offset),
        None => (false, u64::MAX),
    }
}

// Both lists were normalized by add_range. Each step retires at least one
// interval, even when a short read straddles a gap in the declaration.
pub(super) fn intersection(observed: &Ranges, declared: &Ranges) -> (Ranges, u64) {
    let mut covered = Ranges::new();
    let mut bytes = 0;
    for (id, reads) in observed {
        let Some(sources) = declared.get(id) else { continue };
        let (mut i, mut j) = (0, 0);
        let mut spans = Vec::new();
        while let (Some(&(a, b)), Some(&(x, y))) = (reads.get(i), sources.get(j)) {
            let start = a.max(x);
            let end = b.min(y);
            if start < end {
                spans.push((start, end));
                bytes += end - start;
            }
            if b <= y {
                i += 1;
            }
            if y <= b {
                j += 1;
            }
        }
        if !spans.is_empty() {
            covered.insert(id.clone(), spans);
        }
    }
    (covered, bytes)
}
