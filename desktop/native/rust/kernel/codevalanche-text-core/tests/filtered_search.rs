use codevalanche_text_core::search::{
    compile_regex, find_all_with_filter, literal::is_whole_word, MatchTermination, RegexOptions, SearchOptions,
};
use codevalanche_text_core::TextLimits;

#[test]
fn literal_retains_only_the_bounded_accepted_spans_after_many_rejections() {
    let text = format!("{}id id id", "userid ".repeat(60));
    let limits = TextLimits { max_matches: 2, ..TextLimits::DEFAULT };
    let mut observed = 0;
    let scan = find_all_with_filter(&text, "id", &SearchOptions::default(), &limits, |span| {
        observed += 1;
        is_whole_word(&text, span.start, span.end)
    })
    .unwrap();
    assert_eq!(observed, 62);
    assert_eq!(scan.matches.len(), 2);
    assert_eq!(scan.matches.iter().map(|m| m.span.start).collect::<Vec<_>>(), [420, 423]);
    assert_eq!(scan.termination, MatchTermination::MatchCapReached);
}

#[test]
fn rejected_regex_matches_share_one_cumulative_step_budget() {
    let text = "x".repeat(128);
    let limits = TextLimits { max_matches: 1, max_regex_steps_per_byte: 1, ..TextLimits::DEFAULT };
    let regex = compile_regex(".", &RegexOptions::default(), &limits).unwrap();
    let mut rejected = 0;
    let scan = regex
        .find_all_filtered(&text, &limits, |_| {
            rejected += 1;
            false
        })
        .unwrap();
    assert!(rejected > 1, "the VM must observe multiple rejected candidates under the same budget");
    assert!(scan.matches.is_empty());
    assert_eq!(scan.termination, MatchTermination::StepBudgetReached);
    assert!(scan.steps <= limits.regex_step_budget(text.len()));
}

#[test]
fn filtered_regex_empty_matches_keep_utf8_cursor_progress() {
    let limits = TextLimits { max_matches: 1, ..TextLimits::DEFAULT };
    let regex = compile_regex("a*", &RegexOptions::default(), &limits).unwrap();
    let mut seen = Vec::new();
    let scan = regex
        .find_all_filtered("éx", &limits, |span| {
            seen.push(span.start);
            span.start >= 2
        })
        .unwrap();
    assert_eq!(seen, [0, 2]);
    assert_eq!(scan.matches.len(), 1);
    assert_eq!((scan.matches[0].span.start, scan.matches[0].span.end), (2, 2));
    assert_eq!(scan.termination, MatchTermination::MatchCapReached);
}

#[test]
fn builtin_whole_word_and_regex_boundaries_find_the_overlapping_word() {
    use codevalanche_text_core::search::find_all_with;
    let limits = TextLimits::DEFAULT;
    let literal =
        find_all_with("aa-aa-a", "aa-a", &SearchOptions { whole_word: true, ..SearchOptions::default() }, &limits)
            .unwrap();
    let regex =
        compile_regex(r"\baa-a\b", &RegexOptions::default(), &limits).unwrap().find_all("aa-aa-a", &limits).unwrap();
    for scan in [literal, regex] {
        assert_eq!(scan.matches.len(), 1);
        assert_eq!((scan.matches[0].span.start, scan.matches[0].span.end), (3, 7));
    }
}

#[test]
fn rejecting_a_nonempty_regex_match_advances_from_its_utf8_start() {
    let limits = TextLimits::DEFAULT;
    let regex = compile_regex("é.", &RegexOptions::default(), &limits).unwrap();
    let mut seen = Vec::new();
    let scan = regex
        .find_all_filtered("ééx", &limits, |span| {
            seen.push(span.start);
            span.start > 0
        })
        .unwrap();
    assert_eq!(seen, [0, 2]);
    assert_eq!(scan.matches.len(), 1);
    assert_eq!((scan.matches[0].span.start, scan.matches[0].span.end), (2, 5));
}
