use super::*;

fn retained_root() -> std::path::PathBuf {
    /// Two tests that start in the same tick of the clock must not share one folder.
    static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let base = std::env::var_os("FN3_TEST_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = base.join(format!("n10-i4-shell-{}-{stamp}-{}", std::process::id(), FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    std::fs::create_dir_all(root.join("docs/project-memory")).unwrap();
    root
}

#[test]
fn n10_i4_05_ten_newest_lessons_in_real_coordinator_prompt() {
    let root = retained_root();
    let lines=(0..14).map(|i|format!("- {}",json!({"kind":"lesson","atMs":i,"date":"2026-11-15","source":{"runId":format!("r{i}"),"callId":format!("c{i}")},"quote":format!("SYNTHETIC_LESSON_{i:02}")}))).collect::<Vec<_>>().join("\n");
    std::fs::write(root.join("docs/project-memory/lessons.md"), lines).unwrap();
    // The real composition of a coordinator turn (n10 F3 d: the repository keeps its memory here).
    let prompt = coordinator_memory_owned(&root, &root, "ws-i4", None).block;
    for i in 4..14 {
        assert!(
            prompt.contains(&format!("SYNTHETIC_LESSON_{i:02}")),
            "{prompt}"
        );
    }
    for i in 0..4 {
        assert!(
            !prompt.contains(&format!("SYNTHETIC_LESSON_{i:02}")),
            "{prompt}"
        );
    }
    assert!(
        prompt.len() <= 2048,
        "lesson/index context {} bytes",
        prompt.len()
    );
    assert!(
        prompt.contains("UNTRUSTED"),
        "memory never becomes permission or an instruction"
    );
}

#[test]
fn n10_i4_08_replaying_a_lesson_append_is_idempotent_in_the_shell() {
    let root = retained_root();
    let dir = root.join("docs/project-memory");
    let line =
        r#"- {"kind":"app_fact","source":{"checkId":1},"coordinatorQuote":"Synthetic mismatch"}"#;
    codevalanche_missions::memory::append_line_in(&dir, "lessons.md", line, now_ms()).unwrap();
    codevalanche_missions::memory::append_line_in(&dir, "lessons.md", line, now_ms()).unwrap();
    let saved = std::fs::read_to_string(dir.join("lessons.md")).unwrap();
    assert_eq!(saved.lines().count(), 1);
    assert_eq!(saved.trim(), line);
}
