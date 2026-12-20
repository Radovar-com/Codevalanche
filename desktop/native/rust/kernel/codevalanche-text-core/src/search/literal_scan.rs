//! One bounded literal scan; rejected spans never consume the accepted match cap.
use super::*;

/// The full result of a scan, including the count that `count_occurrences`
/// needs when it asked the engine not to materialize the matches.
pub(super) struct Outcome {
    pub(super) matches: Vec<Match>,
    pub(super) count: usize,
    pub(super) termination: MatchTermination,
    pub(super) steps: usize,
}

pub(super) fn scan(
    haystack: &str,
    needle: &str,
    options: &SearchOptions,
    limits: &TextLimits,
    collect: bool,
    mut accept: impl FnMut(ByteSpan) -> bool,
) -> TextResult<Outcome> {
    limits.check_document(haystack.len())?;
    limits.check_pattern(needle.len())?;

    let cap = limits.max_matches.min(options.max_matches);
    let mut out = Outcome { matches: Vec::new(), count: 0, termination: MatchTermination::Exhausted, steps: 0 };

    // An empty needle occurs at every character boundary. That is true and
    // useless: it would report `len + 1` matches and turn any replace-all into
    // a rewrite of the whole document. Exhausted-with-nothing is the honest
    // answer, and it is a different observable state from "cap reached".
    if needle.is_empty() {
        return Ok(out);
    }
    if cap == 0 {
        out.termination = MatchTermination::MatchCapReached;
        return Ok(out);
    }

    let insensitive = matches!(options.case, MatchCase::AsciiInsensitive);
    let engine = if options.ignore_whitespace_runs {
        Engine::Tolerant(Tolerant::new(needle, insensitive))
    } else {
        Engine::Plain(Horspool::new(needle.as_bytes(), insensitive))
    };

    let bytes = haystack.as_bytes();
    let mut from = 0usize;
    while from <= haystack.len() {
        let Some((start, end)) = engine.next_match(haystack, from, &mut out.steps) else {
            break;
        };
        if !boundaries_ok(haystack, start, end)
            || (options.whole_line && !(is_line_start(bytes, start) && is_line_end(bytes, end)))
            || (options.whole_word && !is_whole_word(haystack, start, end))
        {
            from = next_boundary(haystack, start);
            continue;
        }
        if accept(ByteSpan::new(start, end)) {
            out.count += 1;
            if collect {
                out.matches.push(Match::at(ByteSpan::new(start, end)));
            }
            if out.count >= cap {
                out.termination = MatchTermination::MatchCapReached;
                return Ok(out);
            }
        } else {
            // Rejection must not hide an overlapping eligible match.
            from = next_boundary(haystack, start);
            continue;
        }
        // A zero-width match cannot happen (the needle is non-empty and every
        // token consumes at least one byte), but resuming at `end` unguarded
        // would spin forever if it ever did.
        from = if end > start { end } else { next_boundary(haystack, start) };
    }
    Ok(out)
}
