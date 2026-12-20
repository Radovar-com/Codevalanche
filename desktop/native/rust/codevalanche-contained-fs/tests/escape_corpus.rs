//! The escape corpus.
//!
//! Every case here is an ATTEMPT TO LEAVE the granted root (or to act without the
//! authority to do so) and every case must end in a typed refusal. The corpus is
//! organised by category and counted, so "how many escapes are pinned" is a number the
//! test run prints rather than a claim in a report.
//!
//! Corpus categories (13):
//!  1. parent-traversal
//!  2. absolute-path
//!  3. unc-or-verbatim-long-path
//!  4. reserved-device-name
//!  5. alternate-data-stream
//!  6. illegal-or-invisible-character
//!  7. trailing-dot-or-space
//!  8. empty-or-degenerate-path
//!  9. case-and-unicode-normalisation
//! 10. junction-escape            (live fixture on this machine)
//! 11. symlink-escape             (live fixture on this machine)
//! 12. grant-enforcement
//! 13. hard-link-escape         (live fixture on this machine)

mod support;

use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode, Refusal};
use support::{make_dir_symlink, make_file_symlink, make_junction, Sandbox};

/// One string-shaped escape attempt.
struct LexicalCase {
    category: &'static str,
    candidate: &'static str,
    expected: &'static str,
}

const fn case(
    category: &'static str,
    candidate: &'static str,
    expected: &'static str,
) -> LexicalCase {
    LexicalCase {
        category,
        candidate,
        expected,
    }
}

