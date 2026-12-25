// Executed inside the synthetic actor only. Read exactly the four launch limits.
if std::env::args().any(|arg| arg == "claude-read-budget") {
    let report = std::path::PathBuf::from(std::env::var_os("FN3_FIXTURE_LOG").unwrap())
        .with_extension("limits");
    let values = [
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
        "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS",
        "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    ].map(|key| std::env::var(key).unwrap().parse::<u64>().unwrap());
    scratch_write(report, serde_json::to_vec(&values).unwrap()).unwrap();
}
