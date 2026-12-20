#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use codevalanche_bridge_tls::{
    BridgeTlsResponseV1, CertificateStore, EnsureCertificatePayloadV1, MAX_FRAME_BYTES,
};

/// One-shot host protocol, the codevalanche-provider-profiles shape exactly:
/// `<subcommand> --state-root <absolute path>` with one newline-terminated
/// JSON frame on stdin and one JSON response line on stdout.
/// Exit codes: 0 result, 2 typed refusal, 1 internal error.
fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => ExitCode::from(code),
    }
}

fn run() -> Result<(), u8> {
    // Paths are returned as JSON strings, so reject unrepresentable CLI text
    // before any state mutation rather than replacing native path bytes.
    let arguments = match std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(arguments) => arguments,
        Err(_) => return refuse("usage_invalid".into()),
    };
    let (subcommand, state_root) = match parse_arguments(arguments) {
        Ok(parsed) => parsed,
        Err(code) => return refuse(code),
    };
    let frame = match read_frame() {
        Ok(frame) => frame,
        Err(code) => return refuse(code),
    };
    match apply(subcommand, &state_root, &frame) {
        Ok(response) => write_response(&response),
        Err(code) => refuse(code),
    }
}

fn refuse(code: String) -> Result<(), u8> {
    match write_response(&BridgeTlsResponseV1::refusal(code)) {
        Ok(()) => Err(2),
        Err(internal) => Err(internal),
    }
}

const SUBCOMMANDS: [&str; 1] = ["ensure-certificate"];

fn parse_arguments(arguments: Vec<String>) -> Result<(&'static str, PathBuf), String> {
    let [command, flag, root] = arguments.as_slice() else {
        return Err("usage_invalid".into());
    };
    if flag != "--state-root" {
        return Err("usage_invalid".into());
    }
    let subcommand = SUBCOMMANDS
        .iter()
        .find(|known| **known == command)
        .copied()
        .ok_or_else(|| String::from("usage_invalid"))?;
    let root = PathBuf::from(root);
    if !root.is_absolute() {
        return Err("root_not_absolute".into());
    }
    Ok((subcommand, root))
}

fn read_frame() -> Result<Vec<u8>, String> {
    let mut bytes = Vec::with_capacity(MAX_FRAME_BYTES.min(4_096));
    std::io::stdin()
        .take((MAX_FRAME_BYTES + 2) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| String::from("frame_read_failed"))?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err("frame_oversize".into());
    }
    if !bytes.ends_with(b"\n") {
        return Err("frame_malformed".into());
    }
    bytes.pop();
    if bytes.ends_with(b"\r") {
        bytes.pop();
    }
    if bytes.is_empty() || bytes.contains(&b'\n') || bytes.contains(&b'\r') {
        return Err("frame_malformed".into());
    }
    Ok(bytes)
}

fn apply(
    subcommand: &str,
    state_root: &std::path::Path,
    frame: &[u8],
) -> Result<BridgeTlsResponseV1, String> {
    match subcommand {
        "ensure-certificate" => {
            let _payload: EnsureCertificatePayloadV1 =
                serde_json::from_slice(frame).map_err(|_| String::from("frame_malformed"))?;
            let store =
                CertificateStore::open(state_root).map_err(|error| error.code().to_owned())?;
            let ensured = store
                .ensure()
                .map_err(|error| error.code().to_owned())?;
            Ok(BridgeTlsResponseV1::result(ensured.into()))
        }
        _ => Err("usage_invalid".into()),
    }
}

fn write_response(response: &BridgeTlsResponseV1) -> Result<(), u8> {
    let mut stdout = std::io::stdout().lock();
    let written = serde_json::to_writer(&mut stdout, response)
        .map_err(|_| ())
        .and_then(|_| stdout.write_all(b"\n").map_err(|_| ()))
        .and_then(|_| stdout.flush().map_err(|_| ()));
    written.map_err(|_| 1_u8)
}
