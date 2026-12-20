# `codevalanche-webview-security` — staging for `desktop/src-tauri/src/macos/**`

**Owner:** Agent D (macOS / WKWebView security), Claude fleet Tauri v1 cutover.
**Date:** 2026-08-30.
**Status:** implemented and gated on this host; runtime proof deferred to a Mac.

This crate lives at `desktop/src-tauri-macos-staging/` because
`desktop/src-tauri/` did not exist in the canonical tree when the work started
(Agent A owns porting the spike into it). It is a standalone crate with its own
`[workspace]` table, so it is not adopted by `desktop/native/rust/Cargo.toml`.

---

## For Agent 0 (integrator): what to do with this

Two options, in preference order.

1. **Keep it a crate** (recommended). Move the directory to
   `desktop/src-tauri-macos-security/` (or leave it where it is) and add it to
   `desktop/src-tauri/Cargo.toml` as a path dependency:

   ```toml
   [dependencies]
   codevalanche-webview-security = { path = "../src-tauri-macos-security" }
   ```

   Nothing else changes. The crate compiles on Windows with no Objective-C
   dependency at all (the objc2 crates are both `optional` and
   `[target.'cfg(target_os = "macos")']`), so the Windows build does not grow.
   On macOS, `desktop/src-tauri` enables the feature:

   ```toml
   [target.'cfg(target_os = "macos")'.dependencies]
   codevalanche-webview-security = { path = "...", features = ["macos-delegate"] }
   ```

2. **Inline it** as `desktop/src-tauri/src/macos/`. The module tree maps
   directly (`src/macos/*` → `src/macos/*`; the platform-neutral modules become
   siblings). If you take this route, keep `permission.rs` a separate,
   dependency-free module — the whole point of the split is that a reviewer can
   read the entire allow/deny policy without reading any Objective-C.

**Deletion Law:** nothing is deleted by this changeset. The Electron authorities
this crate reaches parity with —
`desktop/electron/session-permission-policy.cjs` and
`desktop/electron/user-browser-sessions.cjs` — stay the production authority
until the atomic Tauri cutover, per mandate law 4 (no dual authority, no
selector). They become `git rm` candidates in the cutover changeset, not before.

---

## For Agent A (shell & proxy): the three wiring points

### 1. Media permissions — macOS

```rust
// after the window is built, on the main thread
webview_window.with_webview(move |platform| {
    // PlatformWebview on macOS: tauri-runtime-wry-2.11.4/src/webview.rs:16-27
    let result = unsafe {
        codevalanche_webview_security::macos::ui_delegate::install_permission_ui_delegate(
            platform.inner(), // *mut c_void -> WKWebView
            "main-studio",
            host.clone(),     // Arc<dyn PermissionHost>
        )
    };
    // FAIL-CLOSED: an Err means wry's unconditional grant is still installed.
    // Do not present the webview.
})?;
```

`release_permission_ui_delegate(label)` must be called when the window closes —
`WKWebView.UIDelegate` is a **weak** reference, so the crate owns the delegate in
a main-thread registry and a leak there is a leak of the whole delegate chain.

### 2. Media permissions — Windows (WebView2)

WebView2 has its own path. The decision table is engine-neutral, so the wiring
is a marshalling shim, not a second policy:

```rust
// ICoreWebView2::add_PermissionRequested
let outcome = codevalanche_webview_security::bridge::decide_webview2_permission(
    policy,
    &WebView2PermissionRequest {
        webview_label,                     // the Tauri label
        requesting_uri:      &args.Uri()?.to_string(),
        webview_source_uri:  &webview.Source()?.to_string(),
        is_main_frame:       args.IsMainFrame()?.as_bool(),   // 1.0.1108.44+
        raw_permission_kind: args.PermissionKind()?.0,        // COREWEBVIEW2_PERMISSION_KIND
        user_gesture:        args.IsUserInitiated()?.as_bool(),
        incognito:           false,
    },
    persisted,
);
match outcome {
    PermissionOutcome::Grant(_) => args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?,
    PermissionOutcome::Deny(_)  => args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?,
    PermissionOutcome::AskUser(subject) => {
        // Take args.GetDeferral(), raise Codevalanche's prompt, persist the
        // answer, then SetState + Complete on the deferral.
    }
}
```

Three rules for that shim:

