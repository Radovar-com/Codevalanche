//! Codevalanche webview security: permissions, child-webview isolation, and the
//! user-browser download ledger.
//!
//! Staging for `desktop/src-tauri/src/macos/**` (see `README.md`). The crate is
//! split so that the security decisions are platform-neutral and unit-tested on
//! any host, and only the Objective-C marshalling is macOS-only:
//!
//! | module        | what it owns                                                  | compiles on Windows |
//! |---------------|---------------------------------------------------------------|---------------------|
//! | `origin`      | origin canonicalization (Electron policy parity)               | yes                 |
//! | `surface`     | webview label -> surface identity                              | yes                 |
//! | `permission`  | THE decision table, engine-neutral                             | yes                 |
//! | `persistence` | the persisted prompt answers, fail-closed                      | yes                 |
//! | `bridge`      | engine primitives -> decision                                  | yes                 |
//! | `isolation`   | macOS minimum-version refusal + data-store identifiers         | yes                 |
//! | `downloads`   | save flow + append-only identity ledger                        | yes                 |
//! | `macos`       | `WKUIDelegate` / `WKWebsiteDataStore` / `WKDownload` glue      | no (target-gated)   |
//!
//! Nothing in `macos` decides anything. If a reviewer wants to know what the
//! product will allow, `permission.rs` is the whole answer.

pub mod bridge;
pub mod download_host;
pub mod downloads;
pub mod isolation;
pub mod origin;
pub mod permission;
pub mod persistence;
pub mod surface;

#[cfg(all(target_os = "macos", feature = "macos-delegate"))]
pub mod macos;
