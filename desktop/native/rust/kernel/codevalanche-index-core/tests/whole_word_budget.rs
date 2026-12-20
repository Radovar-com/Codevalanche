use codevalanche_index_core::grep::{grep_text, GrepNeedle, GrepRequest};
use codevalanche_index_core::IndexLimits;

fn request(whole_word: bool) -> GrepRequest {
    GrepRequest {
        needle: GrepNeedle::Literal { text: "id".into(), case_insensitive: false },
        whole_word,
        ..GrepRequest::default()
    }
}

#[test]
fn control_an_ordinary_whole_word_is_found_with_exact_offsets() {
    let out = grep_text("sample.txt", "userid id", &request(true), &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 1);
    assert_eq!((out.matches[0].start, out.matches[0].end), (7, 9));
    assert_eq!(out.matches[0].text, "id");
    assert!(!out.truncated);
}

#[test]
fn control_substrings_are_returned_and_cap_is_honestly_reported_without_whole_word() {
    let input = format!("{}id", "userid ".repeat(60));
    let out = grep_text("sample.txt", &input, &request(false), &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 50);
    assert!(out.truncated);
}

#[test]
fn control_whole_word_excludes_subword_hits_when_there_is_no_later_word() {
    let out = grep_text("sample.txt", &"userid ".repeat(60), &request(true), &IndexLimits::DEFAULT).unwrap();
    assert!(out.matches.is_empty());
}

#[test]
fn h_z11_103_subword_hits_must_not_spend_the_whole_word_budget() {
    let input = format!("{}id", "userid ".repeat(60));
    let out = grep_text("sample.txt", &input, &request(true), &IndexLimits::DEFAULT).unwrap();
    println!("default-cap observed matches={} truncated={}", out.matches.len(), out.truncated);
    assert_eq!(out.matches.len(), 1, "sixty rejected subwords must not hide the one real word at byte420");
    assert_eq!(out.matches[0].start, 420);
    assert!(!out.truncated);
}

#[test]
fn h_z11_103_request_refined_cap_must_still_count_only_accepted_words() {
    let input = "userid userid userid id";
    let request = GrepRequest { max_matches_per_file: Some(1), max_matches: Some(20), ..request(true) };
    let out = grep_text("sample.txt", input, &request, &IndexLimits::DEFAULT).unwrap();
    println!("refined-cap observed matches={} truncated={}", out.matches.len(), out.truncated);
    assert_eq!(out.matches.len(), 1, "a legitimate smaller per-file cap also applies after whole-word filtering");
    assert_eq!(out.matches[0].start, 21);
    assert!(!out.truncated);
}

fn regex_request() -> GrepRequest {
    GrepRequest {
        needle: GrepNeedle::Regex { pattern: "id".into(), case_insensitive: false, multi_line: false },
        ..request(true)
    }
}

#[test]
fn regex_rejected_subwords_do_not_spend_the_accepted_cap() {
    let text = format!("{}id", "userid ".repeat(60));
    let query = GrepRequest { max_matches_per_file: Some(1), ..regex_request() };
    let out = grep_text("sample.txt", &text, &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 1);
    assert_eq!((out.matches[0].start, out.matches[0].end), (420, 422));
    assert!(!out.truncated);
}

#[test]
fn folded_literal_acceptance_uses_original_coordinates_and_ascii_neighbours() {
    let text = format!("{}Kid", "userid ".repeat(60));
    let query = GrepRequest {
        needle: GrepNeedle::Literal { text: "ID".into(), case_insensitive: true },
        max_matches_per_file: Some(1),
        ..request(true)
    };
    let out = grep_text("sample.txt", &text, &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 1);
    assert_eq!((out.matches[0].start, out.matches[0].end), (423, 425));
    assert_eq!(out.matches[0].text, "id");
    assert!(!out.truncated);
}

#[test]
fn capacity_zero_is_truthful_after_whole_word_filtering() {
    for mut query in [request(true), regex_request()] {
        query.max_matches_per_file = Some(0);
        for (text, truncated) in [(format!("{}id", "userid ".repeat(60)), true), ("userid ".repeat(60), false)] {
            let out = grep_text("sample.txt", &text, &query, &IndexLimits::DEFAULT).unwrap();
            assert!(out.matches.is_empty());
            assert_eq!(out.truncated, truncated);
        }
    }
}

