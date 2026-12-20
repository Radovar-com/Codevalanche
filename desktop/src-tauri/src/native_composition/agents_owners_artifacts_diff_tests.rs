use super::*;

#[test]
fn one_sided_patch_for_a_large_file_keeps_every_line_and_final_marker() {
    let count = std::env::var("CV_DIFF_LINES")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(400);
    let text = (0..count)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    let start = std::time::Instant::now();
    for create in [true, false] {
        let bytes = text.as_bytes();
        let body = if create {
            hunks(b"", bytes)
        } else {
            hunks(bytes, b"")
        };
        let mut lines = body.lines();
        let range = if create {
            format!("@@ -0,0 +1,{count} @@")
        } else {
            format!("@@ -1,{count} +0,0 @@")
        };
        assert_eq!(lines.next(), Some(range.as_str()));
        for line in text.lines() {
            let sign = if create { '+' } else { '-' };
            assert_eq!(lines.next(), Some(format!("{sign}{line}").as_str()));
        }
        assert_eq!(lines.next(), Some("\\ No newline at end of file"));
        assert_eq!(lines.next(), None);
    }
    eprintln!(
        "one-sided lines={count} elapsed_us={}",
        start.elapsed().as_micros()
    );
}

fn side(text: &str) -> Option<TurnEntrySide> {
    Some(TurnEntrySide {
        kind: TurnEntryKind::File,
        bytes: Some(text.as_bytes().to_vec()),
        executable: false,
        target: None,
    })
}

#[test]
fn dense_rewrite_does_not_replace_an_unchanged_bookend() {
    let head = "first\nsecond\nthird\nfourth\nfifth\n";
    let tail = "a\nb\nc\nd\ne";
    let old = format!("{head}{}{tail}", "old\n".repeat(4_000));
    let new = format!("{head}{}{tail}", "new\n".repeat(4_000));
    let body = hunks(old.as_bytes(), new.as_bytes());
    assert!(body.starts_with("@@ -3,4006 +3,4006 @@\n third\n fourth\n fifth\n-old\n"));
    assert_eq!(body.matches("-old\n").count(), 4_000);
    assert_eq!(body.matches("+new\n").count(), 4_000);
    assert!(body.ends_with("+new\n a\n b\n c\n"));
}

#[test]
fn huge_line_count_keeps_final_newline_changes_and_only_three_context_lines() {
    let old = format!("{}end", "\n".repeat(150_000));
    let new = format!("{old}\n");
    assert_eq!(
        hunks(old.as_bytes(), new.as_bytes()),
        "@@ -149998,4 +149998,4 @@\n \n \n \n-end\n\\ No newline at end of file\n+end\n"
    );
}

#[test]
fn split_and_merged_hunks_keep_the_right_offsets() {
    let old = (0..1000).map(|i| format!("line {i}\n")).collect::<String>();
    let new = old
        .replace("line 8\n", "a\nb\nc\n")
        .replace("line 600\n", "")
        .replace("line 999\n", "last");
    let patch = hunks(old.as_bytes(), new.as_bytes());
    assert!(patch.contains("@@ -6,7 +6,9 @@"));
    assert!(patch.contains("@@ -598,7 +600,6 @@"));
    assert!(patch.contains("@@ -997,4 +998,4 @@"));
    assert!(patch.ends_with("+last\n\\ No newline at end of file\n"));
}

#[test]
fn one_batch_keeps_created_section_and_omission_order() {
    let changes: Vec<_> = (0..MAX_CREATED_SECTIONS + 2)
        .map(|n| TurnChangeContents {
            change: codevalanche_fs_journal::turn::TurnChange {
                path: format!("f{n}").into(),
                from_path: None,
                kind: "created".into(),
            },
            before: None,
            after: side("new\n"),
        })
        .collect();
    let result = render(&changes);
    assert_eq!(result.content.matches("new file mode").count(), 256);
    assert_eq!(result.omitted_created_paths, ["f256", "f257"]);
}

#[test]
fn a_late_read_error_never_publishes_a_partial_diff() {
    let first = TurnChangeContents {
        change: codevalanche_fs_journal::turn::TurnChange {
            path: "first".into(),
            from_path: None,
            kind: "created".into(),
        },
        before: None,
        after: side("new\n"),
    };
    assert!(matches!(
        try_render([Ok(first), Err("missing blob")]),
        Err("missing blob")
    ));
}
