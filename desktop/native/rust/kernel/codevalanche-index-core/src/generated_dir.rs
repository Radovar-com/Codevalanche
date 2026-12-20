//! Which directories hold derived artifacts rather than authored source.
//!
//! # Why this is a port and not a list
//!
//! The authority is `lib/codevalanche/workspace/workspaceGeneratedArtifactPolicy.ts`,
//! and it makes a distinction that a flat glob list cannot: five of its names —
//! `build`, `coverage`, `dist`, `out`, `target` — are generated **at the
//! workspace root only**, because `app/target/page.tsx` and `src/build/helper.ts`
//! are pages and modules a human wrote. Its own comment says so.
//!
//! The Rust default ignore set was a flat list of eleven directory globs. Walked
//! against the incumbent over a planted tree it disagreed in both directions:
//!
//! * It hid five authored files the product returns — every one of the
//!   root-only names, at every depth. A search that silently returns fewer
//!   results reads to a user as "the file isn't there", which is the slowest
//!   possible way to discover a bug.
//! * It returned eight generated directories the product hides: `.angular`,
//!   `.cache`, `.nuxt`, `.parcel-cache`, `.pytest_cache`, `.svelte-kit`,
//!   `.vite`, `venv`.
//!
//! It was also compiled case-sensitively while the incumbent lowercases every
//! name, so `Node_Modules` on the filesystem this product ships on named the
//! same directory and matched nothing.
//!
//! So this is the algorithm, ported: a name-set test with a root-only tier, run
//! on lowercased segments, pinned to a corpus both languages check.
//!
//! # This is a default, not a floor
//!
//! Unlike [`crate::credential_policy`], these rules are overridable. Someone
//! whose product *is* a `dist/` tree must be able to index `dist/`, and nothing
//! here is a secret. The credential floor refuses; this one merely defaults.

/// Directory names that are derived artifacts at any depth.
pub const GENERATED_DIRECTORY_NAMES: &[&str] = &[
    ".angular",
    ".cache",
    ".creator",
    ".codex-run",
    ".git",
    ".next",
    ".nuxt",
    ".parcel-cache",
    ".pytest_cache",
    ".svelte-kit",
    ".turbo",
    ".venv",
    ".vite",
    "__pycache__",
    "node_modules",
    "venv",
];

/// Directory names that are derived artifacts **only at the workspace root**.
///
/// The incumbent's reasoning, kept because it is the whole point of the tier:
/// these commonly hold build output at the root, and are also legitimate
/// authored route and module names deeper in a project. Treating them as
/// generated at every depth silently removes valid source from the agent's
/// context.
pub const ROOT_ONLY_GENERATED_DIRECTORY_NAMES: &[&str] =
    &["build", "coverage", "dist", "out", "target"];

/// Is this directory name generated, given the parent it sits in?
///
/// `parent_relative_path` empty means the directory is at the workspace root,
/// which is the only place the root-only tier applies.
pub fn is_generated_directory_name(name: &str, parent_relative_path: &str) -> bool {
    // The incumbent trims and lowercases before comparing. Both matter: a name
    // with stray whitespace comes from a hand-edited path, and the case fold is
    // what makes this work on the case-insensitive filesystems the product
    // actually ships on.
    let normalized = name.trim().to_lowercase();
    if GENERATED_DIRECTORY_NAMES.contains(&normalized.as_str()) {
        return true;
    }
    parent_relative_path.is_empty()
        && ROOT_ONLY_GENERATED_DIRECTORY_NAMES.contains(&normalized.as_str())
}