#[test]
fn exactly_the_accepted_cap_is_complete_but_one_extra_word_is_truncated() {
    for mut query in [request(true), regex_request()] {
        query.max_matches_per_file = Some(1);
        for (tail, truncated) in [("id", false), ("id id", true)] {
            let text = format!("{}{tail}", "userid ".repeat(60));
            let out = grep_text("sample.txt", &text, &query, &IndexLimits::DEFAULT).unwrap();
            assert_eq!(out.matches.len(), 1);
            assert_eq!(out.matches[0].start, 420);
            assert_eq!(out.truncated, truncated);
        }
    }
}

#[test]
fn regex_empty_matches_advance_after_acceptance_and_rejection() {
    let query = GrepRequest {
        needle: GrepNeedle::Regex { pattern: "a*".into(), case_insensitive: false, multi_line: false },
        max_matches_per_file: Some(1),
        ..request(true)
    };
    let accepted = grep_text("sample.txt", "!!", &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(accepted.matches.len(), 1);
    assert_eq!((accepted.matches[0].start, accepted.matches[0].end), (0, 0));
    assert!(accepted.truncated);
    let rejected = grep_text("sample.txt", "xxxxxxxx", &query, &IndexLimits::DEFAULT).unwrap();
    assert!(rejected.matches.is_empty());
    assert!(!rejected.truncated);
}

#[test]
fn the_global_budget_is_spent_by_words_and_reports_remaining_files() {
    use codevalanche_index_core::grep::grep_catalog;
    use codevalanche_index_core::walk::{walk, WalkOptions};
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };
    let temp = std::env::temp_dir();
    let root = temp.join(format!(
        "cv-word-budget-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir(&root).unwrap();
    struct OwnedRoot(std::path::PathBuf);
    impl Drop for OwnedRoot {
        fn drop(&mut self) {
            assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
    let _owned = OwnedRoot(root.clone());
    for file in ["a.txt", "b.txt"] {
        fs::write(root.join(file), format!("{}id", "userid ".repeat(60))).unwrap();
    }
    let catalog = walk(&root, &WalkOptions::default_for(&root).unwrap(), &IndexLimits::DEFAULT).unwrap().catalog;
    let query = GrepRequest { max_matches: Some(1), max_matches_per_file: Some(1), ..request(true) };
    let out = grep_catalog(&root, &catalog, &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.total_matches, 1);
    assert_eq!(out.files.len(), 1);
    assert_eq!(out.files[0].matches[0].start, 420);
    assert!(!out.files[0].truncated);
    assert!(out.truncated);
}

#[test]
fn rejected_literal_overlap_does_not_hide_a_later_whole_word() {
    let query =
        GrepRequest { needle: GrepNeedle::Literal { text: "aa-a".into(), case_insensitive: false }, ..request(true) };
    let out = grep_text("sample.txt", "aa-aa-a", &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 1);
    assert_eq!((out.matches[0].start, out.matches[0].end), (3, 7));
    assert!(!out.truncated);
}

#[test]
fn rejected_regex_overlap_does_not_hide_a_later_whole_word() {
    let query = GrepRequest {
        needle: GrepNeedle::Regex { pattern: "aa-a".into(), case_insensitive: false, multi_line: false },
        ..request(true)
    };
    let out = grep_text("sample.txt", "aa-aa-a", &query, &IndexLimits::DEFAULT).unwrap();
    assert_eq!(out.matches.len(), 1);
    assert_eq!((out.matches[0].start, out.matches[0].end), (3, 7));
    assert!(!out.truncated);
}

#[test]
fn accepted_matches_keep_the_existing_non_overlapping_cursor() {
    for needle in [
        GrepNeedle::Literal { text: "aa".into(), case_insensitive: false },
        GrepNeedle::Regex { pattern: "aa".into(), case_insensitive: false, multi_line: false },
    ] {
        let query = GrepRequest { needle, ..request(false) };
        let out = grep_text("sample.txt", "aaaa", &query, &IndexLimits::DEFAULT).unwrap();
        assert_eq!(out.matches.iter().map(|m| (m.start, m.end)).collect::<Vec<_>>(), [(0, 2), (2, 4)]);
        assert!(!out.truncated);
    }
}
