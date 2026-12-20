//! Evidence helper: stages a contained write and then WAITS to be killed.
//!
//! Only exists so a test can prove the atomic-write invariant against a real hard
//! kill (`TerminateProcess`), where no destructor runs. Built only with the
//! `probe-cli` feature, so it is absent from a default `cargo build --release`.
//!
//! Usage: `codevalanche-contained-fs-crash-probe <granted-root> <relative-path> <content>`

use std::io::Write;

use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [root, relative, content] = args.as_slice() else {
        eprintln!("usage: codevalanche-contained-fs-crash-probe <root> <relative> <content>");
        std::process::exit(2);
    };

    let grant = match FsGrant::new(root, GrantMode::ReadWrite) {
        Ok(grant) => grant,
        Err(refusal) => {
            eprintln!("{refusal}");
            std::process::exit(3);
        }
    };
    let fs = ContainedFs::open(grant);
    let staged = match fs.stage_write(relative, content.as_bytes()) {
        Ok(staged) => staged,
        Err(refusal) => {
            eprintln!("{refusal}");
            std::process::exit(4);
        }
    };

    println!(
        "STAGED {}",
        staged
            .staging_path()
            .map(|path| path.display().to_string())
            .unwrap_or_default()
    );
    let _ = std::io::stdout().flush();

    // Hold the staged write, uncommitted, until the parent terminates us.
    // `std::mem::forget` is belt-and-braces: even an orderly unwind must not clean up,
    // because the point of this probe is the state a killed process leaves behind.
    std::mem::forget(staged);
    loop {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}
