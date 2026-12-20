//! Which webview is asking.
//!
//! Every permission decision starts by naming the surface, and the name comes
//! from the webview LABEL the shell assigned — never from anything the page can
//! influence. The vocabulary is closed: three exact shapes are recognised and
//! everything else, including a label that merely looks close, is
//! `Unrecognized` and therefore denied.
//!
//! This mirrors the Electron split in `session-permission-policy.cjs`, where a
//! session's `purpose` (`codevalanche-main-ui` / `codevalanche-splash` /
//! `codevalanche-webview-guest`) decides which rules may apply at all.

/// The one authenticated Studio webview. Matches the spike's exact-label check
/// in `Creator-tauri-spike/src-tauri/src/commands.rs`.
pub const MAIN_STUDIO_LABEL: &str = "main-studio";

/// The splash window. It has no permissions and no `DesktopHost` capability.
pub const SPLASH_LABEL: &str = "splash";

/// Per-workspace user-browser children. The suffix is the 16 lowercase hex
/// characters of `workspace_label_digest`, which is the SAME digest the
/// Electron product already uses as its partition suffix
/// (`persist:codevalanche-browser-<16 hex>`). Label, website-data identity and
/// Electron partition therefore all trace back to one workspace id, and a label
/// cannot name a workspace the shell did not derive.
pub const USER_BROWSER_LABEL_PREFIX: &str = "user-browser-";

/// Length of the workspace digest carried in a user-browser label.
pub const WORKSPACE_DIGEST_LEN: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebviewSurface {
    /// The single authenticated Studio webview.
    MainStudio,
    /// A user-browser child for one workspace. Holds the digest, not the
    /// workspace id: the mapping is one-way on purpose.
    UserBrowser { workspace_digest: String },
    /// The splash window.
    Splash,
    /// Anything else: devtools, a webview the shell did not create, an
    /// attacker-supplied label, a case variant, a padded label.
    Unrecognized,
}

fn is_lowercase_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Classify a webview label. Exact matching only — a trailing space, a
/// different case, or a prefix that is not followed by exactly 16 lowercase hex
/// characters all land in `Unrecognized`.
pub fn classify_webview_label(label: &str) -> WebviewSurface {
    if label == MAIN_STUDIO_LABEL {
        return WebviewSurface::MainStudio;
    }
    if label == SPLASH_LABEL {
        return WebviewSurface::Splash;
    }
    if let Some(digest) = label.strip_prefix(USER_BROWSER_LABEL_PREFIX) {
        if is_lowercase_hex(digest, WORKSPACE_DIGEST_LEN) {
            return WebviewSurface::UserBrowser {
                workspace_digest: digest.to_string(),
            };
        }
        // A label that opens with the child prefix but does not carry a
        // well-formed digest is NOT promoted to anything: it is unrecognised,
        // which denies just as hard as a child would.
        return WebviewSurface::Unrecognized;
    }
    WebviewSurface::Unrecognized
}

/// The label the shell must assign to the user-browser child of one workspace.
/// Agent A's window code is the only caller; keeping the constructor here means
/// the label and the classifier can never disagree.
pub fn user_browser_label(workspace_digest: &str) -> Option<String> {
    if !is_lowercase_hex(workspace_digest, WORKSPACE_DIGEST_LEN) {
        return None;
    }
    Some(format!("{USER_BROWSER_LABEL_PREFIX}{workspace_digest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_the_three_real_surfaces() {
        assert_eq!(classify_webview_label("main-studio"), WebviewSurface::MainStudio);
        assert_eq!(classify_webview_label("splash"), WebviewSurface::Splash);
        assert_eq!(
            classify_webview_label("user-browser-0123456789abcdef"),
            WebviewSurface::UserBrowser {
                workspace_digest: "0123456789abcdef".to_string()
            }
        );
    }

    #[test]
    fn near_miss_labels_are_unrecognized() {
        for label in [
            "",
            " main-studio",
            "main-studio ",
            "MAIN-STUDIO",
            "Main-Studio",
            "main-studio\u{0}",
            "main-studio2",
            "user-browser-",
            "user-browser-0123456789ABCDEF",
            "user-browser-0123456789abcde",
            "user-browser-0123456789abcdef0",
            "user-browser-zzzzzzzzzzzzzzzz",
            "devtools",
            "splash ",
        ] {
            assert_eq!(
                classify_webview_label(label),
                WebviewSurface::Unrecognized,
                "expected {label:?} to be unrecognized"
            );
        }
    }

    #[test]
    fn label_constructor_round_trips_and_refuses_bad_digests() {
        let label = user_browser_label("0123456789abcdef").expect("valid digest");
        assert_eq!(
            classify_webview_label(&label),
            WebviewSurface::UserBrowser {
                workspace_digest: "0123456789abcdef".to_string()
            }
        );
        assert_eq!(user_browser_label("0123456789ABCDEF"), None);
        assert_eq!(user_browser_label("short"), None);
    }
}
