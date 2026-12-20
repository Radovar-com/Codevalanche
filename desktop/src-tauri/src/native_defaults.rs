//! The native owners this build turns on.
//!
//! Every lot ships behind its own flag, and a release build's seal
//! (`release_seal`) removes every product variable before anything reads it,
//! so in a release these values are the product's decision, not the
//! environment's. A debug build keeps any value a developer already set,
//! including "0" to turn a domain off while comparing.
//!
//! A row whose live owner is absent still builds nothing; the native-only
//! ingress refuses unavailable owners, so a flag never invents a host.

/// The flags this build enables, in the order the owners depend on them.
pub const ENABLED: &[&str] = &[
    // Astra 131: the shell answers HTTP itself and serves the static Studio.
    "CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS",
    "CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES",
    // FN-1 Projects (relays until its host factory is composed).
    "CODEVALANCHE_DESKTOP_RUST_PROJECTS",
    // FN-2 AI connections.
    "CODEVALANCHE_DESKTOP_RUST_AI_CONNECTIONS",
    // FN-4 conversations, import, archive and voice.
    "CODEVALANCHE_NATIVE_ROUTES_FN4",
    // FN-6 GitHub, preview and publishing.
    "CODEVALANCHE_DESKTOP_RUST_WORKSPACE_WEB_ROUTES",
    // FN-7 settings, updates and the account host.
    "CODEVALANCHE_DESKTOP_FN7_NATIVE",
    // FN-7's terminal gateway and the disk-cleanup owner (schedule + route).
    "CODEVALANCHE_DESKTOP_FN7_TERMINAL_NATIVE",
    "CODEVALANCHE_DESKTOP_NATIVE_DISK_CLEANUP",
    // Routes whose domain was already Rust and only Node's adapter reached.
    "CODEVALANCHE_DESKTOP_NATIVE_RUST_DOMAINS",
    // FN-8: in a payload without Node, the shell publishes the live state
    // (health, feature-flags, release-history, Profile, AI usage, models).
    "CODEVALANCHE_DESKTOP_NATIVE_LIVE_STATE",
    // FN-8: the Studio's interactive signal, answered only without Node.
    "CODEVALANCHE_DESKTOP_FN8_NODELESS_ROUTES",
    // L9: FN-3's agent runtime (and FN-1 Projects and FN-7 automations, which
    // compose over its owners) runs natively.
    "CODEVALANCHE_DESKTOP_RUST_AGENT_RUNTIME",
    // L9: Missions v2 (Projects rebuilt simply), over FN-3's runtime.
    "CODEVALANCHE_DESKTOP_RUST_MISSIONS_V2",
    // Owner, 8 Nov 2026: the Android emulator pane (the Simulator), its quit
    // door and the agents' `android_device` tool.
    "CODEVALANCHE_DESKTOP_NATIVE_ANDROID_DEVICE",
];

/// Owners this build leaves off: the Web remote (phone link, excluded from
/// the public build by LISTA-FINALA part 5). Without Node its route answers
/// as Node does with the feature off (`native_route_excluded`). A developer
/// can still set the flag to "1" in a debug build.
pub const HELD: &[&str] = &[
    // L7d: the Web remote (phone link) owner.
    "CODEVALANCHE_DESKTOP_NATIVE_WEB_REMOTE",
];

/// The variables `apply` sets, given what the environment already holds.
pub fn plan(present: impl Fn(&str) -> bool) -> Vec<&'static str> {
    ENABLED.iter().copied().filter(|name| !present(name)).collect()
}

/// Called once, right after the release seal, before any thread starts.
pub fn apply() -> Vec<&'static str> {
    let set = plan(|name| std::env::var_os(name).is_some());
    for name in &set {
        std::env::set_var(name, "1");
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_enabled_flag_is_set_unless_already_present() {
        assert_eq!(plan(|_| false), ENABLED.to_vec());
        let kept = plan(|name| name == "CODEVALANCHE_NATIVE_ROUTES_FN4");
        assert!(!kept.contains(&"CODEVALANCHE_NATIVE_ROUTES_FN4"));
        assert_eq!(kept.len(), ENABLED.len() - 1);
    }

    #[test]
    fn native_defaults_never_reenable_retired_node_demand() {
        assert!(plan(|_| false).iter().all(|name| !name.ends_with("NODE_ON_DEMAND")));
    }

    #[test]
    fn the_table_names_the_flags_the_lots_read() {
        for flag in [
            crate::proxy::http_ingress::FLAG,
            crate::proxy::http_ingress::NATIVE_ROUTES_FLAG,
            crate::native_route_extensions::ai_connections::FLAG,
            codevalanche_workspace_web::ingress::ROUTES_FLAG,
            crate::native_live_state::FLAG,
        ] {
            assert!(ENABLED.contains(&flag), "{flag}");
        }
        assert!(ENABLED.contains(&crate::native_route_extensions::agents::FLAG));
        assert!(ENABLED.contains(&crate::native_route_extensions::android_device::FLAG), "the Simulator ships on");
        for row in crate::native_route_extensions::REGISTERED {
            assert!(ENABLED.contains(&row.flag) != HELD.contains(&row.flag), "{}", row.flag);
        }
    }
}
