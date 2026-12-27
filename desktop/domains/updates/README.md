# Native update domain

This standalone Rust library owns the signed EXE update feed, download,
chunk reconstruction, recovery, and status lifecycle in the host process. It has no Node IPC, relay,
engine dependency, executable target, profile discovery, or session authority.

## Host integration

Create exactly one `Arc<NativeUpdateService>` from `UpdateConfig::new(staging_root,
current_version)`. Populate `feed: Option<FeedAuthority>` and release identity
from the shell's sealed authority, never from renderer JSON or ambient feed
trust variables. Production `new` uses the compiled production Ed25519 key.

Use these methods on that same instance:

| Native method | Existing HTTP surface |
| --- | --- |
| `handle_download(method, body) -> (u16, Value)` | GET/POST `/api/codevalanche-desktop/update/download` |
| `handle_status() -> (u16, Value)` | GET `/api/codevalanche-desktop/update/status` |
| `idle_json() -> Value` | Census payload for `/api/codevalanche-desktop/update/idle` |

`handle_status` fetches the signed feed on every request. It retains the badge's
distinct same-version/different-commit and not-ready-release behavior, while
sharing the native verified feed reader and replay authority with the download
lifecycle. The GET leaves downloader snapshots, candidates, staged bytes and
metadata unchanged. Verified remote feature statements still apply and a signed
halt is hidden from the badge; publisher-halt staging control belongs to the
explicit download check. Recognized feed refusals use the running-release fallback;
unexpected fallback IO returns the established 500 application error envelope.
Set `release_manifest_path` only when the sealed shell supplies that fallback.
`status_json` is a pure candidate projection for local observers; it is not the
HTTP status GET implementation.

`download` starts a native worker and returns immediately. `pause`, `cancel`,
`clear`, `recover`, and `settle` all operate on the same writer and state.
Recovery verifies disk bytes against the current signed candidate; metadata
alone never resurrects an update. The standard `download.json` ready record,
`feed-high-water.json`, `installation-id.json`, publisher halt marker,
`remote-kill-switch.json`, and update check hash chain remain readable by the
existing shell/TypeScript readers. Install/restart handoff remains with the
existing native handoff authorities. `experimental_installer_files` preserves
the explicitly enabled signed chunk path: reuses only SHA-256 matching base
chunks, downloads missing chunks through native HTTPS, rechecks full SHA-512,
and falls back to the ordinary EXE transfer after any reconstruction refusal.
Pause/cancel prevents that fallback from starting after a stop request.

`subscribe` observes native update state and `subscribe_remote_features` observes
live signed feature changes in-process. Retain the returned `Subscription` while
listening; drop it to detach. `is_feature_disabled` and `remote_features_json`
read the immediate native feature state. Signed disables remain live even when
the compatible state file cannot be written. Native Computer Use and flag owners
can bind their stop/visibility handling directly to this shared store.

Supply `idle: Some(Arc<dyn IdleCollaborator>)` only from actual native census
owners. Missing, malformed, unsafe-count, or contradictory observations remain
`status: unknown` with an unknown source. This domain does not synthesize an
empty project, worker, or queue registry.

## Optional range transfers

Both switches default to off. A local build may set
`CODEVALANCHE_INSTALLER_SEPARATE_FILES=1` to keep unchanged files byte-stable.
The shell may pass `CODEVALANCHE_DESKTOP_SMALL_UPDATES=1` to opt in to retaining
one staged installer of the running release. The first transfer without a
base uses the full file. Removing the runtime switch restores ordinary staging
cleanup. The explicit v1 experiment keeps its existing behavior.

For an offline rehearsal, call `prepareSmallUpdateFeed(unsignedFeed, file)`
from `scripts/prepare-small-update-parts.mjs` on the final installer. Sign the
returned copy with the existing feed signer and check the serialized, signed
document against 256 KiB. No release script enables this automatically.

The v2 reader checks each SHA-256 against the signed list. It accepts exact
206 ranges from the original installer URL. An incomplete assembly is never
an HTTP resume prefix. On error the ordinary transfer takes over, subject to
the existing pause and cancel controls. After a crash the next download drops
the interrupted assembly and uses the ordinary transfer. Both paths verify
the same final size and SHA-512 before the existing handoff.

## Transport and trust

HTTPS terminates through `ureq` 2 and `native-tls` (Windows SChannel). Each hop
independently resolves and authorizes all DNS answers, pins the accepted answer
set to that request, strips credentials on origin changes, and allows at most
five redirects. Private/local/nonpublic destinations are refused. Feed reads
are bounded to 256 KiB. Installer size and SHA-512 are rechecked from disk before
promotion and durable ready metadata publication.

`new_for_test` and `NativeHttpsTransport::for_test_loopback` exist only with the
explicit `test-support` feature. They accept disposable test trust or a local
fixture CA; production has no environment or file trust override. The TLS test
uses Node solely as an external disposable HTTPS origin. Downloading, TLS,
hashing, staging, and publication all execute in Rust.

## Verification

On Windows, reserve a Cargo target directory for this checkout before running:

```powershell
cargo +1.100.1 test --manifest-path desktop/domains/updates/Cargo.toml
cargo +1.100.1 check --manifest-path desktop/domains/updates/Cargo.toml --no-default-features
cargo +1.100.1 clippy --manifest-path desktop/domains/updates/Cargo.toml --all-targets -- -D warnings
```

Tests write only below this crate's ignored `.test-tmp/` directory. The local
HTTPS test needs the worktree's `.fn7-tools/node-v24.24.0-win-x64/node.exe` and
the existing Git for Windows OpenSSL executable. It launches no installer.

The packaged two-app signed-feed upgrade and installer handoff rehearsal is
**NERULAT**. Parent host integration must bind real native census producers,
native notification consumers, and Computer Use/flag cancellation callbacks to
the shared service. Exact ownership is in `audit/FN-7/updates-progress.md`.
