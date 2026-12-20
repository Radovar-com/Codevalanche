use codevalanche_text_core::diff::{apply_unified_diff, parse_unified_diff, ApplyOptions};
use codevalanche_text_core::TextLimits;

fn apply(target: &str, patch: &str) -> codevalanche_text_core::diff::ApplyOutcome {
    let parsed = parse_unified_diff(patch, &TextLimits::DEFAULT).expect("a hand-written standard diff parses");
    apply_unified_diff(target, &parsed, &ApplyOptions::STRICT, &TextLimits::DEFAULT)
        .expect("valid target is within bounds")
}

#[test]
fn control_replacing_a_terminated_tail_preserves_exact_lf() {
    let out = apply("old\n", "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n");
    assert_eq!((out.applied, out.rejected), (1, 0));
    assert_eq!(out.text.as_bytes(), b"new\n");
}

#[test]
fn control_unterminated_context_survives_a_non_eof_edit() {
    let out =
        apply("old\ntail", "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-old\n+new\n tail\n\\ No newline at end of file\n");
    assert_eq!((out.applied, out.rejected), (1, 0));
    assert_eq!(out.text.as_bytes(), b"new\ntail");
}

#[test]
fn control_context_mismatch_is_rejected_without_rewriting_target() {
    let out = apply(
        "different",
        "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
    );
    assert_eq!((out.applied, out.rejected), (0, 1));
    assert_eq!(out.text.as_bytes(), b"different");
}

#[test]
fn h_z11_104_replaced_eof_without_newline_must_not_gain_lf() {
    let patch =
        "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    let parsed = parse_unified_diff(patch, &TextLimits::DEFAULT).unwrap();
    assert!(
        parsed.no_newline_at_eof_old && parsed.no_newline_at_eof_new,
        "the real parser recognized the byte contract"
    );
    let out = apply_unified_diff("old", &parsed, &ApplyOptions::STRICT, &TextLimits::DEFAULT).unwrap();
    assert_eq!(
        (out.applied, out.rejected),
        (1, 0),
        "the payload is applied cleanly, so a refusal cannot explain the difference"
    );
    println!("replacement observed bytes={:?}", out.text.as_bytes());
    assert_eq!(out.text.as_bytes(), b"new", "an explicit new-side no-newline marker controls the final byte");
}

#[test]
fn h_z11_104_new_file_without_newline_must_not_gain_lf() {
    let patch = "--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+created\n\\ No newline at end of file\n";
    let parsed = parse_unified_diff(patch, &TextLimits::DEFAULT).unwrap();
    assert!(parsed.no_newline_at_eof_new);
    let out = apply_unified_diff("", &parsed, &ApplyOptions::STRICT, &TextLimits::DEFAULT).unwrap();
    assert_eq!((out.applied, out.rejected), (1, 0));
    println!("creation observed bytes={:?}", out.text.as_bytes());
    assert_eq!(out.text.as_bytes(), b"created", "creation must also honor the new-side EOF marker");
}

#[test]
fn eof_polarity_is_preserved_in_both_directions() {
    for (old, new, patch) in [
        ("old", "new\n", "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n"),
        ("old\n", "new", "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n"),
        (
            "old",
            "new",
            "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
        ),
    ] {
        let parsed = parse_unified_diff(patch, &TextLimits::DEFAULT).unwrap();
        for (target, expected, reverse) in [(old, new, false), (new, old, true)] {
            let options = ApplyOptions { reverse, ..ApplyOptions::STRICT };
            let out = apply_unified_diff(target, &parsed, &options, &TextLimits::DEFAULT).unwrap();
            assert_eq!((out.applied, out.rejected), (1, 0));
            assert_eq!(out.text.as_bytes(), expected.as_bytes(), "reverse={reverse}, patch={patch}");
        }
    }
}

#[test]
fn deletion_at_eof_uses_the_surviving_new_side_and_empty_files_stay_empty() {
    for (target, patch, expected) in [
        ("a\nb", "--- a/f\n+++ b/f\n@@ -1,2 +1 @@\n a\n-b\n\\ No newline at end of file\n", "a\n"),
        ("old", "--- a/f\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n\\ No newline at end of file\n", ""),
        ("", "--- a/f\n+++ b/f\n", ""),
    ] {
        let out = apply(target, patch);
        assert_eq!(out.rejected, 0);
        assert_eq!(out.text.as_bytes(), expected.as_bytes());
    }
}

#[test]
fn non_eof_hunk_without_metadata_keeps_the_untouched_unterminated_tail() {
    let out = apply("old\ntail", "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n");
    assert_eq!((out.applied, out.rejected), (1, 0));
    assert_eq!(out.text.as_bytes(), b"new\ntail");
}

#[test]
fn rejected_eof_hunk_does_not_apply_its_metadata_to_an_earlier_success() {
    let patch = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+A\n@@ -3 +3 @@\n-wrong\n\\ No newline at end of file\n+C\n\\ No newline at end of file\n";
    let out = apply("a\nb\nc", patch);
    assert_eq!((out.applied, out.rejected), (1, 1));
    assert_eq!(out.text.as_bytes(), b"A\nb\nc");
}

#[test]
fn result_byte_budget_counts_the_requested_terminator_before_allocation() {
    let limits = TextLimits { max_document_bytes: 3, ..TextLimits::DEFAULT };
    for (patch, accepted) in [
        (
            "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
            true,
        ),
        ("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n", false),
    ] {
        let parsed = parse_unified_diff(patch, &TextLimits::DEFAULT).unwrap();
        let out = apply_unified_diff("old", &parsed, &ApplyOptions::STRICT, &limits);
        if accepted {
            assert_eq!(out.unwrap().text, "new");
        } else {
            assert_eq!(out.unwrap_err().code, codevalanche_text_core::TextErrorCode::LimitExceeded);
        }
    }
}
