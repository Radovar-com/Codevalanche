use super::*;
use std::cell::Cell;
use std::time::Instant;

thread_local! {
    pub(super) static FULL_UTF16_BYTES: Cell<usize> = const { Cell::new(0) };
}

#[test]
fn dense_search_late_hits_use_linear_prefix_work() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ctx = ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let m = json!({"rootDir":root, "id":"fixture"});
    let q = BTreeMap::from([
        ("query".into(), "K".into()),
        ("caseSensitive".into(), "1".into()),
    ]);
    let text = format!(
        "💡\r\n{}{}{}\r\nnext",
        "x".repeat(240000),
        "K🐕".repeat(50),
        "é".repeat(250)
    );
    std::fs::write(root.join("late.txt"), &text).unwrap();
    FULL_UTF16_BYTES.set(0);
    let start = Instant::now();
    let report = search(&ctx, &m, &q).unwrap();
    let work = FULL_UTF16_BYTES.get();
    eprintln!(
        "50 late hits: {:?}, {work} bytes passed to full UTF-16 conversions",
        start.elapsed()
    );
    assert_eq!(report["matchCount"], 50);
    assert_eq!(report["truncated"], false);
    let units = text.encode_utf16().collect::<Vec<_>>();
    for (i, row) in report["files"][0]["matches"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let start = 240004 + i * 3;
        assert_eq!(row["lineNumber"], 2);
        assert_eq!(row["columnNumber"], start - 3);
        assert_eq!(row["startOffset"], start);
        assert_eq!(row["endOffset"], start + 1);
        assert_eq!(row["byteStart"], 240006 + i * 7);
        assert_eq!(row["previewMatchStart"], 81);
        assert_eq!(row["previewMatchEnd"], 82);
        let window = String::from_utf16_lossy(&units[start - 80..start + 160]);
        assert_eq!(row["linePreview"], format!("…{window}…"));
    }
    assert!(work < text.len() * 3);
}

#[test]
fn dense_search_preview_edges_keep_crlf_multiline_and_surrogate_boundaries() {
    for (before, hit, after) in [
        ("abc".to_owned(), "hi", "\r\nignored".to_owned()),
        ("x".repeat(239), "€", "\r\n".to_owned()),
        ("x".repeat(240), "€", "\r\n".to_owned()),
        (format!("🐕{}", "x".repeat(79)), "🙂", "a".repeat(300)),
        (String::new(), "a\r\nb", "c\r\nignored".to_owned()),
        (String::new(), "x", format!("{}💡", "x".repeat(238))),
    ] {
        let content = format!("{before}{hit}{after}");
        let units = preview_units(&content, &[(before.len(), before.len() + hit.len())]);
        let start = before.encode_utf16().count();
        let end = start + hit.encode_utf16().count();
        let (actual, left, right) = preview(&units, 0, start, end);
        let expected = format!("{before}{hit}{}", after.split('\n').next().unwrap());
        let line: Vec<_> = expected.trim_end_matches('\r').encode_utf16().collect();
        let ws = if line.len() > 240 {
            start.saturating_sub(80)
        } else {
            0
        };
        let we = (ws + 240).min(line.len());
        let mut window = line[ws..we].to_vec();
        if ws != 0 {
            window.insert(0, '…' as u16);
        }
        if we != line.len() {
            window.push('…' as u16);
        }
        assert_eq!(actual, String::from_utf16_lossy(&window));
        assert_eq!(left, start - ws + usize::from(ws != 0));
        assert_eq!(right, left + end - start);
    }
}
