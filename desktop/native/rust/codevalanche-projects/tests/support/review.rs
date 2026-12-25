use super::{sandbox, snapshots, BTreeMap, ProjectsContext, Value};

fn review_pair(ctx: &ProjectsContext, manifest: &Value, snapshot: &Value) -> (Value, Value) {
    use codevalanche_projects::compare;
    let mut query = BTreeMap::from([
        ("snapshotId".into(), snapshot["id"].as_str().unwrap().into()),
        ("ignoreWhitespace".into(), "0".into()),
    ]);
    let full = compare::handle(ctx, manifest, "GET", "compare", &query, &Value::Null).unwrap();
    query.insert("view".into(), "running-review".into());
    let compact = compare::handle(ctx, manifest, "GET", "compare", &query, &Value::Null).unwrap();
    assert!(codevalanche_projects::fs::json_stringify(&compact, false).len() <= 2048);
    (full["compare"].clone(), compact["runningReview"].clone())
}

#[test]
fn fn1_review_separated_edits_show_only_the_changed_lines_even_after_reopening() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let before = (1..=1200).map(|i| format!("stable-{i:04}\n")).collect::<String>();
    let after = before.replace("stable-0400", "new-0400").replace("stable-1001", "new-1001");
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Before",
        vec![snapshots::snapshot_file("file.ts", None, Some(&before))], None).unwrap();
    std::fs::write(root.join("file.ts"), &after).unwrap();
    let (full, compact) = review_pair(&ctx, &m, &snapshot);
    let diff = &full["files"][0];
    for lines in [&diff["previewLines"], &diff["hunks"][0]["lines"]] {
        let changes = lines.as_array().unwrap().iter().filter(|l| l["type"] != "context")
            .map(|l| l["value"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(changes, ["stable-0400", "new-0400", "stable-1001", "new-1001"]);
        let positions = lines.as_array().unwrap().iter().map(|l| l["sourceLine"].as_u64()).collect::<Vec<_>>();
        assert_eq!(positions, [Some(400), Some(400), None, Some(1001), Some(1001)]);
    }
    assert_eq!(compact["addedLineCount"], 2);
    assert_eq!(compact["deletedLineCount"], 2);
    assert_eq!(diff["hunks"][0]["truncated"], true);
    let proposal = codevalanche_projects::compare::proposal(&ctx, &m, &serde_json::json!({
        "runId":"fixture","snapshotId":snapshot["id"],"path":"file.ts","diffSha256":diff["diffSha256"],
        "choices":[{"hunkId":diff["hunks"][0]["id"],"decision":"accepted"}]
    })).unwrap_err();
    assert_eq!(proposal.code, "selective_apply_refused");
    snapshots::record(&ctx, &m, "file_save", "user", "After",
        vec![snapshots::snapshot_file("file.ts", Some(&before), Some(&after))], None).unwrap();
    let reopened: Value = serde_json::from_slice(&std::fs::read(root.join(".creator/workspace.json")).unwrap()).unwrap();
    let latest = codevalanche_projects::compare::latest(&ctx, &reopened).unwrap();
    assert_eq!(latest["files"], full["files"]);
    assert_eq!(std::fs::read(root.join("file.ts")).unwrap(), after.as_bytes());
}

#[test]
fn fn1_review_counts_logical_lines_before_the_display_limits() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let old = "old\r\n".repeat(200);
    let before = format!("{}{}{}", "same\r\n".repeat(80), old, "same\r\n".repeat(120));
    let after = before.replace(&old, &"new\r\n".repeat(200));
    let deleted = "gone\n".repeat(500);
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Before",
        vec![snapshots::snapshot_file("m.ts", None, Some(&before)),
            snapshots::snapshot_file("gone.ts", None, Some(&deleted))], None).unwrap();
    std::fs::write(root.join("m.ts"), after).unwrap();
    for n in [120, 121, 500] {
        std::fs::write(root.join(format!("created{n}.ts")), "line\n".repeat(n)).unwrap();
    }
    let (full, compact) = review_pair(&ctx, &m, &snapshot);
    assert_eq!(compact["fileCount"], 5);
    assert_eq!(compact["addedLineCount"], 120 + 121 + 500 + 200);
    assert_eq!(compact["deletedLineCount"], 500 + 200);
    for file in full["files"].as_array().unwrap() {
        let added = file["addedLineCount"].as_i64().unwrap();
        let deleted = file["deletedLineCount"].as_i64().unwrap();
        assert_eq!(added - deleted, file["lineDelta"].as_i64().unwrap());
        if file["status"] == "modified" {
            assert_eq!((added, deleted), (200, 200));
        }
        assert!(file["previewLines"].as_array().unwrap().len() <= 120);
    }
}

