//! SOL-B (integrator, 15 Nov 2026): every acceptance test name is unique in
//! the workspace, so a run filtered by name on the PC finds exactly one test
//! and its result is scored once. Two copies of one test for two platforms
//! (`#[cfg(unix)]`, `#[cfg(windows)]`) are one test per build.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if path.is_dir() && !matches!(name, "target" | "node_modules" | ".git") {
            sources(&path, out);
        } else if name.ends_with(".rs") {
            out.push(path);
        }
    }
}

#[test]
fn n10_test_names_are_unique_in_the_workspace() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let mut files = vec![];
    sources(&root, &mut files);
    let mut seen: BTreeMap<(String, &str), Vec<String>> = BTreeMap::new();
    for file in &files {
        let text = std::fs::read_to_string(file).unwrap_or_default();
        let lines: Vec<&str> = text.lines().collect();
        for (i, line) in lines.iter().enumerate() {
            let Some(rest) = line.trim_start().strip_prefix("fn ") else { continue };
            let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
            if !(name.starts_with("n10_") || name.starts_with("sol_")) {
                continue;
            }
            let attrs = lines[i.saturating_sub(3)..i].join(" ");
            let platform = if attrs.contains("cfg(windows)") { "windows" } else if attrs.contains("cfg(unix)") { "unix" } else { "any" };
            let at = format!("{}:{}", file.strip_prefix(&root).unwrap_or(file).display(), i + 1);
            seen.entry((name, platform)).or_default().push(at);
        }
    }
    let twice: Vec<String> = seen.iter().filter(|(_, at)| at.len() > 1).map(|((name, _), at)| format!("{name}: {}", at.join(", "))).collect();
    assert!(twice.is_empty(), "test names used more than once:\n{}", twice.join("\n"));
}
