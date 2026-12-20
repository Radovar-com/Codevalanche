//! Evidence CLI. Performs ONE contained operation and reports the typed outcome as a
//! single JSON line, so a non-Rust grader can drive the containment logic and then
//! check the disk for itself.
//!
//! Three separate reasons this is not a wiring surface for the product:
//!   1. it is behind the non-default `probe-cli` feature, so `cargo build --release`
//!      produces no such executable at all;
//!   2. it refuses to run unless `CODEVALANCHE_CONTAINED_FS_PROBE=1` is set;
//!   3. it takes its grant on stdin and performs exactly one operation per process —
//!      it is an oracle, not a file service.
//!
//! Usage:
//!   echo '{"version":1,"root":"...","mode":"read-write"}' \
//!     | codevalanche-contained-fs-probe --op write --path a/b.txt --content hello
//!   codevalanche-contained-fs-probe --refusal-codes

use std::io::Read;

use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, Refusal, REFUSAL_CODES};

fn escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if (ch as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out
}

fn refused(refusal: &Refusal) -> ! {
    println!(
        "{{\"outcome\":\"refused\",\"code\":\"{}\",\"detail\":\"{}\"}}",
        escape(refusal.code()),
        escape(&refusal.to_string())
    );
    std::process::exit(1);
}

fn allowed(detail: &str) -> ! {
    println!(
        "{{\"outcome\":\"allowed\",\"code\":null,\"detail\":\"{}\"}}",
        escape(detail)
    );
    std::process::exit(0);
}

fn usage(message: &str) -> ! {
    println!(
        "{{\"outcome\":\"usage\",\"code\":null,\"detail\":\"{}\"}}",
        escape(message)
    );
    std::process::exit(2);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|arg| arg == "--refusal-codes") {
        let codes: Vec<String> = REFUSAL_CODES
            .iter()
            .map(|code| format!("\"{}\"", escape(code)))
            .collect();
        println!("{{\"refusalCodes\":[{}]}}", codes.join(","));
        return;
    }

    if std::env::var("CODEVALANCHE_CONTAINED_FS_PROBE").as_deref() != Ok("1") {
        usage("CODEVALANCHE_CONTAINED_FS_PROBE=1 is required; this binary is evidence-only");
    }

    let mut op = None;
    let mut path = None;
    let mut content = String::new();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--op" => {
                op = args.get(index + 1).cloned();
                index += 2;
            }
            "--path" => {
                path = args.get(index + 1).cloned();
                index += 2;
            }
            "--content" => {
                content = args.get(index + 1).cloned().unwrap_or_default();
                index += 2;
            }
            other => usage(&format!("unknown argument {other}")),
        }
    }
    let Some(op) = op else {
        usage("--op is required")
    };

    // stdin carries the grant document on its FIRST LINE. Everything after the
    // first newline is the operation payload — consumed only by `write-stdin`,
    // ignored by every other op — so binary or multi-line content never has to
    // survive an argv round-trip. A caller that sends only the grant (with or
    // without a trailing newline) behaves exactly as before.
    let mut stdin_bytes: Vec<u8> = Vec::new();
    if std::io::stdin().read_to_end(&mut stdin_bytes).is_err() {
        usage("could not read the grant document from stdin");
    }
    let newline_at = stdin_bytes.iter().position(|byte| *byte == b'\n');
    let (grant_bytes, payload): (&[u8], &[u8]) = match newline_at {
        Some(index) => (&stdin_bytes[..index], &stdin_bytes[index + 1..]),
        None => (&stdin_bytes[..], &[]),
    };
    let Ok(document) = std::str::from_utf8(grant_bytes) else {
        usage("the grant line was not UTF-8");
    };

    // Fail-closed entry point: no grant, no operation. Note this happens BEFORE the
    // path is even looked at.
    let grant = match FsGrant::parse_json(document) {
        Ok(grant) => grant,
        Err(refusal) => refused(&refusal),
    };
    let fs = ContainedFs::open(grant);

    // `list-root` and `sweep-root` take no caller path.
    match op.as_str() {
        "list-root" => match fs.list_root() {
            Ok(names) => allowed(&names.join(",")),
            Err(refusal) => refused(&refusal),
        },
        "sweep-root" => match fs.sweep_root() {
            Ok(count) => allowed(&count.to_string()),
            Err(refusal) => refused(&refusal),
        },
        _ => {}
    }

    let Some(path) = path else {
        usage("--path is required for this operation")
    };

    match op.as_str() {
        "resolve-read" => match fs.resolve(&path, Access::Read) {
            Ok(resolved) => allowed(&resolved.display().to_string()),
            Err(refusal) => refused(&refusal),
        },
        "resolve-write" => match fs.resolve(&path, Access::Write) {
            Ok(resolved) => allowed(&resolved.display().to_string()),
            Err(refusal) => refused(&refusal),
        },
        "read" => match fs.read(&path) {
            Ok(bytes) => allowed(&String::from_utf8_lossy(&bytes)),
            Err(refusal) => refused(&refusal),
        },
        "write" => match fs
            .stage_write(&path, content.as_bytes())
            .and_then(|staged| staged.commit())
         {
            Ok(()) => allowed("written"),
            Err(refusal) => refused(&refusal),
        },
        // The execution op: the payload after the grant line is the content, so
        // it never rides argv. The receipt carries the byte count and a SHA-256
        // computed HERE, over the bytes this process actually staged — the
        // TypeScript caller re-derives the same digest independently and treats
        // any disagreement as a refusal. Two implementations, one truth.
        "write-stdin" => match fs.stage_write(&path, payload).and_then(|staged| staged.commit()) {
            Ok(()) => {
                use sha2::{Digest, Sha256};
                let mut hasher = Sha256::new();
                hasher.update(payload);
                let digest = hasher.finalize();
                let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
                println!(
                    "{{\"outcome\":\"allowed\",\"code\":null,\"detail\":\"written\",\"receipt\":{{\"op\":\"write-stdin\",\"bytes\":{},\"sha256\":\"{}\"}}}}",
                    payload.len(),
                    hex,
                );
                std::process::exit(0);
            }
            Err(refusal) => refused(&refusal),
        },
        "remove" => match fs.remove_file(&path) {
            Ok(()) => allowed("removed"),
            Err(refusal) => refused(&refusal),
        },
        "mkdir" => match fs.create_dir_all(&path) {
            Ok(()) => allowed("created"),
            Err(refusal) => refused(&refusal),
        },
        "list" => match fs.list_dir(&path) {
            Ok(names) => allowed(&names.join(",")),
            Err(refusal) => refused(&refusal),
        },
        other => usage(&format!("unknown --op {other}")),
    }
}
