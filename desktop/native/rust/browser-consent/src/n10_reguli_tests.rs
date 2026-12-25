//! n10 poarta finală (integrator, 15 Nov 2026): Maintainer's rule "the browser
//! needs no approval" (REGULI-MAINTAINER-ACOPERIRE row 16). The module carries the
//! integrator's `n10_reguli_` prefix and the test the `n10_maintainer_rules_` one.

use serde_json::json;

use crate::{normalize_browser_settings, resolve_site_consent};

/// Rule: an agent opens any website in the built-in browser with no
/// approval, as the CLIs browse on their own. Out of the box (no settings
/// file, or one from an older build that never chose) every site is
/// Allow. Only the owner's own explicit choice (Block, or Ask, or a
/// remembered Block for one site) changes that: an optional setting.
#[test]
fn n10_maintainer_rules_the_browser_needs_no_approval() {
    for (why, settings) in [
        ("no settings at all", json!({})),
        ("no browser block", json!(null)),
        ("an older build's file, its Allow kept", json!({"agentControlEnabled": true, "openWebsites": "allow"})),
        ("an older build that never chose", json!({"agentControlEnabled": true})),
    ] {
        assert_eq!(normalize_browser_settings(&settings)["openWebsites"], "allow", "{why}");
        for site in ["https://example.com", "https://docs.rs/serde", "http://localhost:3000"] {
            assert_eq!(resolve_site_consent(&settings, "openWebsites", Some(site)), "allow", "{why}: {site}");
        }
    }
    // The owner's own choices stay theirs.
    assert_eq!(resolve_site_consent(&json!({"openWebsites": "block"}), "openWebsites", Some("https://example.com")), "block");
    assert_eq!(resolve_site_consent(&json!({"openWebsites": "ask"}), "openWebsites", Some("https://example.com")), "ask");
    let one_blocked = json!({"siteOverrides": [{"origin": "https://bad.example", "openWebsites": "block"}]});
    assert_eq!(resolve_site_consent(&one_blocked, "openWebsites", Some("https://bad.example")), "block");
    assert_eq!(resolve_site_consent(&one_blocked, "openWebsites", Some("https://example.com")), "allow");
}

/// Only a choice that was never made is Allow. A saved value that is none of
/// the three is damage, and the damaged choice may have been Ask or Block.
#[test]
fn an_unknown_websites_choice_asks() {
    for raw in [
        r#"{"openWebsites":"BLOCK"}"#,
        r#"{"openWebsites":null}"#,
        r#"{"openWebsites":true}"#,
        r#"{"openWebsites":"\ud800"}"#,
        "[]",
        "7",
        "{",
    ] {
        let settings = crate::normalize_browser_settings_json(raw);
        assert_eq!(resolve_site_consent(&settings, "openWebsites", Some("https://example.com")), "ask", "{raw}");
        assert_eq!(settings["downloads"], "block", "{raw}");
    }
    for raw in ["null", "{}", r#"{"openWebsites":"allow"}"#] {
        assert_eq!(crate::normalize_browser_settings_json(raw)["openWebsites"], "allow", "{raw}");
    }
}
