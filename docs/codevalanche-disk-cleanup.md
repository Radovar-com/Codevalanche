# Disk cleanup (`diskCleanup`)

The [native scheduler](../desktop/domains/host/src/cleanup.rs) first checks after 50 seconds. It waits up to 125 seconds from boot for an interactive Studio, defers by five minutes when requests are in flight, then schedules the next run six hours after completion. Settings uses the same [native policy](../desktop/native/rust/codevalanche-native-host/src/desktop_disk_cleanup.rs) for preview and **Clean up now**.

The report counts only [recognized files](../desktop/native/rust/codevalanche-native-host/src/desktop_disk_cleanup_owned.rs). The oldest go first when their category exceeds its byte budget or they are older than its age limit. Log rotations have a ten-minute minimum idle period. The other eligible files have a one-day minimum even under pressure.

| Category | Candidates under the application data directory | Budget | Age |
| --- | --- | --- | --- |
| Logs | Only `logs/main.log.1` through `main.log.4` | 200 MiB | 30 days |
| Computer Use captures | PNGs in `computer-use/captures` with native screenshot IDs and matching image framing and dimensions | 1 GiB | 14 days |
| Crash dumps | UUIDv4-named `.dmp` files with a minidump signature, version and bounded stream directory | 500 MiB | 30 days |
| Temporary files | Direct children of `tmp` and `temp` named `.creator-tmp-<pid>-<serial>` or `.creator-contained-fs-partial-<pid>-<serial>` whose owner has exited | 1 GiB | 7 days |
| File journal | The report retains this row for compatibility. Recovery owns journal data. | — | — |

- Computer Use currently sends screenshots in memory. A saved copy must match `windows-shot-<milliseconds>.png` with a modification time within five minutes of the ID, or `mac-shot-<counter>.png`. A session lock protects the entire capture directory. On Unix an existing lease must also permit a shared lock.
- Dump locations are `crash-dumps`, `CrashDumps`, and the direct `reports` and `completed` children of `Crashpad`, `crashpad` and `webview2/main-studio/EBWebView/Crashpad`. Pending directories, lock and pending sidecars, crash logs and crash-box evidence stay intact. A matching sidecar protects its dump.
- Temporary files with missing, live or uncertain owners, SQLite headers, arbitrary names or extra suffixes stay in place. The check uses the exact names from [the atomic publisher](../desktop/native/rust/kernel/codevalanche-fs-journal/src/atomic_stage.rs).
- Cleanup skips links, read-only files, unrecognized formats and changed identities. Windows pins ancestor directories, refuses reparse points and offline placeholders, and rechecks the file on the same exclusive handle used for deletion. Unix locks are advisory.
- Each pass checks at most 4,096 entries per scanned category and checks a 20-second deadline. It never recurses or removes directories. The report indicates a truncated pass. Protected files, locked files and incomplete passes can leave usage above budget.

The signed remote switch and `CODEVALANCHE_DESKTOP_DISK_CLEANUP=0` control scheduled and manual cleanup. See [native tests](../desktop/native/rust/codevalanche-native-host/src/desktop_disk_cleanup_tests.rs) and [host protocol tests](../tests/diagnostics/astra130-disk-cleanup-parity.test.mts).
