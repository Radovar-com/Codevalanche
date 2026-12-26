//! The original source oracles now scan different roots. Also check the other
//! half of each invariant so moving a file cannot hide a second implementation.
use std::path::Path;

#[test]
fn the_two_source_trees_keep_one_engine_list_and_one_json_boundary() -> std::io::Result<()> {
    let package = Path::new(env!("CARGO_MANIFEST_DIR"));
    let trees = [package.join("src"), package.join("../codevalanche-ai-connections/src")];
    let mut pending = trees.to_vec();
    let mut lists = Vec::new();
    while let Some(dir) = pending.pop() {
        for entry in dir.read_dir()? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                pending.push(path);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                let text = std::fs::read_to_string(&path)?;
                if text.contains("\"qwen3moe\"") && text.contains("\"lfm2moe\"") {
                    lists.push(path.clone());
                }
                if path.starts_with(&trees[0]) {
                    assert!(!text.contains("host_json"), "host JSON in {}", path.display());
                }
            }
        }
    }
    assert_eq!(lists, [trees[0].join("local_ai/engine_architectures.rs")]);
    Ok(())
}

#[test]
fn shared_launch_sources_keep_the_local_json_boundary() -> std::io::Result<()> {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../codevalanche-ai-connections/src");
    for name in [
        "accounts/process.rs",
        "local_ai/engine.rs",
        "local_ai/jobs.rs",
        "local_ai/engine_state_change_tests.rs",
        "local_ai/engine_staging_cleanup_tests.rs",
        "local_ai/engine_download_tests.rs",
        "local_ai/runtime_packs.rs",
        "qualification/packs.rs",
    ] {
        let text = std::fs::read_to_string(source.join(name))?;
        assert!(!text.contains("host_json"), "host JSON in {name}");
    }
    Ok(())
}
