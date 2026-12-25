use super::*;

fn header(zone: &[String], peers: &[String], long: bool) -> String {
    let (project, folder, branch, expected) = if long {
        ("A very long project name ".repeat(20), format!("C:\\Users\\owner\\{}", "nested-folder\\".repeat(40)), "feature/".repeat(30), "x ".repeat(400))
    } else {
        ("Shop".into(), "C:\\shop".into(), "main".into(), "Fix it".into())
    };
    agent_header(&AgentHeader {
        project: &project,
        folder: &folder,
        checkout: long.then_some("C:\\shop\\.creator-worktrees\\a-very-long-checkout-name-that-goes-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on-and-on"),
        base: Some((&branch, "0123456789ab")),
        peers,
        expected: &expected,
        zone,
        copy_place: None,
        owner_changes: None,
        remote: long.then_some(BaseRemote { upstream: "origin/a-very-long-upstream-branch-name-that-goes-on-and-on-and-on-and-on-and-on-and-on-and-on", ahead: 12, behind: 345, fetch_failed: true }),
    })
}

#[test]
fn native_edit_hint_never_displaces_assigned_paths() {
    let peers = vec!["N".repeat(50); 4];
    // The independent 8F case has 302 characters for names. Also fill that space exactly.
    for (letters, sizes) in [(["a", "b", "c"], [63; 3]), (["ș", "ă", "ț"], [93, 91, 93])] {
        let zone: Vec<_> = letters.into_iter().zip(sizes).map(|(letter, n)| format!("src/{}.ts", letter.repeat(n))).collect();
        let shared = agent_header(&AgentHeader {
            project: &"P".repeat(60),
            folder: &"F".repeat(155),
            checkout: None,
            base: Some((&"B".repeat(60), "0123456789ab")),
            peers: &peers,
            expected: &"E".repeat(300),
            zone: &zone,
            copy_place: None,
            owner_changes: None,
            remote: None,
        });
        assert!(shared.contains(&format!("Your zone: {}. Work there;", zone.join(", "))), "{shared}");
        assert!(shared.contains(DIRECT_FOLDER) && shared.contains(REPORT_BLOCK_LABEL), "{shared}");
        assert!(shared.contains(GIT_SENTENCE) && shared.ends_with(LANGUAGE_SENTENCE), "{shared}");
        assert!(shared.chars().count() <= HEADER_FIXED_MAX_CHARS, "{shared}");
        let context = agent_start_context(&shared, None, "Project notes".into());
        let prompt = agent_first_prompt_with_memory(&shared, &context, "Fix it.");
        assert_eq!(prompt.matches("apply_patch").count(), 1, "{prompt}");
        if sizes[0] == 93 {
            assert_eq!(shared.chars().count(), HEADER_FIXED_MAX_CHARS);
            assert!(prompt.contains(&format!("{PERMISSION_RULES}\n\n{SHORT_EDIT_HINT}\n\nProject notes")));
        } else {
            assert!(shared.contains(SHORT_EDIT_HINT));
            assert_eq!(context, "Project notes");
        }
    }
}

#[test]
fn shared_folder_prefers_native_text_edits_even_before_peers_start() {
    let hint = "For text edits, prefer a native file-editing tool such as apply_patch when available so the app can track your changes.";
    for peers in [vec![], vec!["B".to_owned(), "C".to_owned()]] {
        let shared = header(&[], &peers, false);
        assert_eq!(shared.matches(hint).count(), 1);
        assert!(shared.contains(REPORT_BLOCK_LABEL) && shared.ends_with(LANGUAGE_SENTENCE));
        assert!(!header(&[], &peers, true).contains(hint));
        assert_eq!(agent_start_context(&shared, None, String::new()), "");
        assert_eq!(agent_start_context(&header(&[], &peers, true), Some("copy"), "Notes".into()), "Notes");
    }
}

/// n10 D2 (RV3 SOL-G port note): the header shows how a test command and
/// its passed count go in the report's tests list, the shape the
/// Coordinator's count is compared with; the example is valid JSON.
#[test]
fn n10_d2_the_header_shows_how_tests_are_reported() {
    let plain = header(&[], &[], false);
    let start = plain.find("{\"cmd\"").unwrap_or_else(|| panic!("no tests entry shown: {plain}"));
    let end = start + plain[start..].find('}').unwrap() + 1;
    let shown = plain[start..end].replace("<command>", "cargo test").replace("<how many passed>", "639");
    let entry: serde_json::Value = serde_json::from_str(&shown).unwrap_or_else(|e| panic!("{shown}: {e}"));
    assert_eq!((entry["cmd"].as_str(), entry["passed"].as_u64()), (Some("cargo test"), Some(639)), "{shown}");
    assert!(plain.chars().count() <= HEADER_FIXED_MAX_CHARS && plain.ends_with(LANGUAGE_SENTENCE), "{plain}");
}

