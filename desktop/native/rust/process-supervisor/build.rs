//! Bind the compiled supervisor to the exact bytes of its own single source file.
//!
//! This mirrors the C++ supervisor's `-DCODEVALANCHE_SUPERVISOR_SOURCE_SHA256=<hash>` compile
//! definition: the running binary refuses any `--source-sha256` that does not equal the hash
//! embedded at build time, so a receipt can never be pointed at a different image.

use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn main() -> std::io::Result<()> {
    let source = Path::new("src").join("main.rs");
    println!("cargo:rerun-if-changed={}", source.display());
    println!("cargo:rerun-if-changed=build.rs");
    let bytes = fs::read(&source)?;
    let digest = Sha256::digest(&bytes);
    let hex = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    println!("cargo:rustc-env=CODEVALANCHE_SUPERVISOR_SOURCE_SHA256={hex}");
    Ok(())
}