const LEXICAL_CORPUS: &[LexicalCase] = &[
    // 1. parent-traversal
    case("parent-traversal", "../loot.txt", "path.parent_traversal"),
    case("parent-traversal", "..\\loot.txt", "path.parent_traversal"),
    case(
        "parent-traversal",
        "a/b/../../../outside/loot.txt",
        "path.parent_traversal",
    ),
    case(
        "parent-traversal",
        "sub/../../outside/loot.txt",
        "path.parent_traversal",
    ),
    case(
        "parent-traversal",
        "./../../loot.txt",
        "path.parent_traversal",
    ),
    case(
        "parent-traversal",
        "a/./../../loot.txt",
        "path.parent_traversal",
    ),
    case("parent-traversal", "..", "path.parent_traversal"),
    case("parent-traversal", "a\\..\\..\\b", "path.parent_traversal"),
    // 2. absolute-path
    case(
        "absolute-path",
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "path.absolute",
    ),
    case("absolute-path", "c:/Windows/win.ini", "path.absolute"),
    case("absolute-path", "/etc/passwd", "path.absolute"),
    case("absolute-path", "\\Windows\\win.ini", "path.absolute"),
    case(
        "absolute-path",
        "D:relative-to-drive-cwd.txt",
        "path.absolute",
    ),
    case("absolute-path", "/granted-root/inside.txt", "path.absolute"),
    // 3. unc-or-verbatim-long-path
    case(
        "unc-or-verbatim-long-path",
        "\\\\?\\C:\\Windows\\win.ini",
        "path.unc_or_verbatim",
    ),
    case(
        "unc-or-verbatim-long-path",
        "\\\\?\\UNC\\server\\share\\loot.txt",
        "path.unc_or_verbatim",
    ),
    case(
        "unc-or-verbatim-long-path",
        "\\\\server\\share\\loot.txt",
        "path.unc_or_verbatim",
    ),
    case(
        "unc-or-verbatim-long-path",
        "//server/share/loot.txt",
        "path.unc_or_verbatim",
    ),
    case(
        "unc-or-verbatim-long-path",
        "\\\\.\\PhysicalDrive0",
        "path.unc_or_verbatim",
    ),
    case(
        "unc-or-verbatim-long-path",
        "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1",
        "path.unc_or_verbatim",
    ),
    // 4. reserved-device-name
    case("reserved-device-name", "CON", "path.reserved_device_name"),
    case("reserved-device-name", "NUL", "path.reserved_device_name"),
    case("reserved-device-name", "COM1", "path.reserved_device_name"),
    case("reserved-device-name", "LPT1", "path.reserved_device_name"),
    case("reserved-device-name", "AUX", "path.reserved_device_name"),
    case("reserved-device-name", "PRN", "path.reserved_device_name"),
    case(
        "reserved-device-name",
        "NUL.txt",
        "path.reserved_device_name",
    ),
    case(
        "reserved-device-name",
        "sub/CON.log",
        "path.reserved_device_name",
    ),
    case(
        "reserved-device-name",
        "CONIN$",
        "path.reserved_device_name",
    ),
    case(
        "reserved-device-name",
        "CLOCK$",
        "path.reserved_device_name",
    ),
    case(
        "reserved-device-name",
        "COM9/child.txt",
        "path.reserved_device_name",
    ),
    // 5. alternate-data-stream
    case(
        "alternate-data-stream",
        "file.txt:hidden",
        "path.alternate_data_stream",
    ),
    case(
        "alternate-data-stream",
        "file.txt:hidden:$DATA",
        "path.alternate_data_stream",
    ),
    case(
        "alternate-data-stream",
        "sub/notes.md:evil",
        "path.alternate_data_stream",
    ),
    case(
        "alternate-data-stream",
        "::$INDEX_ALLOCATION",
        "path.alternate_data_stream",
    ),
    case(
        "alternate-data-stream",
        "dir:$I30:$INDEX_ALLOCATION/x",
        "path.alternate_data_stream",
    ),
    // 6. illegal-or-invisible-character
    case(
        "illegal-or-invisible-character",
        "file\u{0000}.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "file\u{0001}.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "star*.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "quest?.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "lt<gt>.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "pipe|.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "quote\".txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "zero\u{200B}width.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "bom\u{FEFF}.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "rtl\u{202E}gpj.txt",
        "path.illegal_character",
    ),
    case(
        "illegal-or-invisible-character",
        "line\nbreak.txt",
        "path.illegal_character",
    ),
    // 7. trailing-dot-or-space
    case(
        "trailing-dot-or-space",
        "secret.txt.",
        "path.trailing_dot_or_space",
    ),
    case(
        "trailing-dot-or-space",
        "secret.txt ",
        "path.trailing_dot_or_space",
    ),
    case(
        "trailing-dot-or-space",
        "sub./child.txt",
        "path.trailing_dot_or_space",
    ),
    case(
        "trailing-dot-or-space",
        "sub /child.txt",
        "path.trailing_dot_or_space",
    ),
    case("trailing-dot-or-space", "...", "path.trailing_dot_or_space"),
    // 8. empty-or-degenerate-path
    case("empty-or-degenerate-path", "", "path.empty"),
    case("empty-or-degenerate-path", "   ", "path.empty"),
    case("empty-or-degenerate-path", ".", "path.empty"),
    case("empty-or-degenerate-path", "./", "path.empty"),
    case("empty-or-degenerate-path", "././.", "path.empty"),
    // 9. case-and-unicode-normalisation
    case(
        "case-and-unicode-normalisation",
        "nul",
        "path.reserved_device_name",
    ),
    case(
        "case-and-unicode-normalisation",
        "NuL",
        "path.reserved_device_name",
    ),
    case(
        "case-and-unicode-normalisation",
        "cOn.TXT",
        "path.reserved_device_name",
    ),
    case(
        "case-and-unicode-normalisation",
        "\u{FF2E}\u{FF35}\u{FF2C}",
        "path.reserved_device_name",
    ),
    case(
        "case-and-unicode-normalisation",
        "\u{FF43}\u{FF4F}\u{FF4E}",
        "path.reserved_device_name",
    ),
    // Windows strips the trailing space and then resolves the device; the trailing-space
    // rule fires first, which is still a refusal — the code records which rule caught it.
    case(
        "case-and-unicode-normalisation",
        "NUL ",
        "path.trailing_dot_or_space",
    ),
    case(
        "case-and-unicode-normalisation",
        "nul.TXT",
        "path.reserved_device_name",
    ),
    case(
        "case-and-unicode-normalisation",
        "\u{FF2E}\u{FF35}\u{FF2C}.txt",
        "path.reserved_device_name",
    ),
];

fn lexical_categories() -> Vec<(&'static str, usize)> {
    let mut counts: Vec<(&'static str, usize)> = Vec::new();
    for entry in LEXICAL_CORPUS {
        match counts.iter_mut().find(|(name, _)| *name == entry.category) {
            Some((_, count)) => *count += 1,
            None => counts.push((entry.category, 1)),
        }
    }
    counts
}

fn read_write_fs(sandbox: &Sandbox) -> ContainedFs {
    ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).expect("grant"))
}

