//! Per-workspace persistent-store isolation for the user browser.
//!
//! The Electron product gave every workspace its own persistent partition
//! (`user-browser-sessions.cjs`, deleted with the shell), so cookies and
//! storage from browsing done inside one client project can never leak into
//! another. This module is the WKWebView half of the same guarantee, plus the
//! refusal that keeps it honest.
//!
//! # The silent fallback this module exists to stop
//!
//! `wry 0.55.1` decides the website data store like this
//! (`wry-0.55.1/src/wkwebview/mod.rs:220-243`):
//!
//! ```text
//! let custom_data_store_available = os_major_version >= 14;      // macOS 14+
//! let data_store = match (attributes.incognito, custom_data_store_available, pl_attrs.data_store_identifier) {
//!   (true, _, _)              => WKWebsiteDataStore::nonPersistentDataStore(mtm),
//!   (false, true, Some(id))   => WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(id), mtm),
//!   _                         => WKWebsiteDataStore::defaultDataStore(mtm),   // <-- SILENT
//! };
//! ```
//!
//! On macOS 13 and older the identifier is ACCEPTED and IGNORED: every
//! workspace lands in the one default store, and nothing reports it. Apple has
//! also deprecated the old escape hatch — multiple `WKProcessPool` instances no
//! longer isolate anything — so there is no substitute below macOS 14.
//!
//! Codevalanche therefore probes the OS itself and REFUSES to open a user
//! browser below the minimum, rather than opening an unisolated one. `Result`
//! is the return type on purpose: a caller cannot ignore the refusal the way it
//! could ignore a boolean.

use sha2::{Digest, Sha256};

/// The macOS release that introduced `WKWebsiteDataStore(forIdentifier:)`.
/// This is Apple's number, not a Codevalanche policy choice.
pub const MACOS_NAMED_DATA_STORE_MINIMUM_MAJOR: u32 = 14;

/// Codevalanche's minimum supported macOS major version.
///
/// OWNER DECISION, confirmed 2026-08-30 (fleet mandate
/// `docs/superpowers/plans/2026-08-30-claude-fleet-tauri-v1-mandate.md`,
/// commit `1aa6914a1`): macOS 14 is the minimum, the named-`data_store_identifier`
/// path is the sole persistent-store isolation implementation, and anything
/// below it refuses rather than degrading to the shared default store.
///
/// Kept as its own constant rather than folded into
/// `MACOS_NAMED_DATA_STORE_MINIMUM_MAJOR`: the two numbers answer different
/// questions (what Apple supports vs. what this product ships), and
/// `plan_isolation` takes the maximum, so lowering the product minimum later
/// cannot silently re-enable the unisolated default store.
pub const CODEVALANCHE_MACOS_MINIMUM_MAJOR: u32 = 14;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct MacOsVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl MacOsVersion {
    pub const fn new(major: u32, minor: u32, patch: u32) -> MacOsVersion {
        MacOsVersion {
            major,
            minor,
            patch,
        }
    }
}

impl std::fmt::Display for MacOsVersion {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// What the shell is allowed to do on this OS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IsolationPlan {
    /// Named persistent `WKWebsiteDataStore`s, one identifier per workspace.
    NamedPersistentStores,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IsolationRefusal {
    /// The OS cannot give a named persistent store, so the user browser does
    /// not open. Never degrade to the default store.
    MacOsBelowMinimum {
        found: MacOsVersion,
        minimum: u32,
    },
}

impl IsolationRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            IsolationRefusal::MacOsBelowMinimum { .. } => {
                "user_browser_isolation_unsupported_macos"
            }
        }
    }
}

/// The isolation decision for one macOS version. Pure, so the whole table is
/// unit-tested on a Windows host; the only macOS-specific part is reading the
/// version, which `crate::macos::website_data_store` does.
pub fn plan_isolation(version: MacOsVersion) -> Result<IsolationPlan, IsolationRefusal> {
    let minimum = CODEVALANCHE_MACOS_MINIMUM_MAJOR.max(MACOS_NAMED_DATA_STORE_MINIMUM_MAJOR);
    if version.major < minimum {
        return Err(IsolationRefusal::MacOsBelowMinimum {
            found: version,
            minimum,
        });
    }
    Ok(IsolationPlan::NamedPersistentStores)
}

/// Maximum workspace id length, matching
/// `CODEVALANCHE_DESKTOP_USER_BROWSER_WORKSPACE_ID_PATTERN` in the Electron
/// `user-browser-sessions.cjs` (deleted with the shell).
pub const WORKSPACE_ID_MAX_LEN: usize = 160;

