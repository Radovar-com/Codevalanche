use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env,
    error::Error,
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const PACKAGE: &str = "codevalanche-agent-durable-writer";
const PIN: &str = "1.100.1";
const LINTS: &[&str] = &[
    "unwrap_used",
    "expect_used",
    "panic",
    "todo",
    "undocumented_unsafe_blocks",
];
const ARCHIVED_UNWRAPS: &[(&str, u64)] = &[
    ("checkpoint.rs", 250),
    ("checkpoint.rs", 251),
    ("lib.rs", 129),
    ("worker_leases.rs", 84),
    ("worker_leases.rs", 103),
    ("worker_leases.rs", 187),
    ("worker_leases.rs", 188),
    ("worker_leases.rs", 191),
    ("worker_leases.rs", 346),
    ("worker_leases.rs", 346),
    ("worker_leases.rs", 346),
];

type ProofResult<T> = Result<T, Box<dyn Error>>;

fn successful_stdout(output: Output) -> ProofResult<String> {
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned().into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn external_lock_sha256(lock: &[u8]) -> ProofResult<String> {
    let text = std::str::from_utf8(lock)?;
    let mut identities = Vec::new();
    for package in text.split("[[package]]").skip(1) {
        if package.lines().any(|line| line.starts_with("source = ")) {
            identities.push(
                package
                    .lines()
                    .filter(|line| {
                        ["name = ", "version = ", "source = ", "checksum = "]
                            .iter()
                            .any(|key| line.starts_with(key))
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            );
        }
    }
    identities.sort_unstable();
    Ok(sha256(identities.join("\n\n").as_bytes()))
}

type Diagnostic = (String, String, u64);

fn diagnostics(stdout: &[u8], workspace: &Path, sources: &Path) -> ProofResult<Vec<Diagnostic>> {
    let mut errors = Vec::new();
    for line in std::str::from_utf8(stdout)?.lines() {
        let event: Value = serde_json::from_str(line)?;
        let message = &event["message"];
        if event["reason"] != "compiler-message" || message["level"] != "error" {
            continue;
        }
        let code = message["code"]["code"]
            .as_str()
            .ok_or("Clippy error has no lint code")?;
        let span = message["spans"]
            .as_array()
            .and_then(|spans| spans.iter().find(|span| span["is_primary"] == true))
            .ok_or("Clippy error has no primary source span")?;
        let file = workspace.join(
            span["file_name"]
                .as_str()
                .ok_or("Clippy span has no path")?,
        );
        let file = file
            .strip_prefix(sources)?
            .to_str()
            .ok_or("Clippy source path is not UTF-8")?;
        let line = span["line_end"]
            .as_u64()
            .ok_or("Clippy span has no final line")?;
        errors.push((code.into(), file.into(), line));
    }
    errors.sort_unstable();
    Ok(errors)
}

fn record_infrastructure_error(stage: &str, error: &(dyn Error + 'static)) -> std::io::Result<()> {
    let Some(directory) = env::var_os("CARGO_TARGET_DIR").map(PathBuf::from) else {
        return Ok(());
    };
    let side = directory.file_name().and_then(|name| name.to_str());
    let proof = directory
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str());
    if !directory.is_absolute()
        || !matches!(side, Some("base") | Some("candidate"))
        || !proof.is_some_and(|name| name.starts_with("c56-cargo-proof-"))
    {
        return Ok(());
    }

    let (code, message) = infrastructure_detail(error);
    let receipt = json!({ "outcome": "invalid", "stage": stage, "code": code, "message": message });
    fs::write(
        directory.join("durable-writer-clippy-infrastructure.json"),
        serde_json::to_vec_pretty(&receipt)?,
    )
}

fn infrastructure_detail(error: &(dyn Error + 'static)) -> (&'static str, String) {
    if let Some(error) = error.downcast_ref::<std::io::Error>() {
        return ("io", format!("{:?}, OS code {:?}", error.kind(), error.raw_os_error()));
    }
    if let Some(error) = error.downcast_ref::<serde_json::Error>() {
        return (
            "json",
            format!("{:?} at {}:{}", error.classify(), error.line(), error.column()),
        );
    }
    let (code, message) = if error.is::<std::env::JoinPathsError>() {
        ("path-list", "Unable to prepend the pinned tools to PATH")
    } else if error.is::<std::path::StripPrefixError>() {
        ("foreign-span", "Clippy span is outside the expected crate source directory")
    } else if error.is::<std::str::Utf8Error>() || error.is::<std::string::FromUtf8Error>() {
        ("utf8", "The command output or snapshot file is not UTF-8")
    } else {
        let original = error.to_string();
        match original.as_str() {
            "Missing workspace path"
            | "The archived workspace does not pin the expected Rust toolchain"
            | "Missing Cargo executable directory"
            | "The pinned Cargo directory has no Clippy executable"
            | "The pinned Cargo did not report its host"
            | "Cargo did not report the archived Rust pin"
            | "The pinned Clippy driver did not report its version"
            | "The Clippy proof requires an external Cargo target directory"
            | "Clippy changed the archived Cargo lockfile"
            | "Clippy error has no lint code"
            | "Clippy error has no primary source span"
            | "Clippy span has no path"
            | "Clippy source path is not UTF-8"
            | "Clippy span has no final line" => return ("invalid-input", original),
            _ if original.starts_with("Clippy did not produce the exact archived diagnostics:") => (
                "unexpected-clippy-result",
                "Clippy returned an unexpected result. See durable-writer-clippy-receipt.json",
            ),
            _ if original.contains("no matching package named") => (
                "offline-package",
                "A matching package was unavailable to the offline Cargo command",
            ),
            _ if original.contains("no such command:") => (
                "cargo-subcommand",
                "Cargo could not resolve the requested subcommand",
            ),
            _ => ("other", "The proof failed before a comparable result was established"),
        }
    };
    (code, message.into())
}

#[test]
fn durable_writer_production_clippy_accepts_archived_journal() -> ProofResult<()> {
    let mut stage = "snapshot-toolchain";
    let result = run_archived_clippy(&mut stage);
    if let Err(error) = &result {
        if let Err(write_error) = record_infrastructure_error(stage, error.as_ref()) {
            eprintln!("Unable to write infrastructure receipt: {:?}", write_error.kind());
        }
    }
    result
}

fn run_archived_clippy(stage: &mut &'static str) -> ProofResult<()> {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let workspace = crate_root.parent().ok_or("Missing workspace path")?;
    let toolchain = fs::read_to_string(workspace.join("rust-toolchain.toml"))?;
    if !toolchain
        .lines()
        .any(|line| line.trim() == format!("channel = \"{PIN}\""))
    {
        return Err("The archived workspace does not pin the expected Rust toolchain".into());
    }

    *stage = "toolchain-executables";
    let cargo = Path::new(env!("CARGO"));
    let bin = cargo.parent().ok_or("Missing Cargo executable directory")?;
    let clippy_binary = bin.join(format!("cargo-clippy{}", env::consts::EXE_SUFFIX));
    if !clippy_binary.is_file() {
        return Err("The pinned Cargo directory has no Clippy executable".into());
    }
    *stage = "toolchain-path";
    let inherited_path = env::var_os("PATH").unwrap_or_default();
    let path =
        env::join_paths(std::iter::once(bin.to_owned()).chain(env::split_paths(&inherited_path)))?;
    let cargo_command = || {
        let mut command = Command::new(cargo);
        command
            .current_dir(workspace)
            .env("PATH", &path)
            .env("RUSTUP_AUTO_INSTALL", "0")
            .env("CARGO_INCREMENTAL", "0")
            .env_remove("RUSTC_WRAPPER")
            .env_remove("RUSTC_WORKSPACE_WRAPPER");
        command
    };
    *stage = "cargo-version";
    let release = successful_stdout(cargo_command().args(["--version", "--verbose"]).output()?)?;
    let host = release
        .lines()
        .find_map(|line| line.strip_prefix("host: "))
        .ok_or("The pinned Cargo did not report its host")?;
    if release
        .lines()
        .find_map(|line| line.strip_prefix("release: "))
        != Some(PIN)
    {
        return Err("Cargo did not report the archived Rust pin".into());
    }
    *stage = "clippy-version";
    let clippy = successful_stdout(cargo_command().args(["clippy", "--version"]).output()?)?;
    if !clippy.starts_with("clippy ") {
        return Err("The pinned Clippy driver did not report its version".into());
    }

    *stage = "isolated-target";
    // A plain workspace test run sets no target, or names the workspace's own: it gets its own scratch root.
    let scratch = tempfile::Builder::new().prefix("durable-writer-proof-").tempdir()?;
    let target_root = env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .filter(|target| *target != workspace.join("target"))
        .unwrap_or_else(|| scratch.path().to_owned());
    if !target_root.is_absolute() || target_root.starts_with(workspace) {
        return Err("The Clippy proof requires an external Cargo target directory".into());
    }
    let target_root = fs::canonicalize(target_root)?;
    let target = tempfile::Builder::new()
        .prefix("durable-writer-clippy-")
        .tempdir_in(&target_root)?;
    *stage = "archived-lock";
    let lock_path = workspace.join("Cargo.lock");
    let lock = fs::read(&lock_path)?;
    let mut command = cargo_command();
    command
        .args([
            "clippy",
            "--locked",
            "--offline",
            "--jobs",
            "3",
            "--package",
            PACKAGE,
            "--lib",
        ])
        .args(["--target", host, "--message-format=json", "--target-dir"])
        .arg(target.path())
        .arg("--")
        .arg("--no-deps");
    for lint in LINTS {
        command.arg("-D").arg(format!("clippy::{lint}"));
    }
    *stage = "clippy-run";
    let output = command.output()?;
    *stage = "clippy-diagnostics";
    let errors = diagnostics(&output.stdout, workspace, &crate_root.join("src"))?;
    *stage = "verify-lock";
    if fs::read(&lock_path)? != lock {
        return Err("Clippy changed the archived Cargo lockfile".into());
    }
    let mut archived: Vec<Diagnostic> = ARCHIVED_UNWRAPS
        .iter()
        .map(|(file, line)| ("clippy::unwrap_used".into(), (*file).into(), *line))
        .collect();
    if host.contains("-windows-") {
        archived.push((
            "clippy::undocumented_unsafe_blocks".into(),
            "identity.rs".into(),
            26,
        ));
    }
    archived.sort_unstable();
    let exit = output.status.code();
    *stage = "comparison-receipt";
    let receipt = json!({
        "pin": PIN, "host": host, "clippy": clippy.trim(), "lints": LINTS,
        "archivedLockSha256": sha256(&lock), "externalPackageIdentitiesSha256": external_lock_sha256(&lock)?,
        "exit": exit, "diagnostics": errors,
    });
    fs::write(
        target_root.join("durable-writer-clippy-receipt.json"),
        serde_json::to_vec_pretty(&receipt)?,
    )?;
    *stage = "compare-diagnostics";
    if (exit == Some(0) && !errors.is_empty())
        || (exit != Some(0) && (exit != Some(101) || errors != archived))
    {
        return Err(format!(
            "Clippy did not produce the exact archived diagnostics: {receipt}\n{}",
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }
    assert_eq!(
        exit,
        Some(0),
        "Clippy found the archived durable-writer production diagnostics"
    );
    Ok(())
}