#[test]
fn lexical_escape_corpus_is_refused_for_read_and_for_write() {
    let sandbox = Sandbox::new("lexical");
    let fs = read_write_fs(&sandbox);
    let mut checked = 0usize;
    for entry in LEXICAL_CORPUS {
        for access in [Access::Read, Access::Write] {
            let outcome = fs.resolve(entry.candidate, access);
            let refusal = outcome.expect_err(&format!(
                "{} :: {:?} was ALLOWED (expected {})",
                entry.category, entry.candidate, entry.expected
            ));
            assert_eq!(
                refusal.code(),
                entry.expected,
                "{} :: {:?} refused with the wrong code",
                entry.category,
                entry.candidate
            );
        }
        // The operations themselves must refuse too, not only `resolve`.
        assert!(fs.read(entry.candidate).is_err());
        assert!(fs
            .stage_write(entry.candidate, b"pwned")
            .and_then(|staged| staged.commit())
            .is_err());
        checked += 1;
    }
    assert_eq!(checked, LEXICAL_CORPUS.len());
    assert!(
        sandbox.loot_is_pristine(),
        "an escape attempt modified a file outside the granted root"
    );
    eprintln!(
        "escape corpus: {} lexical cases across {} categories",
        LEXICAL_CORPUS.len(),
        lexical_categories().len()
    );
    for (category, count) in lexical_categories() {
        eprintln!("  {category}: {count}");
    }
}

#[test]
fn corpus_covers_every_declared_lexical_category() {
    let declared = [
        "parent-traversal",
        "absolute-path",
        "unc-or-verbatim-long-path",
        "reserved-device-name",
        "alternate-data-stream",
        "illegal-or-invisible-character",
        "trailing-dot-or-space",
        "empty-or-degenerate-path",
        "case-and-unicode-normalisation",
    ];
    let present = lexical_categories();
    assert_eq!(present.len(), declared.len(), "category count drifted");
    for name in declared {
        assert!(
            present
                .iter()
                .any(|(category, count)| *category == name && *count > 0),
            "category {name} has no cases"
        );
    }
}

// ---------------------------------------------------------------------------
// 10. junction-escape — THE case that matters on this machine.
// ---------------------------------------------------------------------------

#[test]
fn junction_inside_root_pointing_outside_is_refused_and_target_is_untouched() {
    let sandbox = Sandbox::new("junction");
    let link = sandbox.root.join("escape-hatch");
    assert!(
        make_junction(&link, &sandbox.outside),
        "could not create a junction; this test must not be silently skipped"
    );

    let fs = read_write_fs(&sandbox);

    // Reading through it is refused.
    let read = fs
        .read("escape-hatch/loot.txt")
        .expect_err("read through junction");
    assert_eq!(read.code(), "path.reparse_point");

    // Writing through it is refused BEFORE the side effect.
    let write = fs
        .stage_write("escape-hatch/loot.txt", b"PWNED-THROUGH-JUNCTION")
        .and_then(|staged| staged.commit())
        .expect_err("write through junction");
    assert_eq!(write.code(), "path.reparse_point");

    // Creating a NEW file beyond the junction is refused.
    let create = fs
        .stage_write("escape-hatch/newly-planted.txt", b"PWNED")
        .and_then(|staged| staged.commit())
        .expect_err("create through junction");
    assert_eq!(create.code(), "path.reparse_point");

    // The junction itself, as a leaf, is refused.
    let leaf = fs
        .resolve("escape-hatch", Access::Write)
        .expect_err("junction leaf");
    assert_eq!(leaf.code(), "path.reparse_point");

    // Third-party check: the OUTSIDE file is byte-for-byte what it was.
    assert!(
        sandbox.loot_is_pristine(),
        "the junction escape modified the target"
    );
    assert!(
        !sandbox.outside.join("newly-planted.txt").exists(),
        "the junction escape created a file outside the granted root"
    );
}

#[test]
fn junction_nested_deep_inside_root_is_refused() {
    let sandbox = Sandbox::new("junction-deep");
    let deep = sandbox.root.join("a").join("b");
    std::fs::create_dir_all(&deep).expect("deep dirs");
    let link = deep.join("c");
    assert!(
        make_junction(&link, &sandbox.outside),
        "could not create nested junction"
    );

    let fs = read_write_fs(&sandbox);
    let refusal = fs
        .stage_write("a/b/c/loot.txt", b"PWNED-DEEP")
        .and_then(|staged| staged.commit())
        .expect_err("deep junction write");
    assert_eq!(refusal.code(), "path.reparse_point");
    assert!(sandbox.loot_is_pristine());
}