/// Does any segment of `path` sit inside a generated directory?
///
/// Walks the segments left to right so the root-only tier is judged against the
/// real depth rather than against the last component alone.
///
/// `is_dir` decides whether the FINAL segment is itself tested. The incumbent
/// only ever asks this of directory entries, so a source file named `build.rs`
/// — or one named exactly `build` — is authored work and stays. An earlier
/// version of this port tested the last segment unconditionally and hid both.
pub fn is_within_generated_directory(path: &str, is_dir: bool) -> bool {
    let normalized = path.replace('\\', "/");
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    let Some(last) = segments.len().checked_sub(1) else {
        return false;
    };
    let mut parent = String::new();
    for (index, segment) in segments.iter().enumerate() {
        if (index < last || is_dir) && is_generated_directory_name(segment, &parent) {
            return true;
        }
        if parent.is_empty() {
            parent.push_str(segment);
        } else {
            parent.push('/');
            parent.push_str(segment);
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_names_are_hidden_at_any_depth() {
        for name in GENERATED_DIRECTORY_NAMES {
            assert!(is_within_generated_directory(&format!("{name}/file.txt"), false));
            assert!(is_within_generated_directory(&format!("a/b/{name}/file.txt"), false));
        }
    }

    #[test]
    fn root_only_names_are_hidden_at_the_root_and_nowhere_else() {
        for name in ROOT_ONLY_GENERATED_DIRECTORY_NAMES {
            assert!(
                is_within_generated_directory(&format!("{name}/output.js"), false),
                "{name} at the root should be generated",
            );
            assert!(
                !is_within_generated_directory(&format!("app/{name}/page.tsx"), false),
                "{name} below the root is authored source",
            );
            assert!(
                !is_within_generated_directory(&format!("a/b/{name}/x.ts"), false),
                "{name} deep below the root is authored source",
            );
        }
    }

    #[test]
    fn the_comparison_is_case_insensitive() {
        // Each of these names the same directory as its lowercase form on the
        // filesystem this product ships on.
        for path in [
            "Node_Modules/react/index.js",
            "NODE_MODULES/react/index.js",
            ".Next/build.js",
            ".VENV/lib/x.py",
            "Dist/bundle.js",
            "TARGET/debug/bin",
        ] {
            assert!(is_within_generated_directory(path, false), "{path} was not hidden");
        }
    }

    #[test]
    fn authored_source_is_never_hidden() {
        for path in [
            "src/main.rs",
            "lib/codevalanche/workspace/index.ts",
            "app/target/page.tsx",
            "src/build/helper.ts",
            "lib/dist/formatter.ts",
            "docs/out/index.md",
            "test/coverage/report.ts",
            "README.md",
            // Near-misses: a FILE whose name matches, and names that merely
            // start with a generated one.
            "build.rs",
            "dist.config.ts",
            "node_modules.md",
            "targeting/plan.ts",
        ] {
            assert!(!is_within_generated_directory(path, false), "{path} was hidden");
        }
    }

    #[test]
    fn separators_and_leading_segments_normalise() {
        assert!(is_within_generated_directory("a\\b\\node_modules\\x.js", false));
        assert!(is_within_generated_directory("./node_modules/x.js", false));
        assert!(is_within_generated_directory("a//node_modules//x.js", false));
        // A leading `./` must not make the root look like a subdirectory, or the
        // root-only tier stops applying at the root.
        assert!(is_within_generated_directory("./dist/bundle.js", false));
    }

    #[test]
    fn a_file_that_shares_a_generated_name_is_authored_work() {
        // The incumbent only ever asks this of DIRECTORY entries. A repository
        // with a shell script called `build` or a Rust file called `build.rs`
        // must keep them.
        for name in ["build", "dist", "out", "target", "coverage", "node_modules"] {
            assert!(!is_within_generated_directory(name, false), "the FILE {name} was hidden");
            assert!(is_within_generated_directory(name, true), "the DIRECTORY {name} was kept");
        }
    }

    #[test]
    fn the_two_tiers_have_the_sizes_the_incumbent_has() {
        // A count is a weak assertion on its own; paired with the corpus test it
        // catches a name being dropped during an edit rather than deliberately.
        assert_eq!(GENERATED_DIRECTORY_NAMES.len(), 16);
        assert_eq!(ROOT_ONLY_GENERATED_DIRECTORY_NAMES.len(), 5);
    }
}
