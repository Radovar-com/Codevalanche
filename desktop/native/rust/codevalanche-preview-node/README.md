# Human Node.js discovery for preview

This Rust library qualifies a caller-supplied human Node.js installation. It does
not start a project, install packages, read authentication/profile data, inspect
the registry, start a shell, or fall back to the application's bundled runtime.

`discover` and `discover_with_cancellation` accept `NodeDiscoveryInput`. Explicit
absolute `candidatePaths` precede absolute directories in the supplied `path`.
An absent `path` means no PATH lookup, even if `env` contains `PATH`. Empty,
relative and current-directory entries are ignored. Paths with spaces remain
single executable paths; Windows probes accept `node.exe`, never `.cmd` shims.
Unix probes require a regular executable `node` file. Symlink installations are
allowed when their target is executable.

Each candidate is launched directly with the fixed argument `--version`, with
the explicit environment only. `NODE_OPTIONS` and `NODE_PATH` are removed without
regard to casing. The probe uses the executable's directory as its cwd. There are
at most 32 candidate probes, 256 output bytes, 100–2000 ms per probe and a
six-second discovery budget for candidate probes. Filesystem metadata calls are
ordinary native reads. The native process supervisor owns each job/group,
including cancellation, timeout and pipe settlement; the live tests verify that
owned children are gone after return. POSIX process-group cleanup is not a sandbox
for a descendant that deliberately changes its process group/session.

The result includes path, version, candidate source, per-attempt failure,
translated message, localization key, resolved locale and fallback metadata.
English and Romanian are authored locally. Other already-resolved locales fall
back explicitly to English, following the UI bundle lookup convention.

`framework` selects a **declared baseline**, reported as `policy`, `requirement`
and `policySource`:

| Input | Policy scope | Stable Node.js range | Source |
| --- | --- | --- | --- |
| `vite` | Vite 7 and 8 | `^20.19.0 || >=22.12.0` | [Vite 8 announcement](https://vite.dev/blog/announcing-vite8) |
| `next` | Next.js 16 | `>=20.9.0` | [Next.js installation](https://nextjs.org/docs/app/getting-started/installation) |

These baseline policies do not interpret a project's `engines.node`, certify its
dependencies, or claim compatibility with future framework releases. Prerelease
and malformed version output is refused. A later compatible candidate can be
selected after an incompatible candidate.

The `fn6a-preview-node-probe` example is test-only: a JSON adapter plus controlled
subprocess fixtures for `tests/git/fn6a-preview-node.test.mjs`. It is not a product
CLI. The live lane uses an explicitly supplied Node24.24.0 executable from
`FN6A_NODE_EXECUTABLE`, or the isolated `.fn6a/tools/node.exe` on Windows. It never
uses the application's `process.execPath` as a discovery fallback.

Run the crate's Rust tests with Cargo1.100.1 and the repository's approved
`CARGO_TARGET_DIR`; check at least 8 GiB free on C: before every build/check. The
git test also applies this guard before building its test adapter. Linux/macOS
cross-target `cargo check --all-targets` checks source compatibility without
linking a foreign executable; it does not constitute a native runtime test.
