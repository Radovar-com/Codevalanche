use codevalanche_projects::{search, ProjectsContext};
use serde_json::json;
use std::{collections::BTreeMap, time::Instant};

#[cfg(windows)]
#[path = "support/read_bytes.rs"]
mod io_cost;

#[test]
fn search_does_not_hash_the_corpus_before_scanning_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let ctx = ProjectsContext {
        storage_root: root.join("storage"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let m = json!({"rootDir":root, "id":"fixture"});
    let q = BTreeMap::from([
        ("query".into(), "needle".into()),
        ("caseSensitive".into(), "1".into()),
    ]);
    let text = "a".repeat(128 * 1024);
    for i in 0..64 {
        std::fs::write(root.join(format!("{i}.txt")), &text).unwrap();
    }
    std::fs::write(root.join("winner.txt"), "€\r\nneedle").unwrap();
    let mut samples = vec![];
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    for _ in 0..3 {
        let start = Instant::now();
        let report = search::search(&ctx, &m, &q).unwrap();
        samples.push(start.elapsed().as_millis());
        assert_eq!(report["matchCount"], 1);
        assert_eq!(report["files"][0]["path"], "winner.txt");
        assert_eq!(report["files"][0]["matches"][0]["lineNumber"], 2);
        assert_eq!(report["files"][0]["matches"][0]["startOffset"], 3);
    }
    #[cfg(windows)]
    {
        let bytes = (io_cost::read_bytes() - before) / 3;
        eprintln!("8 MiB search: {samples:?} ms, {bytes} bytes/search");
        assert!(bytes < 9 * 1024 * 1024);
    }

    let large = root.join("large");
    std::fs::create_dir(&large).unwrap();
    let m = json!({"rootDir":large, "id":"large"});
    let body = format!("needle{}", "x".repeat(3 * 1024 * 1024));
    std::fs::write(large.join("large.txt"), body).unwrap();
    std::fs::write(large.join("image.PNG"), format!("needle{text}")).unwrap();
    std::fs::write(large.join("valid.txt"), "needle").unwrap();
    let expected = json!([{"path":"image.PNG","reason":"binary"},{"path":"large.txt","reason":"size_cap"}]);
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    let start = Instant::now();
    let report = search::search(&ctx, &m, &q).unwrap();
    eprintln!("oversize search: {:?}", start.elapsed());
    #[cfg(windows)]
    let bytes = io_cost::read_bytes() - before;
    assert_eq!(report["skippedFiles"], expected);
    assert_eq!(report["matchCount"], 1);
    assert_eq!(report["scannedFileCount"], 1);
    #[cfg(windows)]
    {
        eprintln!("oversize search: {bytes} bytes");
        assert!(bytes < 32 * 1024);
    }
    let mut filtered = q;
    filtered.insert("include".into(), "*.txt".into());
    let report = search::search(&ctx, &m, &filtered).unwrap();
    assert_eq!(report["skippedFiles"], json!([expected[1]]));
    filtered.insert("query".into(), "absent".into());
    let report = search::search(&ctx, &m, &filtered).unwrap();
    assert_eq!(report["skippedFiles"], json!([]));

    // Every file is a hit. Count them all, but only materialize the ones
    // that can contribute to the answer, in the public locale order.
    let wide = root.join("wide");
    std::fs::create_dir(&wide).unwrap();
    let m = json!({"rootDir":wide, "id":"wide"});
    let text = format!("needle\r\n{}", "x".repeat(128 * 1024));
    for i in (0..64).rev() {
        std::fs::write(wide.join(format!("hit{i:02}.txt")), &text).unwrap();
    }
    let q = BTreeMap::from([
        ("query".into(), "needle".into()),
        ("caseSensitive".into(), "1".into()),
        ("maxMatches".into(), "2".into()),
    ]);
    #[cfg(windows)]
    let before = io_cost::read_bytes();
    let start = Instant::now();
    let report = search::search(&ctx, &m, &q).unwrap();
    eprintln!("64 hits, limit 2: {:?}", start.elapsed());
    #[cfg(windows)]
    let bytes = io_cost::read_bytes() - before;
    assert_eq!(report["scannedFileCount"], 64);
    assert_eq!(report["fileCount"], 2);
    assert_eq!(report["matchCount"], 2);
    assert_eq!(report["truncationReason"], "match_cap");
    assert_eq!(report["files"][0]["path"], "hit00.txt");
    assert_eq!(report["files"][1]["path"], "hit01.txt");
    #[cfg(windows)]
    {
        eprintln!("64 hits, limit 2: {bytes} bytes");
        assert!(bytes < 9 * 1024 * 1024);
    }
}