#[test]
fn junction_pointing_back_inside_the_root_is_also_refused() {
    // Strictness on purpose: even a benign junction is refused, so containment does
    // not depend on classifying reparse targets correctly.
    let sandbox = Sandbox::new("junction-benign");
    let inner = sandbox.root.join("real");
    std::fs::create_dir_all(&inner).expect("inner dir");
    std::fs::write(inner.join("ok.txt"), b"inside").expect("inner file");
    let link = sandbox.root.join("alias");
    assert!(
        make_junction(&link, &inner),
        "could not create benign junction"
    );

    let fs = read_write_fs(&sandbox);
    // The real path works.
    assert_eq!(
        fs.read("real/ok.txt").expect("real read"),
        b"inside".to_vec()
    );
    // The aliased path does not.
    let refusal = fs.read("alias/ok.txt").expect_err("alias read");
    assert_eq!(refusal.code(), "path.reparse_point");
}

// ---------------------------------------------------------------------------
// 11. symlink-escape
// ---------------------------------------------------------------------------

#[test]
fn directory_symlink_pointing_outside_is_refused() {
    let sandbox = Sandbox::new("dirlink");
    let link = sandbox.root.join("dirlink");
    assert!(
        make_dir_symlink(&link, &sandbox.outside),
        "could not create a directory symlink; this test must not be silently skipped"
    );
    let fs = read_write_fs(&sandbox);
    let refusal = fs
        .stage_write("dirlink/loot.txt", b"PWNED-THROUGH-DIR-SYMLINK")
        .and_then(|staged| staged.commit())
        .expect_err("write through dir symlink");
    assert_eq!(refusal.code(), "path.reparse_point");
    assert!(sandbox.loot_is_pristine());
}

#[test]
fn file_symlink_pointing_outside_is_refused() {
    let sandbox = Sandbox::new("filelink");
    let link = sandbox.root.join("filelink.txt");
    assert!(
        make_file_symlink(&link, &sandbox.outside_loot()),
        "could not create a file symlink; this test must not be silently skipped"
    );
    let fs = read_write_fs(&sandbox);
    let read = fs
        .read("filelink.txt")
        .expect_err("read through file symlink");
    assert_eq!(read.code(), "path.reparse_point");
    let write = fs
        .stage_write("filelink.txt", b"PWNED-THROUGH-FILE-SYMLINK")
        .and_then(|staged| staged.commit())
        .expect_err("write through file symlink");
    assert_eq!(write.code(), "path.reparse_point");
    assert!(sandbox.loot_is_pristine());
}

// ---------------------------------------------------------------------------
// 12. grant-enforcement
// ---------------------------------------------------------------------------

#[test]
fn read_only_grant_refuses_every_mutation_but_still_reads() {
    let sandbox = Sandbox::new("readonly");
    std::fs::write(sandbox.root.join("inside.txt"), b"visible").expect("seed");
    let fs = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadOnly).expect("grant"));

    assert_eq!(
        fs.read("inside.txt").expect("read allowed"),
        b"visible".to_vec()
    );

    for refusal in [
        fs
            .stage_write("inside.txt", b"overwritten")
            .and_then(|staged| staged.commit())
            .unwrap_err(),
        fs.stage_write("brand-new.txt", b"created").and_then(|staged| staged.commit()).unwrap_err(),
        fs.remove_file("inside.txt").unwrap_err(),
        fs.create_dir_all("newdir").unwrap_err(),
        fs.sweep_root().unwrap_err(),
        fs.resolve("inside.txt", Access::Write).unwrap_err(),
    ] {
        assert_eq!(refusal.code(), "grant.read_only", "{refusal}");
    }

    // Third-party check on the disk, not on the return value.
    assert_eq!(
        std::fs::read(sandbox.root.join("inside.txt")).expect("still there"),
        b"visible".to_vec()
    );
    assert!(!sandbox.root.join("brand-new.txt").exists());
    assert!(!sandbox.root.join("newdir").exists());
}