/// n10-G2b (F2.1 (4)): the zone is in the header, after who else works,
/// and the header stays within its 2,000 characters with its last lines.
#[test]
fn n10_g2b_13_zone_in_header_within_2000_chars() {
    let short = header(&["docs".into(), "src/a.rs".into()], &[], false);
    assert!(short.contains("Your zone: docs, src/a.rs. Work there;"), "{short}");
    assert!(short.find("No other agent").unwrap() < short.find("Your zone").unwrap(), "(4) after (3)");
    assert!(header(&[], &[], false).find("Your zone").is_none(), "no zone, no line");
    let zone: Vec<String> = (0..20).map(|i| format!("{i:02}/{}", "deep-folder/".repeat(21))).collect();
    let peers: Vec<String> = (0..8).map(|i| format!("A long title for the agent number {i} that is close to the limit")).collect();
    let worst = header(&zone, &peers, true);
    let plain = header(&[], &peers, true);
    assert!(plain.chars().count() <= HEADER_FIXED_MAX_CHARS && plain.ends_with(LANGUAGE_SENTENCE), "{plain}");
    assert!(worst.chars().count() <= HEADER_FIXED_MAX_CHARS, "{} chars", worst.chars().count());
    assert!(worst.ends_with(LANGUAGE_SENTENCE), "the last line is never cut: {worst}");
    assert!(worst.contains("Your zone: 00/") && worst.contains("more. Work there"), "{worst}");
    assert!(worst.contains("Base: branch") && worst.contains("Done means:"), "{worst}");
    let roomy = header(&zone, &[], false);
    assert!(roomy.chars().count() <= HEADER_FIXED_MAX_CHARS && roomy.ends_with(LANGUAGE_SENTENCE));
}

#[test]
fn owner_changes_that_could_not_be_read_are_said() {
    let header = agent_header(&AgentHeader {
        project: "Shop",
        folder: "/shop",
        checkout: Some("/shop/.creator-worktrees/fix"),
        base: None,
        peers: &[],
        expected: "Fix it",
        zone: &[],
        copy_place: None,
        owner_changes: Some(("/shop", None)),
        remote: None,
    });
    assert!(header.contains("\nThe owner's uncommitted changes could not be read.\n"), "{header}");
}

/// n10-G1b.5 (F2.1 (2)): the owner's uncommitted changes its copy lacks
/// are said after where it works, with the files that fit; the header
/// stays within its 2,000 characters with its last lines.
#[test]
fn n10_g1b_09_owner_changes_in_header_within_2000_chars() {
    let files: Vec<String> = (0..12).map(|i| format!("src/file{i}.rs")).collect();
    let with = |zone: &[String], peers: &[String], long: bool, files: &[String]| {
        let (project, folder, branch, expected) = if long {
            ("A very long project name ".repeat(20), format!("C:\\Users\\owner\\{}", "nested-folder\\".repeat(40)), "feature/".repeat(30), "x ".repeat(400))
        } else {
            ("Shop".into(), "C:\\shop".into(), "main".into(), "Fix it".into())
        };
        agent_header(&AgentHeader {
            project: &project,
            folder: &folder,
            checkout: Some("C:\\shop\\.creator-worktrees\\fix"),
            base: Some((&branch, "0123456789ab")),
            peers,
            expected: &expected,
            zone,
            copy_place: None,
            owner_changes: Some(("C:\\shop", Some(files))),
            remote: None,
        })
    };
    let short = with(&[], &[], false, &files);
    assert!(short.contains("Your copy does not contain the owner's uncommitted changes in C:\\shop: 12 files (src/file0.rs, "), "{short}");
    assert!(short.contains("src/file9.rs, and 2 more). Your copy starts from the last commit"), "{short}");
    assert!(short.find("Your copy: ").unwrap() < short.find("uncommitted").unwrap(), "after (2)");
    let one = with(&[], &[], false, &files[..1]);
    assert!(one.contains("1 file (src/file0.rs)."), "{one}");
    let long_files: Vec<String> = (0..40).map(|i| format!("{i}/{}", "deep/".repeat(50))).collect();
    let zone: Vec<String> = (0..20).map(|i| format!("{i:02}/{}", "deep-folder/".repeat(21))).collect();
    let peers: Vec<String> = (0..8).map(|i| format!("A long title for the agent number {i} that is close to the limit")).collect();
    for header in [with(&zone, &peers, true, &long_files), with(&[], &peers, true, &long_files), with(&zone, &[], false, &long_files)] {
        assert!(header.chars().count() <= HEADER_FIXED_MAX_CHARS, "{} chars", header.chars().count());
        assert!(header.ends_with(LANGUAGE_SENTENCE), "{header}");
        assert!(header.contains("uncommitted changes"), "{header}");
    }
}
