//! Astra's Z10 (3 Dec 2026): the custody crate compiled five files out of the
//! desktop shell through `#[path]`, against the Cargo graph, while the shell
//! compiled four of them again as its own modules. This crate is now their one
//! owner: no source of it lives elsewhere, and nobody compiles it a second time.
use std::path::{Path, PathBuf};

fn crate_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn rust_sources(directory: &Path, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(directory).expect("readable sources") {
        let path = entry.expect("source entry").path();
        if path.is_dir() {
            rust_sources(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            found.push(path);
        }
    }
}

#[test]
fn every_custody_source_lives_in_this_crate() {
    let mut sources = Vec::new();
    rust_sources(&crate_root().join("src"), &mut sources);
    for source in &sources {
        let text = std::fs::read_to_string(source).expect("readable source");
        let borrows = text.lines().any(|line| line.trim_start().starts_with("#[path") && line.contains(".."));
        assert!(!borrows, "{} borrows a source from outside the crate", source.display());
    }
    for module in ["secrets_store", "connections_store", "secrets_custody", "private_acl", "platform/secrets"] {
        assert!(crate_root().join("src").join(format!("{module}.rs")).is_file(), "{module} is not owned here");
    }
}

#[test]
fn nobody_compiles_the_custody_sources_a_second_time() {
    let desktop = crate_root().join("../../..");
    let shell = desktop.join("src-tauri/src");
    for moved in ["commands/authorities/secrets_store.rs", "commands/authorities/connections_store.rs",
        "commands/authorities/secrets_custody.rs", "commands/authorities/private_acl.rs", "platform/secrets.rs"] {
        assert!(!shell.join(moved).exists(), "the shell still holds its own {moved}");
    }
    let mut sources = Vec::new();
    for root in [shell, desktop.join("domains"), desktop.join("native/rust")] {
        if root.is_dir() {
            rust_sources(&root, &mut sources);
        }
    }
    for source in sources {
        let Ok(text) = std::fs::read_to_string(&source) else { continue };
        for borrowed in ["secrets_store.rs", "connections_store.rs", "secrets_custody.rs", "private_acl.rs", "platform/secrets.rs"] {
            assert!(!text.lines().any(|line| line.trim_start().starts_with("#[path") && line.contains(borrowed)),
                "{} compiles {borrowed} again instead of using this crate", source.display());
        }
    }
}