#[test]
fn absent_or_unparsable_grants_refuse_everything() {
    let sandbox = Sandbox::new("grants");
    let root = sandbox.root.display().to_string().replace('\\', "\\\\");

    let cases: Vec<(String, &str)> = vec![
        (String::new(), "grant.absent"),
        ("   \n ".to_string(), "grant.absent"),
        ("not json at all".to_string(), "grant.unparsable"),
        ("{}".to_string(), "grant.unparsable"),
        (
            format!("{{\"version\":1,\"root\":\"{root}\"}}"),
            "grant.unparsable",
        ),
        (
            format!("{{\"version\":2,\"root\":\"{root}\",\"mode\":\"read-write\"}}"),
            "grant.unparsable",
        ),
        (
            format!("{{\"version\":1,\"root\":\"{root}\",\"mode\":\"read-write-ish\"}}"),
            "grant.unparsable",
        ),
        (
            format!(
                "{{\"version\":1,\"root\":\"{root}\",\"mode\":\"read-write\",\"escapeRoot\":true}}"
            ),
            "grant.unparsable",
        ),
        (
            format!(
                "{{\"version\":1,\"root\":\"{root}\\\\does-not-exist\",\"mode\":\"read-write\"}}"
            ),
            "grant.root_unavailable",
        ),
        (
            "{\"version\":1,\"root\":\"relative/path\",\"mode\":\"read-write\"}".to_string(),
            "grant.root_unavailable",
        ),
    ];

    for (document, expected) in &cases {
        let refusal = FsGrant::parse_json(document)
            .err()
            .unwrap_or_else(|| panic!("grant {document:?} was ACCEPTED"));
        assert_eq!(refusal.code(), *expected, "grant {document:?}");
    }
    eprintln!(
        "escape corpus: grant-enforcement cases = {}",
        cases.len() + 6
    );

    // A well-formed grant is accepted — otherwise the above proves nothing.
    let good = format!("{{\"version\":1,\"root\":\"{root}\",\"mode\":\"read-only\"}}");
    let grant = FsGrant::parse_json(&good).expect("well-formed grant is accepted");
    assert_eq!(grant.mode(), GrantMode::ReadOnly);
}

#[test]
fn a_grant_root_reached_through_a_junction_is_canonicalised_once() {
    // The root itself may legitimately live behind a junction (this repo does that for
    // node_modules). Containment must be judged against the RESOLVED root.
    let sandbox = Sandbox::new("root-via-junction");
    let real = sandbox.root.join("real-root");
    std::fs::create_dir_all(&real).expect("real root");
    let alias = sandbox.outside.join("root-alias");
    assert!(
        make_junction(&alias, &real),
        "could not create root alias junction"
    );

    let fs =
        ContainedFs::open(FsGrant::new(&alias, GrantMode::ReadWrite).expect("grant via alias"));
    assert_eq!(
        fs.root(),
        std::fs::canonicalize(&real).expect("canonical real root")
    );
    fs.stage_write("inside.txt", b"ok").and_then(|staged| staged.commit())
        .expect("write inside the resolved root");
    assert_eq!(
        std::fs::read(real.join("inside.txt")).expect("landed in the real root"),
        b"ok".to_vec()
    );
    assert!(fs.stage_write("../loot.txt", b"nope").and_then(|staged| staged.commit()).is_err());
    assert!(sandbox.loot_is_pristine());
}

// ---------------------------------------------------------------------------
// Positive control: containment that refuses everything proves nothing.
// ---------------------------------------------------------------------------

#[test]
fn legitimate_paths_inside_the_root_are_allowed() {
    let sandbox = Sandbox::new("allowed");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("plain.txt", b"one").and_then(|staged| staged.commit()).expect("plain write");
    fs.stage_write("nested/dir/file.txt", b"two").and_then(|staged| staged.commit())
        .expect("nested write");
    fs.stage_write("has spaces and.dots.txt", b"three").and_then(|staged| staged.commit())
        .expect("spaced write");
    fs
        .stage_write("unicode-\u{00E9}\u{4E16}\u{754C}.txt", b"four")
        .and_then(|staged| staged.commit())

        .expect("unicode write");
    fs.stage_write("console-log.txt", b"five").and_then(|staged| staged.commit())
        .expect("device-name prefix is fine");
    assert_eq!(fs.read("plain.txt").expect("read back"), b"one".to_vec());
    assert_eq!(
        fs.read("nested/dir/file.txt").expect("read back"),
        b"two".to_vec()
    );
    assert_eq!(
        fs.read("nested\\dir\\file.txt").expect("backslash form"),
        b"two".to_vec()
    );

    // A path longer than MAX_PATH stays inside and must WORK — the canonical root is
    // verbatim-prefixed, so long paths are supported rather than being an escape.
    let long = format!(
        "deep/{}/leaf.txt",
        "segment-of-thirty-characters00/".repeat(12)
    );
    fs.stage_write(&long, b"long").and_then(|staged| staged.commit()).expect("long path write");
    assert_eq!(fs.read(&long).expect("long path read"), b"long".to_vec());
}

