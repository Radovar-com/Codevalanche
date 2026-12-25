//! Embed the versioned FN6 inputs once on the build host.
//! The target embeds this temporary HTML with `include_bytes!`.
use std::{env, io, path::PathBuf};

fn insert(source: &str, marker: &str, part: &str) -> io::Result<String> {
    if source.matches(marker).count() != 1 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, marker.to_owned()));
    }
    Ok(source.replacen(marker, part, 1))
}

fn main() -> io::Result<()> {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/inspector.js");
    println!("cargo:rerun-if-changed=src/inspector_capture.js");
    println!("cargo:rerun-if-changed=src/inspector_details.js");
    println!("cargo:rerun-if-changed=src/diagnostic_runtime.cjs");

    let diagnostics = include_str!("src/diagnostic_runtime.cjs")
        .trim_end()
        .strip_prefix("module.exports = String.raw`")
        .and_then(|source| source.strip_suffix("`;"))
        .ok_or(io::ErrorKind::InvalidData)?;
    let source = insert(
        include_str!("src/inspector.js"),
        "/* @preview-capture */",
        include_str!("src/inspector_capture.js"),
    )?;
    let source = insert(
        &source,
        "/* @preview-details */",
        include_str!("src/inspector_details.js"),
    )?;
    let source = insert(
        &source,
        "/* @preview-diagnostics-runtime */",
        &format!("const installConsoleDiagnostics = ({diagnostics})(post, sanitizeText);"),
    )?;
    let script = source.replace("</script", "<\\/script");
    let tag = format!("<script data-codevalanchev2-preview-inspector>{script}</script>");
    let out = PathBuf::from(env::var_os("OUT_DIR").ok_or_else(|| io::Error::other("OUT_DIR"))?);
    codevalanche_fs_atomic::atomic::write_scratch_file(&out.join("inspector.html"), tag.as_bytes())
}
