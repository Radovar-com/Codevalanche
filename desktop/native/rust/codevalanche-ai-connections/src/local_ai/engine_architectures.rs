//! Bug 11: the ONE place the built-in engine's model architectures live.
//!
//! What a GGUF needs is its `general.architecture`; what the engine can load
//! is a property of the pinned llama.cpp build, not of any screen. The
//! download door (`browse::artifact_spec`), the Download Models detail
//! (`browse_projection::normalize_detail`) and the compatibility verdict all
//! read this list, and a test ties `ENGINE_BUILD` to the pinned runtime pack
//! descriptor and the list to the TypeScript mirror, so bumping the engine
//! without revisiting the list (or the reverse) fails the build's tests.
//!
//! llama.cpp's architecture names come from its `LLM_ARCH_NAMES` table
//! (`src/llama-arch.cpp`) in the pinned build.

/// The pinned llama.cpp release (runtime-packs/llama-cpp-<build>.codevalanche-runtime-pack.json).
pub(crate) const ENGINE_BUILD: &str = "b12977";

/// Architectures the pinned build loads and Codevalanche qualified on it.
pub(crate) const ENGINE_ARCHITECTURES: &[&str] = &[
    "llama",
    "qwen2",
    "qwen3",
    "qwen3moe",
    "qwen35",
    "gemma",
    "gemma2",
    "gemma3",
    "gemma4",
    "phi3",
    "deepseek",
    "deepseek2",
    "mistral",
    "lfm2moe",
    // Qwen4 / Qwen3.8-Flash-Next (`general.architecture: qwen4exp`), added by
    // llama.cpp PR #27742 and first released in b10660; the pinned llama.dll
    // names it in its architecture table. Its GGUFs also need the `qwen4`
    // pre-tokenizer (PR #33626, first in b12969), which b10660 lacked.
    "qwen4exp",
];

/// Whether the built-in engine can load a GGUF of this architecture.
pub(crate) fn engine_runs(architecture: &str) -> bool {
    ENGINE_ARCHITECTURES.contains(&architecture)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn repo() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
    }

    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_files(&path, out)
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path)
            }
        }
    }

    /// Bug 11: the list belongs to the PINNED engine. The pinned runtime pack
    /// names the same build, the TypeScript mirror holds the same names, and
    /// no other Rust source keeps its own copy of the list.
    #[test]
    fn bug11_the_architecture_list_is_one_and_follows_the_pinned_engine() {
        let packs = repo().join("desktop/runtime-packs");
        // The pack the app installs is the one `qualification/packs.rs` bundles.
        let bundled = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src/qualification/packs.rs"),
        )
        .unwrap();
        let pinned = bundled
            .split('"')
            .filter_map(|s| s.strip_prefix("../../../../../runtime-packs/"))
            .filter(|n| n.starts_with("llama-cpp-") && n.ends_with(".codevalanche-runtime-pack.json"))
            .collect::<Vec<_>>();
        let mut targets = Vec::new();
        for name in pinned {
            let descriptor: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(packs.join(name)).unwrap()).unwrap();
            assert_eq!(descriptor["engineVersion"], ENGINE_BUILD, "bump ENGINE_BUILD and revisit the list with the engine");
            let arch = descriptor["arch"].as_array().unwrap();
            assert_eq!(arch.len(), 1, "one target per pack: {name}");
            targets.push(arch[0].as_str().unwrap().to_owned());
        }
        targets.sort();
        assert_eq!(targets, ["arm64", "x64"], "one pinned pack per Windows target");
        let packs_source = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src/local_ai/runtime_packs.rs"),
        )
        .unwrap();
        assert!(packs_source.contains(&format!("/releases/download/{ENGINE_BUILD}/")));

        let ts = std::fs::read_to_string(
            repo().join("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"),
        )
        .unwrap();
        let body = ts.split("new Set<string>([").nth(1).unwrap().split("])").next().unwrap();
        let mirrored = body
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with('"'))
            .map(|l| l.trim_end_matches(',').trim_matches('"').to_string())
            .collect::<Vec<_>>();
        assert_eq!(mirrored, ENGINE_ARCHITECTURES, "the TypeScript mirror drifted");

        let mut files = vec![];
        rust_files(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
        let copies = files
            .iter()
            .filter(|p| !p.ends_with("engine_architectures.rs"))
            .filter(|p| {
                let s = std::fs::read_to_string(p).unwrap();
                s.contains("\"qwen3moe\"") && s.contains("\"lfm2moe\"")
            })
            .collect::<Vec<_>>();
        assert!(copies.is_empty(), "a second copy of the engine's list: {copies:?}");
    }
}
