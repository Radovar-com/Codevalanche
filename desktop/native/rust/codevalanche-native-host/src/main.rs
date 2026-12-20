//! codevalanche-native-host — the principal native host.
//!
//! Two postures, selected by argv:
//!
//! * **beachhead** (no arguments): the Level 1 platform contract — versioned
//!   handshake, bounded frames, health, and the crash-isolation invariant that
//!   the host can never outlive its client. Unchanged, and still the thing the
//!   satellite harness grades.
//! * **kernel** (`--kernel`): the request/response session that fronts the
//!   Codevalanche kernel crates, capability-gated per request.
//!
//! Keeping the beachhead reachable is not sentiment. It is the smallest program
//! that proves the transport works, which is exactly what you want to run first
//! when a kernel session misbehaves and you need to know whether the problem is
//! the protocol or the payload.
//!
//! Exit codes: 0 = clean shutdown (Shutdown message or stdin EOF);
//!             2 = session-terminal protocol fatal, a dead client pipe, or a
//!                 refused launch (bad capability name).

mod borrowed_guard_win;
mod ai_usage;
mod usage_profile;
mod usage_transport;
mod models_catalog;
mod desktop_release_history;
mod archive_conversations;
mod terminal_shells;
mod desktop_boot_timeline;
mod desktop_disk_cleanup;
mod desktop_diagnostic_pack;
mod desktop_diagnostic_collector;
mod desktop_diagnostic_zip;
mod desktop_diagnostic_redaction;
mod http_response_frame;
mod kernels;
mod local_prefix_cache_commit_win;
mod memory_return;
mod session;

// The HTTP route domains also run in-process in the desktop shell, so they live
// in their own library crate; the kernel dispatch and the JSON helpers keep
// resolving through these crate-level paths.
pub(crate) use codevalanche_desktop_route_domains::{
    desktop_health, desktop_third_party_notices, desktop_visual_frame, feature_flags,
    studio_app_ui_state,
};

use codevalanche_native_protocol::{serve, HostConfig};

use crate::kernels::Kernels;
use crate::session::{serve_kernel, GrantedCapabilities, KernelHostConfig, KernelSessionOutcome};

fn main() {
    memory_return::use_one_arena();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut input = stdin.lock();
    // `StdoutLock` is deliberately !Send. Kernel mode hands the writer to its
    // scoped output thread, so use the thread-safe `Stdout` handle itself.
    let mut out = stdout;

    if !args.iter().any(|arg| arg == "--kernel") {
        let config = HostConfig::beachhead("codevalanche-native-host", env!("CARGO_PKG_VERSION"));
        let outcome = serve(&mut input, &mut out, &config);
        // stdin EOF lands here as ClientDisconnected: the client is gone, so the
        // host returns from serve() and this process ends. There is no path that
        // keeps the host alive past its client.
        std::process::exit(outcome.exit_code());
    }

    let rest: Vec<String> = args.into_iter().filter(|arg| arg != "--kernel").collect();
    let capabilities = match GrantedCapabilities::parse(&rest) {
        Ok(capabilities) => capabilities,
        Err(detail) => {
            // Refusing at launch, on stderr, with exit 2. A misspelled grant
            // must not produce a running host that silently refuses everything.
            eprintln!("codevalanche-native-host: {detail}");
            std::process::exit(2);
        }
    };

    let config = KernelHostConfig::new("codevalanche-native-host", env!("CARGO_PKG_VERSION"))
        .with_capabilities(capabilities);
    let outcome: KernelSessionOutcome = serve_kernel(&mut input, &mut out, &config, Kernels::new());
    std::process::exit(outcome.exit_code());
}