/// The Electron partition prefix, reproduced exactly.
/// `CODEVALANCHE_DESKTOP_USER_BROWSER_PARTITION_PREFIX` in the Electron
/// `session-permission-policy.cjs` (deleted with the shell).
pub const ELECTRON_USER_BROWSER_PARTITION_PREFIX: &str = "persist:codevalanche-browser-";

/// JavaScript's `String.prototype.trim` whitespace set.
///
/// The Electron derivation trims the workspace id BEFORE validating and
/// hashing it, so the Rust port has to trim the same characters or the two
/// engines derive different identities for the same workspace. Rust's
/// `char::is_whitespace` is the Unicode `White_Space` property, which is not
/// that set: it omits U+FEFF (which JS trims) and includes U+0085 (which JS
/// does not). Both divergences are covered by `js_trim_matches_ecmascript`.
///
/// ECMAScript `TrimString` removes `WhiteSpace` (U+0009, U+000B, U+000C,
/// U+FEFF, and category Zs) and `LineTerminator` (U+000A, U+000D, U+2028,
/// U+2029).
fn is_js_trim_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_trim_whitespace)
}

/// The workspace ids this product derives an identity from. Same closed
/// character class and length bound as the Electron regex
/// `/^[a-zA-Z0-9_.:-]{1,160}$/`, applied to the trimmed value.
pub fn normalize_workspace_id(workspace_id: &str) -> Option<&str> {
    let trimmed = js_trim(workspace_id);
    if trimmed.is_empty() || trimmed.len() > WORKSPACE_ID_MAX_LEN {
        return None;
    }
    let accepted = trimmed.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-')
    });
    accepted.then_some(trimmed)
}

