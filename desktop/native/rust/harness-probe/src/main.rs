//! `codevalanche-harness-probe` — the Rust half of the conformance harness's own
//! self-tests.
//!
//! The harness in `tests/helpers/rustSatelliteHarness.mts` exists to make three
//! failure modes impossible for every Rust satellite: a satellite that grades
//! itself, a skip that reads as a pass, and a hang that reads as inconclusive.
//! Claiming that in a comment would be exactly the self-attestation this
//! codebase is at war with, so the harness is proven against a REAL Rust binary
//! that deliberately exhibits each failure mode. This is that binary.
//!
//! It is a satellite like any other: it is listed in the registry, it is built
//! by the harness, it is run for real, and its output is graded by the SAME
//! TypeScript contract readers in `lib/ai/engineHostContract.ts` that grade the
//! engine host. It has no opinion about whether it passed.
//!
//! Modes:
//!
//! * `emit-identity --port N` — prints one conforming EngineHost identity line
//!   and exits 0.
//! * `emit-broken-identity --port N` — prints an identity whose `baseUrl`
//!   addresses a DIFFERENT port than the `port` it reports. The contract reader
//!   must reject it; if the harness's grading were decorative, this is the
//!   output that would sail through.
//! * `hang` — writes one line to stderr, then never writes to stdout and never
//!   exits.
//! * `exit-nonzero` — dies with a non-zero status and a stderr message, without
//!   ever emitting the line a caller waits for.
//!
//! Zero dependencies, including no serde: the JSON below is small, fixed, and
//! hand-written so a cold build of this crate costs about a second.

use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str).unwrap_or("") {
        "emit-identity" => emit_identity(port_argument(&args), IdentityHonesty::Conforming),
        "emit-broken-identity" => {
            emit_identity(port_argument(&args), IdentityHonesty::PortMismatch)
        }
        "hang" => hang(),
        "exit-nonzero" => {
            eprintln!(
                "codevalanche-harness-probe: deliberate non-zero exit before emitting any stdout line"
            );
            std::process::exit(3);
        }
        other => {
            eprintln!("codevalanche-harness-probe: unknown mode {other:?}");
            std::process::exit(2);
        }
    }
}

/// Whether the emitted identity should conform to the EngineHost contract.
enum IdentityHonesty {
    Conforming,
    /// `baseUrl` addresses `port + 1`. The contract reader rejects a host whose
    /// advertised base URL and reported port disagree, because that is not one
    /// host but two.
    PortMismatch,
}

/// Reads `--port N` from the argument list. A probe with no concrete port would
/// make the port/baseUrl agreement below meaningless, so this refuses rather
/// than defaulting.
fn port_argument(args: &[String]) -> u16 {
    let mut iterator = args.iter();
    while let Some(argument) = iterator.next() {
        if argument == "--port" {
            let raw = iterator.next().map(String::as_str).unwrap_or("");
            return match raw.parse::<u16>() {
                Ok(port) if port > 0 => port,
                _ => {
                    eprintln!(
                        "codevalanche-harness-probe: --port requires a port in 1..=65535, got {raw:?}"
                    );
                    std::process::exit(2);
                }
            };
        }
    }
    eprintln!("codevalanche-harness-probe: this mode requires --port <1..=65535>");
    std::process::exit(2);
}

fn emit_identity(port: u16, honesty: IdentityHonesty) {
    let advertised_port = match honesty {
        IdentityHonesty::Conforming => port,
        IdentityHonesty::PortMismatch => port.wrapping_add(1),
    };
    println!(
        concat!(
            "{{\"engineName\":\"codevalanche-harness-probe\",\"engineVersion\":\"0.1.0\",",
            "\"dialect\":\"openai-compatible\",\"startup\":\"self-managed\",",
            "\"port\":{},\"baseUrl\":\"http://127.0.0.1:{}\"}}"
        ),
        port, advertised_port
    );
    let _ = std::io::stdout().flush();
}

/// Never returns and never writes to stdout. A harness that waits on this
/// process without a deadline stalls its runner instead of reporting a failure;
/// the stderr line below is what an honest deadline failure must carry back.
fn hang() -> ! {
    eprintln!(
        "codevalanche-harness-probe: entering the deliberate hang; no stdout line will ever arrive"
    );
    let _ = std::io::stderr().flush();
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}
