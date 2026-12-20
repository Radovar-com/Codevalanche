//! The whole logging path, end to end in its own process: configure the file
//! sink the way `run()` does, write through the public surface, and read back
//! `<userData>/logs/main.log` in the Electron line format.
//!
//! An integration test rather than a unit test ON PURPOSE: the sink is global
//! per process, and this binary is the one place a test can own the global
//! without racing the in-module unit tests.
//!
//! ## Why the drain is explicit
//!
//! `logging::log` no longer writes the file inline: it hands the formatted line
//! to the main-log worker over a bounded channel (see `FIX-LOG-HYGIENE`). A read
//! taken straight after the third `log` call therefore races the worker, and the
//! previous version of this test was red on the integration branch for exactly
//! that reason — not because a line was lost.
//!
//! The guarantee this test defends is unchanged and is asserted TWICE, once per
//! drain seam the shell actually uses:
//!
//! * `flush_file_logging()` returns only after the worker acknowledged the
//!   flush, so everything enqueued before it is on disk; and
//! * `shutdown_file_logging()` (which `run()` calls last) drains and joins, so a
//!   line written during teardown still reaches the file.
//!
//! Anything enqueued before either seam MUST be readable after it. A worker that
//! silently dropped a line, or acknowledged a flush before writing, fails here.

use codevalanche_desktop_shell::logging;

fn read_lines(profile: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(profile.join("logs").join("main.log"))
        .expect("main.log must exist after init + writes")
        .lines()
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_shell_persists_its_diagnostics_to_main_log_in_the_electron_format() {
    let profile = tempfile::tempdir().expect("tempdir");
    logging::init_file_logging(profile.path());

    logging::info(
        "sidecar_ready",
        Some(serde_json::json!({ "pid": 4242, "sessionMode": "local-owner" })),
    );
    logging::boot_event("sidecar.spawn", "ok", Some(serde_json::json!({ "pid": 4242 })));
    logging::error("boot_failed:sidecar_readiness_failed:http_503", None);

    // The acknowledged flush is the seam: it returns only once the worker has
    // written and flushed every line enqueued before it.
    logging::flush_file_logging();

    let lines = read_lines(profile.path());
    assert_eq!(
        lines.len(),
        3,
        "three writes, three lines after an acknowledged flush: {lines:?}"
    );

    // Every line carries the measured Electron prefix:
    //   <ISO-8601 UTC ms> +<elapsed>ms [<level>] [codevalanche-desktop] <message>
    for line in &lines {
        let (timestamp, rest) = line.split_once(" +").expect("elapsed separator");
        assert!(
            timestamp.len() == 24 && timestamp.ends_with('Z') && timestamp.contains('T'),
            "not an ISO-8601 millisecond UTC timestamp: {timestamp}"
        );
        let (elapsed, _) = rest.split_once("ms [").expect("level bracket");
        assert!(
            elapsed.parse::<f64>().is_ok() && elapsed.contains('.'),
            "elapsed is not a fixed-point number: {elapsed}"
        );
        assert!(line.contains("] [codevalanche-desktop] "), "tag missing: {line}");
    }

    assert!(
        lines[0].contains("[info] [codevalanche-desktop] sidecar_ready {\"pid\":4242,\"sessionMode\":\"local-owner\"}"),
        "structured details lost: {}",
        lines[0]
    );
    for fragment in [
        "[info] [codevalanche-desktop] boot.sidecar.spawn {",
        "\"schema\":\"codevalanche.desktop.boot-timeline@1\"",
        "\"event\":\"sidecar.spawn\"",
        "\"outcome\":\"ok\"",
        "\"pid\":4242",
        "\"elapsedMs\":",
        "\"utc\":\"",
    ] {
        assert!(
            lines[1].contains(fragment),
            "boot milestone lost {fragment}: {}",
            lines[1]
        );
    }
    assert!(
        lines[2].contains("[error] [codevalanche-desktop] boot_failed:sidecar_readiness_failed:http_503"),
        "error line lost: {}",
        lines[2]
    );

    // The second drain seam: `run()` ends with `shutdown_file_logging()`, and a
    // line written on the way out must survive it. Without the shutdown
    // acknowledgement this write would be lost with the worker thread.
    logging::info(
        "studio window destroyed; stopping sidecar and proxy",
        Some(serde_json::json!({ "reason": "main-window-destroyed" })),
    );
    logging::shutdown_file_logging();

    let after_shutdown = read_lines(profile.path());
    assert_eq!(
        after_shutdown.len(),
        4,
        "shutdown must drain what was enqueued before it: {after_shutdown:?}"
    );
    assert!(
        after_shutdown[3].contains("[info] [codevalanche-desktop] studio window destroyed"),
        "teardown line lost: {}",
        after_shutdown[3]
    );
}