- **Never `SetState(COREWEBVIEW2_PERMISSION_STATE_DEFAULT)`.** `DEFAULT` hands
  the question back to WebView2's own UI, which is a decision this product never
  reviewed. `PermissionOutcome::webview2_state_or_deny()` deliberately maps
  `AskUser` to `DENY` so a shim that forgets the deferral fails closed.
- The raw enum values are read from the vendored bindings
  (`webview2-com-sys-0.38.2/src/bindings.rs:571-606`), not from memory, and are
  covered by `webview2_kind_mapping_matches_vendored_bindings`.
- If `IsMainFrame` is unavailable on the target WebView2 version, pass `false`.
  The request is then denied as a subframe rather than granted on an assumption.

### 3. Child-webview isolation and downloads

```rust
// once, at startup, BEFORE any user-browser webview exists
#[cfg(target_os = "macos")]
codevalanche_webview_security::macos::website_data_store::resolve_isolation_plan()?;
// Err => the user browser does not open. Never build the webview without an
// identifier: wry falls back to the SHARED DEFAULT STORE silently.

let digest = isolation::workspace_label_digest(workspace_id)?;   // 16 hex
let label  = surface::user_browser_label(&digest)?;              // "user-browser-<digest>"
let store  = isolation::workspace_data_store_identifier(workspace_id)?; // [u8; 16]

WebviewWindowBuilder::new(&app, &label, url)
    .data_store_identifier(store)   // tauri-2.11.5/src/webview/webview_window.rs:1135
    .on_download(/* see download_host.rs module docs for the exact shape */)
```

Studio's own store identifier is `isolation::studio_data_store_identifier()`.

---

## Pinned versions (resolved in `Cargo.lock`, 2026-08-30)

| crate | version | note |
|---|---|---|
| `objc2` | 0.6.4 | same major/minor wry 0.55.1 uses |
| `objc2-foundation` | 0.3.2 | |
| `objc2-web-kit` | 0.3.2 | `WKUIDelegate`, `WKPermissionDecision`, `WKMediaCaptureType` |
| `objc2-app-kit` | 0.3.2 | transitive |
| `block2` | 0.6.2 | `RcBlock` for the deferred decision handler |
| `url` | 2.5.8 | WHATWG origin parity with `new URL(...)` |
| `sha2` | 0.10.9 | identity derivation + download hashing |
| `uuid` | 1.26.0 | download ids |

### Is there a wry/Tauri upgrade that removes the need for the carried delegate?

**No — not in the pinned stack, and none was found.** Checked directly against
the vendored sources on this host:

- `wry 0.55.1` implements
  `webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:`
  as an unconditional `WKPermissionDecision::Grant`, discarding the origin, the
  frame and the capture type
  (`wry-0.55.1/src/wkwebview/class/wry_web_view_ui_delegate.rs:126-137`).
- wry exposes **no** permission hook of any kind: the string `permission` does
  not occur anywhere in its public `src/lib.rs`. There is no builder option, no
  callback and no feature flag that changes the answer.
- `tauri 2.11.5` and `tauri-runtime-wry 2.11.4` forward nothing for it either.

A newer wry could not be evaluated from this host (offline crate cache only), so
no upgrade path is claimed. If Agent C's dependency work later surfaces a wry
release with an origin-aware callback, this crate's `bridge::decide_wk_media_capture`
is the function that callback should call — the decision table does not change.

---

## Evidence gates (2026-08-30, host `x86_64-pc-windows-msvc`, rustc 1.97.1)

Full output: `scratchpad/claude-fleet-20260830/agent-d/gates-20260830.txt`.

| gate | result |
|---|---|
| `cargo test` | **67 passed, 0 failed** |
| `cargo clippy --all-targets -- -D warnings` | clean |
| `cargo check --target aarch64-apple-darwin --features macos-delegate` | clean |
| `cargo check --target x86_64-apple-darwin --features macos-delegate` | clean |
| `cargo clippy --target aarch64-apple-darwin --features macos-delegate -- -D warnings` | clean |

The Apple-target checks **type-check and borrow-check the real Objective-C
layer** against the real `objc2-web-kit` bindings for both architectures. They do
NOT link, do not run, and involve no WebKit. Nothing in this crate has been
executed on macOS. The Mac-deferred checklist is in
`docs/superpowers/specs/2026-08-29-codevalanche-tauri-cutover-design.md`.
