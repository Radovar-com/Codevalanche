//! Restores a pre-migration copy (n10 A1a.3), with the app closed.
//!
//! `codevalanche-store-restore list <database>` prints the copies next to it.
//! `codevalanche-store-restore restore <database> <copy>` checks the copy
//! (`PRAGMA integrity_check`, ours), keeps the current database under
//! `<name>.replaced-<ms>` and puts the copy in its place. If the app is still
//! running (it holds the database lock) nothing is moved and the exit code is 3.
//! Output is one JSON object on stdout. Driven by `unelte\restaureaza-baza.ps1`.

use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["list", db] => {
            let copies: Vec<String> =
                codevalanche_store::list_pre_migration_copies(&PathBuf::from(db))
                    .into_iter()
                    .map(|p| p.display().to_string())
                    .collect();
            println!("{}", serde_json::json!({ "ok": true, "copies": copies }));
            ExitCode::SUCCESS
        }
        ["restore", db, copy] => {
            match codevalanche_store::restore_pre_migration_copy(
                &PathBuf::from(db),
                &PathBuf::from(copy),
            ) {
                Ok(report) => {
                    println!("{}", serde_json::json!({ "ok": true, "report": report }));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    println!(
                        "{}",
                        serde_json::json!({ "ok": false, "code": e.code(), "detail": e.to_string() })
                    );
                    ExitCode::from(if e.code() == "store.error.already_open" {
                        3
                    } else {
                        2
                    })
                }
            }
        }
        _ => {
            eprintln!(
                "usage: codevalanche-store-restore list <database> | restore <database> <copy>"
            );
            ExitCode::from(64)
        }
    }
}