fn hex16(digest: &[u8]) -> String {
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The 16 lowercase hex characters that identify one workspace across every
/// surface: the Electron partition suffix, the Tauri webview label, and the
/// evidence in the downloads ledger.
///
/// This is `sha256(trimmedWorkspaceId)` truncated exactly as
/// `deriveCodevalancheDesktopUserBrowserPartition` truncates it. It is NOT
/// domain-separated, because it has to reproduce a digest the shipped Electron
/// product already computes.
pub fn workspace_label_digest(workspace_id: &str) -> Option<String> {
    let normalized = normalize_workspace_id(workspace_id)?;
    let digest = Sha256::digest(normalized.as_bytes());
    Some(hex16(&digest))
}

/// The Electron partition name for one workspace, byte-for-byte.
///
/// Kept here so a single test can prove the two engines agree, and so the
/// Electron authority can be deleted without losing the identity contract.
pub fn electron_partition_name(workspace_id: &str) -> Option<String> {
    let digest = workspace_label_digest(workspace_id)?;
    Some(format!("{ELECTRON_USER_BROWSER_PARTITION_PREFIX}{digest}"))
}

/// Domain separator for the website-data-store identifier. The `v1` is the
/// versioned half of the "one-way, versioned mapping" the cutover design
/// requires: bumping it rotates every workspace to a fresh store, which is the
/// only way to invalidate browser state without touching user data.
const DATA_STORE_DOMAIN_V1: &str = "codevalanche/wk-website-data-store/v1\n";

/// The reserved label for Studio's own store. Domain-separated from every
/// workspace so no workspace id can ever collide with it.
const STUDIO_DATA_STORE_LABEL: &str = "\u{1}studio";

fn data_store_uuid(label: &str) -> [u8; 16] {
    let mut hasher = Sha256::new();
    hasher.update(DATA_STORE_DOMAIN_V1.as_bytes());
    hasher.update(label.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // RFC 9562 version 8 ("custom") and the RFC 4122 variant. NSUUID accepts
    // arbitrary bytes, but a well-formed v8 says out loud that this identifier
    // was derived rather than randomly generated, and it can never collide with
    // a v4 identifier some other component minted.
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    bytes
}

/// The `data_store_identifier` for one workspace's user-browser webview, for
/// `tauri::webview::WebviewBuilder::data_store_identifier` (tauri 2.11.5,
/// `src/webview/mod.rs:1088`).
///
/// The mapping is one-way: the identifier reveals nothing about the workspace
/// id, and the domain separator means it is not the same value as the Electron
/// partition digest even though both start from the same workspace id.
pub fn workspace_data_store_identifier(workspace_id: &str) -> Option<[u8; 16]> {
    let normalized = normalize_workspace_id(workspace_id)?;
    Some(data_store_uuid(normalized))
}

/// The identifier of the main Studio store. Distinct from every workspace
/// store, and stable for the lifetime of the Codevalanche profile.
pub fn studio_data_store_identifier() -> [u8; 16] {
    data_store_uuid(STUDIO_DATA_STORE_LABEL)
}

/// Canonical 8-4-4-4-12 spelling, for logs and for `NSUUID(uuidString:)`.
pub fn format_uuid(bytes: &[u8; 16]) -> String {
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_every_macos_below_the_minimum() {
        for major in 10..14u32 {
            let version = MacOsVersion::new(major, 7, 1);
            assert_eq!(
                plan_isolation(version),
                Err(IsolationRefusal::MacOsBelowMinimum {
                    found: version,
                    minimum: 14
                }),
                "macOS {major} must refuse"
            );
        }
    }

    #[test]
    fn admits_the_minimum_and_everything_above() {
        for major in 14..=20u32 {
            assert_eq!(
                plan_isolation(MacOsVersion::new(major, 0, 0)),
                Ok(IsolationPlan::NamedPersistentStores)
            );
        }
    }

    #[test]
    fn js_trim_matches_ecmascript() {
        // U+FEFF: JS trims it, Rust's char::is_whitespace does not. Without the
        // custom trim, "\u{feff}ws-1" would be rejected here and accepted by
        // the shipped Electron product.
        assert_eq!(normalize_workspace_id("\u{feff}ws-1\u{feff}"), Some("ws-1"));
        // U+0085 (NEL): Rust's char::is_whitespace trims it, JS does not, so
        // the id keeps a character outside the class and is refused.
        assert_eq!(normalize_workspace_id("\u{85}ws-1"), None);
        assert_eq!(normalize_workspace_id("  ws-1\t\n"), Some("ws-1"));
    }

    #[test]
    fn workspace_id_class_matches_the_electron_regex() {
        assert_eq!(normalize_workspace_id("Ws_1.2:3-4"), Some("Ws_1.2:3-4"));
        assert_eq!(normalize_workspace_id(""), None);
        assert_eq!(normalize_workspace_id("   "), None);
        assert_eq!(normalize_workspace_id("ws/1"), None);
        assert_eq!(normalize_workspace_id("ws 1"), None);
        assert_eq!(normalize_workspace_id("ws\u{0}1"), None);
        assert_eq!(normalize_workspace_id("wörkspace"), None);
        assert_eq!(normalize_workspace_id(&"a".repeat(160)).map(str::len), Some(160));
        assert_eq!(normalize_workspace_id(&"a".repeat(161)), None);
    }

    #[test]
    fn electron_partition_shape_is_exact() {
        let partition = electron_partition_name("workspace-1").expect("valid");
        assert!(partition.starts_with(ELECTRON_USER_BROWSER_PARTITION_PREFIX));
        let suffix = &partition[ELECTRON_USER_BROWSER_PARTITION_PREFIX.len()..];
        assert_eq!(suffix.len(), 16);
        assert!(suffix.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        // The pattern the Electron permission policy admits.
        assert_eq!(partition.len(), ELECTRON_USER_BROWSER_PARTITION_PREFIX.len() + 16);
    }

    #[test]
    fn label_digest_and_partition_suffix_are_the_same_value() {
        let digest = workspace_label_digest("workspace-1").expect("valid");
        let partition = electron_partition_name("workspace-1").expect("valid");
        assert!(partition.ends_with(&digest));
    }

    #[test]
    fn identifiers_are_stable_distinct_and_domain_separated() {
        let a = workspace_data_store_identifier("workspace-a").expect("valid");
        let b = workspace_data_store_identifier("workspace-b").expect("valid");
        assert_eq!(a, workspace_data_store_identifier("  workspace-a  ").expect("valid"));
        assert_ne!(a, b);
        let studio = studio_data_store_identifier();
        assert_ne!(studio, a);
        assert_ne!(studio, b);
        assert_eq!(studio, studio_data_store_identifier());
        // The store identifier must not be the label digest in disguise.
        let digest = workspace_label_digest("workspace-a").expect("valid");
        assert_ne!(format_uuid(&a).replace('-', "")[..16], digest);
    }

    #[test]
    fn identifiers_are_well_formed_uuid_v8() {
        for id in [
            workspace_data_store_identifier("workspace-a").expect("valid"),
            studio_data_store_identifier(),
        ] {
            assert_eq!(id[6] >> 4, 0x8, "version nibble");
            assert_eq!(id[8] >> 6, 0b10, "variant bits");
            let formatted = format_uuid(&id);
            assert_eq!(formatted.len(), 36);
            assert_eq!(formatted.as_bytes()[14], b'8');
        }
    }

    #[test]
    fn an_invalid_workspace_id_yields_no_identity_at_all() {
        for bad in ["", "  ", "ws/1", "ws 1", &"a".repeat(161)] {
            assert_eq!(workspace_label_digest(bad), None);
            assert_eq!(electron_partition_name(bad), None);
            assert_eq!(workspace_data_store_identifier(bad), None);
        }
    }
}
