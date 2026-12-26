//! Tests for [`crate::candidates`].
//!
//! In their own file because the fixture needs a real directory AND a catalog
//! the test controls: the entry flags that decide most of this behaviour —
//! `is_link`, `content_skipped`, an inflated `size` — are produced by a walk,
//! and depending on the host filesystem to produce them would make the suite
//! pass or fail on whether Windows developer mode happens to be on.

use super::*;
use crate::catalog::{FileEntry, FileIdentity};
use std::fs;

struct Fixture {
    dir: std::path::PathBuf,
    catalog: Catalog,
}

impl Fixture {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir()
            .join(format!("codevalanche-candidates-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create fixture root");
        let catalog = Catalog::new(dir.display().to_string());
        Self { dir, catalog }
    }

    fn write(&mut self, relative: &str, bytes: &[u8]) -> &mut Self {
        let target = self.dir.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&target, bytes).expect("write fixture file");
        self.catalog.insert(FileEntry {
            path: relative.to_owned(),
            identity: FileIdentity { size: bytes.len() as u64, modified_ms: None, sha256: None },
            is_dir: false,
            is_link: false,
            content_skipped: false,
        });
        self
    }

    /// An entry the filesystem does not back, or backs differently: for paths
    /// that must be refused or reported rather than read.
    fn claim(&mut self, relative: &str, mutate: impl FnOnce(&mut FileEntry)) -> &mut Self {
        let mut entry = FileEntry {
            path: relative.to_owned(),
            identity: FileIdentity { size: 1, modified_ms: None, sha256: None },
            is_dir: false,
            is_link: false,
            content_skipped: false,
        };
        mutate(&mut entry);
        self.catalog.insert(entry);
        self
    }

    fn run(&self, needle: &GrepNeedle, whole_word: bool) -> CandidateReport {
        find_candidate_paths(
            &self.dir,
            &self.catalog,
            needle,
            &[],
            &[],
            whole_word,
            &IndexLimits::DEFAULT,
        )
        .expect("candidate scan")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn literal(text: &str) -> GrepNeedle {
    GrepNeedle::Literal { text: text.to_owned(), case_insensitive: false }
}

#[test]
fn a_symlink_is_never_read_through() {
    // Reading through an unfollowed link searches content that is not in this
    // workspace. Grep refuses it; a pre-pass that did not would hand the report
    // a candidate whose matches live outside the root.
    let mut fixture = Fixture::new("link");
    fixture.write("real.txt", b"needle\n").claim("outside-link", |entry| entry.is_link = true);

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(report.paths, vec!["real.txt".to_owned()]);
    assert_eq!(report.files_skipped, 1);
    assert!(report.errors.is_empty(), "a link is policy, not an error");
}

#[test]
fn an_oversized_or_already_skipped_entry_is_not_re_litigated() {
    let mut fixture = Fixture::new("oversized");
    fixture
        .write("real.txt", b"needle\n")
        .claim("huge.log", |entry| entry.identity.size = 64 * 1024 * 1024)
        .claim("already-skipped.bin", |entry| entry.content_skipped = true);

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(report.paths, vec!["real.txt".to_owned()]);
    assert_eq!(report.files_skipped, 2);
    assert!(report.errors.is_empty(), "neither was opened at all");
}

#[test]
fn a_catalog_entry_that_escapes_the_root_is_refused_and_reported() {
    // The entry did not come from this walk. Resolving it would read outside the
    // workspace, so it is refused -- and REPORTED, because a silent refusal is
    // indistinguishable from a file that simply had no matches.
    let mut fixture = Fixture::new("escape");
    fixture
        .write("real.txt", b"needle\n")
        .claim("../outside.txt", |_| {})
        .claim("/etc/passwd", |_| {});

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(report.paths, vec!["real.txt".to_owned()]);
    assert_eq!(report.files_skipped, 2);
    assert_eq!(report.unscanned.len(), 2, "{:?}", report.unscanned);
    assert!(
        report.unscanned.iter().all(|skip| skip.reason == "path_invalid"),
        "{:?}",
        report.unscanned,
    );
    assert!(
        report.errors.is_empty(),
        "a NAMED refusal belongs in `unscanned`; `errors` means an unenumerable gap: {:?}",
        report.errors,
    );
}

#[test]
fn a_vanished_file_is_named_rather_than_a_silent_absence() {
    let mut fixture = Fixture::new("vanished");
    fixture.write("here.txt", b"needle\n").claim("gone.txt", |_| {});

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(report.paths, vec!["here.txt".to_owned()]);
    assert_eq!(report.unscanned.len(), 1, "{:?}", report.unscanned);
    assert_eq!(report.unscanned[0].path, "gone.txt");
    assert_eq!(report.unscanned[0].reason, "read_failed");
    assert!(report.errors.is_empty(), "{:?}", report.errors);
}

#[test]
fn one_undecodable_file_is_named_and_does_not_end_the_pass() {
    // The defect this split exists for. A latin1 file is ordinary in a real
    // repository; before this, its refusal travelled in `errors`, and the only
    // consumer refused the whole request on a non-empty `errors` -- so ONE such
    // file made search answer nothing at all for every other file in the tree.
    let mut fixture = Fixture::new("latin1");
    fixture
        .write("ok.txt", b"needle here\n")
        // 0xE9 is a lone continuation-less high byte: `e-acute` in latin1, and
        // not valid UTF-8 in any position.
        .write("latin1.txt", b"caf\xE9 needle\n")
        .write("other.txt", b"needle too\n");

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(
        report.paths,
        vec!["ok.txt".to_owned(), "other.txt".to_owned()],
        "the decodable files still answer",
    );
    assert_eq!(report.unscanned.len(), 1, "{:?}", report.unscanned);
    assert_eq!(report.unscanned[0].path, "latin1.txt");
    assert_eq!(report.unscanned[0].reason, "invalid_utf8");
    assert!(
        report.errors.is_empty(),
        "one undecodable file is a named gap, not an unenumerable one: {:?}",
        report.errors,
    );
    assert!(!report.truncated, "nothing hit a budget");
}

#[test]
fn more_unscanned_files_than_the_report_can_name_becomes_a_refusal() {
    // The list is capped, and past the cap it stops being an enumeration. A
    // caller repairs a named gap by reading that file itself; it cannot repair a
    // gap it was never told the name of. So the overflow moves to `errors`,
    // which is the channel callers refuse on -- tolerating a partial answer only
    // as far as the report can actually account for it.
    let mut fixture = Fixture::new("unscanned-overflow");
    fixture.write("here.txt", b"needle\n");
    for index in 0..(MAX_REPORTED_ERRORS + 5) {
        fixture.claim(&format!("gone-{index:03}.txt"), |_| {});
    }

    let report = fixture.run(&literal("needle"), false);
    assert_eq!(report.paths, vec!["here.txt".to_owned()]);
    assert_eq!(report.unscanned.len(), MAX_REPORTED_ERRORS, "the cap did not hold");
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(
        report.errors[0].contains(&(MAX_REPORTED_ERRORS + 5).to_string()),
        "the refusal does not say how many were unaccounted for: {:?}",
        report.errors,
    );

    // A caller in this process gets every name, and then there is no refusal.
    let whole = find_candidate_paths_while(
        &fixture.dir, &fixture.catalog, &literal("needle"), &[], &[], false,
        &IndexLimits::DEFAULT, &|| true,
    )
    .expect("candidate scan");
    assert_eq!(whole.paths, report.paths);
    assert_eq!(whole.unscanned.len(), MAX_REPORTED_ERRORS + 5);
    assert!(whole.errors.is_empty(), "{:?}", whole.errors);
}

#[test]
fn unicode_content_and_needles_match_by_bytes_not_by_luck() {
    let mut fixture = Fixture::new("unicode");
    fixture
        .write("accents.txt", "café naïve résumé\n".as_bytes())
        .write("cjk.txt", "日本語のテキスト\n".as_bytes())
        .write("emoji.txt", "🎉 party 🎉\n".as_bytes())
        .write("plain.txt", b"nothing here\n");

    assert_eq!(fixture.run(&literal("café"), false).paths, vec!["accents.txt".to_owned()]);
    assert_eq!(fixture.run(&literal("テキスト"), false).paths, vec!["cjk.txt".to_owned()]);
    assert_eq!(fixture.run(&literal("🎉"), false).paths, vec!["emoji.txt".to_owned()]);
    assert!(fixture.run(&literal("zzz"), false).paths.is_empty());
}

#[test]
fn case_insensitive_matching_folds_non_ascii_the_way_the_product_does() {
    let mut fixture = Fixture::new("fold");
    fixture.write("upper.txt", "CAFÉ ΔΕΛΤΑ\n".as_bytes());

    let folded = GrepNeedle::Literal { text: "café".to_owned(), case_insensitive: true };
    assert_eq!(fixture.run(&folded, false).paths, vec!["upper.txt".to_owned()]);
    let greek = GrepNeedle::Literal { text: "δελτα".to_owned(), case_insensitive: true };
    assert_eq!(fixture.run(&greek, false).paths, vec!["upper.txt".to_owned()]);
    // The exact form must NOT match, or the fold is doing nothing and the two
    // assertions above pass for the wrong reason.
    assert!(fixture.run(&literal("café"), false).paths.is_empty());
}

#[test]
fn a_capital_whose_lowercase_is_a_different_width_still_makes_a_file_a_candidate() {
    // I5, in the shape a user reports it: two files that both contain "100 k
    // of" as far as a case-insensitive reader is concerned, and only one of
    // them came back. `\u{212A}` KELVIN SIGN lowercases to a plain `k`, and the
    // fold this pass used to call declined every capital whose lowercase was a
    // different number of UTF-8 bytes.
    //
    // The plain file is the control and it is not decoration: a pre-pass that
    // started admitting everything would satisfy the first assertion alone.
    let mut fixture = Fixture::new("width-changing");
    fixture
        .write("kelvin.ts", "const t = \"100 \u{212A} of ice\"\n".as_bytes())
        .write("plain.ts", "const t = \"100 k of ice\"\n".as_bytes())
        .write("absent.ts", "const t = \"nothing to see\"\n".as_bytes());

    let folded = GrepNeedle::Literal { text: "100 k of".to_owned(), case_insensitive: true };
    let mut paths = fixture.run(&folded, false).paths;
    paths.sort();
    assert_eq!(paths, vec!["kelvin.ts".to_owned(), "plain.ts".to_owned()]);

    // The other direction: the KELVIN SIGN is in the NEEDLE, which is what a
    // user gets by pasting from a document that has one.
    let pasted = GrepNeedle::Literal { text: "100 \u{212A} of".to_owned(), case_insensitive: true };
    let mut paths = fixture.run(&pasted, false).paths;
    paths.sort();
    assert_eq!(paths, vec!["kelvin.ts".to_owned(), "plain.ts".to_owned()]);

    // And the fold is still a fold, not a shrug: exact matching separates them.
    assert_eq!(fixture.run(&literal("100 k of"), false).paths, vec!["plain.ts".to_owned()]);
}

#[test]
fn whole_word_reads_the_neighbours_out_of_the_original_document() {
    // The one place this pass looks at an OFFSET rather than at a yes/no, and
    // therefore the one place a folded offset could decide a file's fate. Both
    // files hold a match; only the second stands alone. Judging the neighbours
    // at the folded offset would inspect two bytes to the left of the real
    // match — inside the KELVIN SIGN, whose bytes are not word bytes — and admit
    // the glued file as though the match were standalone.
    let mut fixture = Fixture::new("wholeword-width");
    fixture
        .write("glued.ts", "\u{212A}\u{212A}\u{212A}xFOO\n".as_bytes())
        .write("standalone.ts", "\u{212A}\u{212A}\u{212A} FOO\n".as_bytes());

    let folded = GrepNeedle::Literal { text: "foo".to_owned(), case_insensitive: true };
    assert_eq!(fixture.run(&folded, true).paths, vec!["standalone.ts".to_owned()]);
    // Without the flag both are candidates, or the assertion above proves
    // nothing about whole-word.
    let mut both = fixture.run(&folded, false).paths;
    both.sort();
    assert_eq!(both, vec!["glued.ts".to_owned(), "standalone.ts".to_owned()]);
}

#[test]
fn whole_word_admits_only_files_where_the_match_stands_alone() {
    let mut fixture = Fixture::new("wholeword");
    fixture
        .write("standalone.txt", b"the needle is here\n")
        .write("inside.txt", b"needleful subneedle\n")
        .write("punctuated.txt", b"(needle),\n")
        // The incumbent's word class is ASCII, so an accented neighbour does NOT
        // make this part of a larger word.
        .write("accented.txt", "café needle\n".as_bytes());

    let mut paths = fixture.run(&literal("needle"), true).paths;
    paths.sort();
    assert_eq!(
        paths,
        vec![
            "accented.txt".to_owned(),
            "punctuated.txt".to_owned(),
            "standalone.txt".to_owned(),
        ],
    );
    // Without the flag the substring-only file IS a candidate, or this test
    // proves nothing about the flag.
    assert!(fixture.run(&literal("needle"), false).paths.contains(&"inside.txt".to_owned()));
}

#[test]
fn an_empty_needle_is_refused_rather_than_matching_everything() {
    let fixture = Fixture::new("empty");
    let error = find_candidate_paths(
        &fixture.dir,
        &fixture.catalog,
        &literal(""),
        &[],
        &[],
        false,
        &IndexLimits::DEFAULT,
    )
    .expect_err("an empty needle is refused");
    assert_eq!(error.code, IndexErrorCode::MalformedQuery);
}

#[test]
fn a_missing_root_is_a_typed_refusal() {
    let catalog = Catalog::new("nowhere".to_owned());
    let error = find_candidate_paths(
        std::path::Path::new("this-root-does-not-exist-xyz"),
        &catalog,
        &literal("needle"),
        &[],
        &[],
        false,
        &IndexLimits::DEFAULT,
    )
    .expect_err("a missing root is refused");
    assert_eq!(error.code, IndexErrorCode::RootMissing);
}

#[test]
fn include_and_exclude_filter_the_same_way_grep_does() {
    let mut fixture = Fixture::new("filters");
    fixture
        .write("src/a.ts", b"needle\n")
        .write("src/b.js", b"needle\n")
        .write("docs/c.md", b"needle\n");

    let only_ts = find_candidate_paths(
        &fixture.dir,
        &fixture.catalog,
        &literal("needle"),
        &["**/*.ts".to_owned()],
        &[],
        false,
        &IndexLimits::DEFAULT,
    )
    .expect("scan");
    assert_eq!(only_ts.paths, vec!["src/a.ts".to_owned()]);

    let upper_case_filter = find_candidate_paths(
        &fixture.dir,
        &fixture.catalog,
        &literal("needle"),
        &["**/*.TS".to_owned()],
        &[],
        false,
        &IndexLimits::DEFAULT,
    )
    .expect("scan");
    assert_eq!(
        upper_case_filter.paths, only_ts.paths,
        "workspace path filters are case-insensitive like the incumbent"
    );

    // An exclude beats an include, which is grep's rule and therefore this one.
    let excluded = find_candidate_paths(
        &fixture.dir,
        &fixture.catalog,
        &literal("needle"),
        &["**/*.ts".to_owned()],
        &["src/**".to_owned()],
        false,
        &IndexLimits::DEFAULT,
    )
    .expect("scan");
    assert!(excluded.paths.is_empty(), "{:?}", excluded.paths);
}

#[test]
fn a_document_the_fold_makes_longer_is_still_searched() {
    // The regression this test exists to prevent was introduced by the fix for
    // I5 and found by the adversarial pass, not by the change that caused it.
    //
    // `max_document_bytes` was being checked against the FOLDED haystack. Two of
    // the twenty-six width-changing capitals GROW when they fold - U+023A and
    // U+023E go from two bytes to three - so a file that clears the caller's size
    // gate can exceed it after folding. The refusal does not quietly skip that one
    // file either: it propagates out and empties the ENTIRE candidate answer for
    // the workspace, the same failure shape removed from the decode path one
    // commit earlier. A 4 MiB file needs only three hundred of these characters
    // to tip over.
    //
    // The cap describes the document the caller handed us. Our own folded copy of
    // it is not the caller's business.
    let mut fixture = Fixture::new("fold-grows-past-cap");
    // Ten U+023A occupy twenty bytes and fold to thirty, so this file sits exactly
    // on the cap before folding and four bytes past it after.
    let mut body = "Ⱥ".repeat(10);
    body.push_str("needle");
    let cap = body.len() as u64;
    fixture.write("grows.ts", body.as_bytes());
    fixture.write("plain.ts", b"needle");

    let limits = IndexLimits { max_indexed_file_bytes: cap, ..IndexLimits::DEFAULT };
    let folded = GrepNeedle::Literal { text: "needle".to_owned(), case_insensitive: true };

    for whole_word in [false, true] {
        let report = find_candidate_paths(
            &fixture.dir,
            &fixture.catalog,
            &folded,
            &[],
            &[],
            whole_word,
            &limits,
        )
        .expect("the fold's own expansion must never refuse the query");
        let mut paths = report.paths.clone();
        paths.sort();
        // Both files must come back. `plain.ts` is what proves the failure was
        // total rather than confined to the oversized file: before the fix the
        // error emptied the whole answer and this one vanished with it.
        assert_eq!(
            paths,
            vec!["grows.ts".to_owned(), "plain.ts".to_owned()],
            "whole_word={whole_word}: the fold grew the document past the cap and took the whole answer down",
        );
    }
}

#[test]
fn dense_legacy_text_and_late_nul_are_named_instead_of_silently_removed() {
    let mut fixture = Fixture::new("a03-density");
    let mut dense = vec![0xe9; 300];
    dense.extend_from_slice(b" needle");
    let mut late_nul = vec![b'a'; 1500];
    late_nul.extend_from_slice(b"\0 needle");
    fixture.write("latin1.csv", &dense).write("late.txt", &late_nul)
        .write("utf8.txt", "été needle".as_bytes()).write("binary.bin", b"\0needle");
    let report = fixture.run(&literal("needle"), false);
    assert!(report.paths.contains(&"utf8.txt".to_owned()));
    for name in ["latin1.csv", "late.txt"] {
        assert!(report.paths.iter().any(|p| p == name) ||
            report.unscanned.iter().any(|entry| entry.path == name),
            "{name} disappeared without a candidate or named uncertainty: {report:?}");
    }
    assert!(!report.paths.contains(&"binary.bin".to_owned()));
    assert!(report.errors.is_empty());
    assert!(!report.truncated);
}

#[test]
fn candidate_matching_keeps_literal_raw_crlf_and_bare_cr() {
    let mut fixture = Fixture::new("a03-raw-newline");
    fixture.write("crlf.txt", b"alpha\r\nbeta\r\n")
        .write("cr.txt", b"alpha\rbeta\r").write("lf.txt", b"alpha\nbeta\n");
    assert_eq!(fixture.run(&literal("alpha\r\nbeta"), false).paths, vec!["crlf.txt"]);
    assert_eq!(fixture.run(&literal("alpha\rbeta"), false).paths, vec!["cr.txt"]);
    assert_eq!(fixture.run(&literal("alpha\nbeta"), false).paths, vec!["lf.txt"]);
    assert_eq!(fixture.run(&literal("alpha"), false).paths.len(), 3);
}
