# Building and verifying the desktop client

Use a clean checkout and the toolchain pinned in this repository. A successful
source build is a development result. The public workflows have read-only
permissions and perform no signing or publication.

## Windows candidate

- Run `npm run verifica:schimbarea -- --suita release:verify-production` with
  the required evidence to evaluate a proposed release.
- `npm run desktop:tauri:build:windows` builds the native candidate.
  Inspect `codevalanche-desktop-tauri-build-receipt.json` and
  `creator-desktop-update-manifest.json` in the output directory.
- Check the result using `scripts/verify-codevalanche-desktop-tauri-artifact.mjs`.
  Confirm the file identity, test installation, upgrade and rollback, and
  record the result against the exact commit.
- `npm run desktop:tauri:update-feed` prepares a local update feed.
  Feed and installer signatures are separate. See [the signing policy](../CODE_SIGNING_POLICY.md).

## Daily functions probe

Every installer build, internal or public, first runs `teste/zilnic/proba.mjs` on
the built application, with a fake model and a temporary profile. A failed point
stops the build, except an old defect that `KNOWN_DEFECTS` in
`scripts/release/daily-probe-gate.mjs` names for exactly that internal version; the publisher accepts none. Set `CODEVALANCHE_DESKTOP_PREVIOUS_APP` to the executable of the
last published version, because the probe also updates from it. The Linux build
needs gcc, Xvfb, openbox, dbus-run-session, fusermount3, xdotool, ImageMagick and
gnome-keyring.

The build writes a receipt bound to the commit and to the executable. The publisher
requires the Windows and the Linux receipts for the same commit, so copy the Linux
receipt next to the Windows installer when the two are built on different computers.

Its last point compares speed with the previous app: start, Send, first words, Stop, processor and
memory, measured in turns on the same computer. A figure is red when it grew by more than a fifth in
almost every pair of rounds. Only this point: `--puncte viteza`.

A point that failed while the computer took over five seconds to start a trivial program, or that measured
nothing, is marked `neverificat`. It stops the build too; run the probe again on a quieter computer.

## Publication boundary

`npm run desktop:tauri:publish:public -- --dry-run` previews the publisher's
checks. Omitting the dry-run flag can write to `Radovar-com/codevalanche-desktop-releases`.
Do not publish test builds or reuse release credentials for development.

A stable version is published only from a commit already on the main branch of
`Radovar-com/Codevalanche`, with the same version number; the publisher refuses
anything else and has no override. Afterwards
`node scripts/release/public-release-check.mjs <version>` confirms that the
source, the downloads, the website and the app's update all show that version.

The [signing registry](operations/github-migration-and-capacity.md) explains
how to compare public fingerprints.

## GitHub Actions

These workflows use public dependency registries where required. Keep secrets
out of inputs, test output and build logs. Only the Windows signing workflow uploads a build artifact: the installer it signs.

- `.github/workflows/astra-58-endurance.yml` — Endurance tests
- `.github/workflows/codevalanche-canonical-nightly.yml` — Scheduled regression using `npm run verifica:schimbarea -- --suita regression`
- `.github/workflows/codevalanche-ci.yml` — TypeScript and Rust checks
- `.github/workflows/codevalanche-desktop-crossplatform-build.yml` — Manual platform builds and macOS checks
- `.github/workflows/codevalanche-evals.yml` — Deterministic evaluation with simulated providers
- `.github/workflows/codevalanche-native-host.yml` — Manual native host checks
- `.github/workflows/codevalanche-security-audit.yml` — Dependency checks against public package advisories
- `.github/workflows/codevalanche-windows-signpath.yml` — Windows installer build, uploaded as an artifact; sent to SignPath for signing once the project is accepted
- `.github/workflows/codevalanche-update-rollback.yml` — Installer and rollback tests
- `.github/workflows/fn4a-native-libraries.yml` — Native library tests
- `.github/workflows/fn6-native.yml` — Native workspace tests
- `.github/workflows/process-supervisor-native.yml` — Windows process lifecycle tests
- `.github/workflows/release.yml` — Manual unsigned build validation
- `.github/workflows/studio-bundle.yml` — Studio bundle checks