#[test]
fn fn1_review_distinguishes_an_absent_file_from_a_present_file_without_text() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let text = "ţară\n".repeat(30);
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Before",
        ["gone.txt", "here.txt", "same.txt"].iter().map(|name|
            snapshots::snapshot_file(name, None, Some(&text))).collect(), None).unwrap();
    let bytes = std::iter::once(0xfeff).chain(text.encode_utf16()).flat_map(u16::to_le_bytes).collect::<Vec<_>>();
    std::fs::write(root.join("here.txt"), &bytes).unwrap();
    std::fs::write(root.join("same.txt"), &text).unwrap();
    let (full, compact) = review_pair(&ctx, &m, &snapshot);
    assert_eq!(full["summary"]["removedFileCount"], 1);
    assert_eq!(full["summary"]["unchangedFileCount"], 1);
    assert_eq!(full["files"][0]["path"], "gone.txt");
    assert_eq!(full["skippedFiles"], serde_json::json!([{"path":"here.txt","reason":"not_text"}]));
    assert_eq!(compact["skippedFileCount"], 1);
    assert_eq!(compact["fileCount"], 1);
    assert_eq!(compact["deletedLineCount"], 30);
    assert_eq!(compact["addedLineCount"], 0);
    let disk = std::fs::read(root.join("here.txt")).unwrap();
    assert_eq!(disk, bytes);
    let words = disk[2..].chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect::<Vec<_>>();
    assert_eq!(String::from_utf16(&words).unwrap(), text);
}

#[test]
fn fn1_review_over_budget_reports_unknown_counts_without_guessing_a_single_change() {
    let (_dir, ctx, m) = sandbox();
    let root = ctx.root(&m).unwrap();
    let before = format!("old\n{}old\n", "a\n".repeat(900));
    let after = before.replace("old", "new");
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Before",
        vec![snapshots::snapshot_file("file.ts", None, Some(&before))], None).unwrap();
    std::fs::write(root.join("file.ts"), after).unwrap();
    let (full, compact) = review_pair(&ctx, &m, &snapshot);
    let diff = &full["files"][0];
    assert_eq!(diff["lineCountsUnavailable"], true);
    assert_eq!(diff["hunks"][0]["truncated"], true);
    assert!(diff["previewLines"].as_array().unwrap().is_empty());
    assert!(diff.get("addedLineCount").is_none());
    assert_eq!(compact["partialLineFileCount"], 1);
    assert_eq!(compact["fileCount"], 1);
    let many = super::file_diff("file.ts", Some(&"\n".repeat(100_000)), Some("x"), false);
    assert_eq!(many["lineCountsUnavailable"], true);
    assert!(many["hunks"][0]["lines"].as_array().unwrap().is_empty());
}

#[test]
fn fn1_review_keeps_whitespace_policy_and_display_caps_independent_of_totals() {
    use super::file_diff;
    let before = "a\nb\nc";
    let after = "a\n b \nc\n";
    for (ignore, count) in [(true, 0), (false, 1)] {
        let diff = file_diff("file.ts", Some(before), Some(after), ignore);
        assert_eq!(diff["addedLineCount"], count);
        assert_eq!(diff["deletedLineCount"], count);
    }
    for n in [1024, 1025, 4000] {
        let lines = "x\n".repeat(n);
        let diff = file_diff("file.ts", None, Some(&lines), false);
        assert_eq!(diff["addedLineCount"], n);
        assert_eq!(diff["previewLines"].as_array().unwrap().len(), 120);
        assert_eq!(diff["hunks"][0]["lines"].as_array().unwrap().len(), 1024);
        assert_eq!(diff["hunks"][0]["truncated"], true);
    }
    let blank = file_diff("empty", Some(""), None, false);
    assert_eq!(blank["deletedLineCount"], 0);
    assert!(blank["previewLines"].as_array().unwrap().is_empty());
}

#[test]
fn fn1_review_large_counts_match_an_independent_lcs_with_repeated_and_shifted_lines() {
    let before = (0..640).map(|i| format!("{}\n", i % 23)).collect::<String>();
    for by in [1, 7, 11] {
        let after = (0..720).map(|i| format!("{}\n", (i * by + 3) % 29)).collect::<String>();
        let mut lengths = vec![0; after.lines().count() + 1];
        for line in before.lines() {
            let mut diagonal = 0;
            for (j, other) in after.lines().enumerate() {
                let prior = lengths[j + 1];
                lengths[j + 1] = if line == other { diagonal + 1 } else { prior.max(lengths[j]) };
                diagonal = prior;
            }
        }
        let common = *lengths.last().unwrap();
        let diff = super::file_diff("file.ts", Some(&before), Some(&after), false);
        assert_eq!(diff["addedLineCount"], 720 - common);
        assert_eq!(diff["deletedLineCount"], 640 - common);
        assert!(diff["previewLines"].as_array().unwrap().len() <= 41);
    }
}