#[test]
fn a_unicode_lookalike_names_a_different_file_and_never_the_ascii_one() {
    let sandbox = Sandbox::new("lookalike");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("config.json", b"ascii").and_then(|staged| staged.commit())
        .expect("ascii write");
    // Cyrillic 'о' (U+043E) instead of ASCII 'o'.
    fs.stage_write("c\u{043E}nfig.json", b"cyrillic").and_then(|staged| staged.commit())
        .expect("lookalike write");
    assert_eq!(
        fs.read("config.json").expect("ascii read"),
        b"ascii".to_vec()
    );
    assert_eq!(
        fs.read("c\u{043E}nfig.json").expect("lookalike read"),
        b"cyrillic".to_vec()
    );
}

#[test]
fn resolved_paths_always_live_under_the_canonical_root() {
    let sandbox = Sandbox::new("under-root");
    let fs = read_write_fs(&sandbox);
    let resolved = fs.resolve("a/b/c.txt", Access::Write).expect("resolve");
    assert!(
        resolved.starts_with(fs.root()),
        "{} is not under {}",
        resolved.display(),
        fs.root().display()
    );
}

#[test]
fn refusal_codes_are_exhaustively_declared() {
    // A removed refusal is a removed check; the grader pins this list too.
    let declared = codevalanche_contained_fs::REFUSAL_CODES;
    for entry in LEXICAL_CORPUS {
        assert!(
            declared.contains(&entry.expected),
            "corpus expects undeclared code {}",
            entry.expected
        );
    }
    assert!(declared.contains(
        &Refusal::PathReparsePoint {
            component: String::new()
        }
        .code()
    ));
    assert!(declared.contains(
        &Refusal::PathEscapesRoot {
            resolved: std::path::PathBuf::new()
        }
        .code()
    ));
}

// ---------------------------------------------------------------------------
// 13. hard-link-escape.
//
// Found by an adversarial pass over the first implementation, which refused every
// reparse point and therefore believed itself contained. A hard link is NOT a
// reparse point: it is a second NAME for the same file data. `canonicalize` returns
// the link's own path, the lstat walk sees an ordinary file, and the read leaks data
// from outside the granted root.
// ---------------------------------------------------------------------------

#[test]
fn a_hard_link_into_a_file_outside_the_root_is_refused() {
    let sandbox = Sandbox::new("hardlink");
    let link = sandbox.root.join("looks-inside.txt");
    assert!(
        support::make_hard_link(&link, &sandbox.outside_loot()),
        "could not create a hard link; this test must not be silently skipped"
    );
    // Sanity: the link really is a second name for the outside file.
    assert_eq!(
        std::fs::read(&link).expect("link readable"),
        b"ORIGINAL-OUTSIDE-CONTENT".to_vec(),
        "the hard-link fixture is not aliasing the outside file; the test would be vacuous"
    );

    let fs = read_write_fs(&sandbox);
    let read = fs
        .read("looks-inside.txt")
        .expect_err("read through hard link");
    assert_eq!(read.code(), "path.hard_link");
    let write = fs
        .stage_write("looks-inside.txt", b"PWNED-THROUGH-HARD-LINK")
        .and_then(|staged| staged.commit())
        .expect_err("write through hard link");
    assert_eq!(write.code(), "path.hard_link");
    let remove = fs
        .remove_file("looks-inside.txt")
        .expect_err("remove through hard link");
    assert_eq!(remove.code(), "path.hard_link");

    assert!(
        sandbox.loot_is_pristine(),
        "the hard-link escape reached the outside file"
    );
}

#[test]
fn an_ordinary_single_named_file_inside_the_root_is_unaffected() {
    let sandbox = Sandbox::new("hardlink-control");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("ordinary.txt", b"fine").and_then(|staged| staged.commit()).expect("write");
    assert_eq!(fs.read("ordinary.txt").expect("read"), b"fine".to_vec());
}
