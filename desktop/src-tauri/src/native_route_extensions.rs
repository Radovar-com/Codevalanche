//! The routes later lots answer in the shell, behind the native ingress
//! (`proxy::http_ingress`). A lot adds one row here, under its own
//! default-off flag, and keeps its adapter beside this file; it never edits
//! `proxy/*`. Dispatch consults these rows after the built-in routes, admits
//! the session first, and relays to Node on every refusal. See
//! `proxy::http_ingress::extensions` for the contract a row's handler keeps.
use crate::proxy::http_ingress::extensions::Registration;
#[path = "fn6_native_routes.rs"]
pub mod workspace_web;

#[path = "native_fn4_routes.rs"]
mod fn4;
const FN4: &[Registration] = &[Registration {
    name: "fn4",
    flag: "CODEVALANCHE_NATIVE_ROUTES_FN4",
    build: fn4::build,
}];

#[path = "native_ai_connections.rs"]
pub mod ai_connections;
#[path = "native_connections_runtime.rs"]
pub mod connections_runtime;
const FN2: &[Registration] = &[
    Registration {
        name: "ai_connections",
        flag: ai_connections::FLAG,
        build: ai_connections::build,
    },
    // L7c: the shell-private publication door, in a payload without Node.
    Registration {
        name: "connections_runtime",
        flag: connections_runtime::FLAG,
        build: connections_runtime::build,
    },
];

const FN7: &[Registration] = &[
    Registration {
        name: "fn7",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::native_route_fn7::build,
    },
    // FN-7 auth: three admissions (pre-session sign-in steps, the session
    // projection, sign-out under the revocation fence), one authority.
    Registration {
        name: "fn7_auth_entry",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::fn7_auth::routes::build_entry,
    },
    // Browser sign-in: start, callback and the callback's registered alias.
    Registration {
        name: "fn7_auth_web",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::fn7_auth::routes::build_web,
    },
    Registration {
        name: "fn7_auth_session",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::fn7_auth::routes::build_session,
    },
    Registration {
        name: "fn7_auth_logout",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::fn7_auth::routes::build_sign_out,
    },
    // The signed-in account's overview, actions, events and feedback, over the
    // custody the shell holds.
    Registration {
        name: "fn7_accounts",
        flag: "CODEVALANCHE_DESKTOP_FN7_NATIVE",
        build: crate::fn7_auth::accounts::build,
    },
];

// L7d: the Web remote owner's route (off in the public build).
#[path = "native_route_web_remote.rs"]
pub mod web_remote;
const WEB_REMOTE: &[Registration] = &[Registration {
    name: "fn7_web_remote",
    flag: web_remote::FLAG,
    build: web_remote::build,
}];

// L7d: the Android emulator pane and its quit door.
#[path = "native_route_android_device.rs"]
pub mod android_device;
const ANDROID: &[Registration] = &[
    Registration {
        name: "android_device",
        flag: android_device::FLAG,
        build: android_device::build_device,
    },
    Registration {
        name: "android_shutdown",
        flag: android_device::FLAG,
        build: android_device::build_shutdown,
    },
];

// FN-8 (L9): the features this build leaves out, answered without Node as
// Node answers with them off. After the held owners' rows, so a developer
// who turns one on gets that owner.
#[path = "native_route_excluded.rs"]
pub mod excluded;
const EXCLUDED: &[Registration] = &[
    Registration {
        name: "excluded_web_remote",
        flag: fn8::FLAG,
        build: excluded::build_web_remote,
    },
    Registration {
        name: "excluded_panes",
        flag: fn8::FLAG,
        build: excluded::build_panes,
    },
    Registration {
        name: "excluded_android_shutdown",
        flag: fn8::FLAG,
        build: excluded::build_android_shutdown,
    },
    Registration {
        name: "excluded_accounts_admin",
        flag: fn8::FLAG,
        build: excluded::build_accounts_admin,
    },
];

// FN-7's host rows outside the domain router: Node's terminal gateway and the
// disk-cleanup route of the process's one cleanup owner.
#[path = "native_route_terminal.rs"]
pub mod terminal;
#[path = "native_route_disk_cleanup.rs"]
pub mod disk_cleanup;
const FN7_HOST: &[Registration] = &[
    Registration {
        name: "fn7_terminal",
        flag: terminal::FLAG,
        build: terminal::build,
    },
    Registration {
        name: "fn7_disk_cleanup",
        flag: crate::fn7_host::cleanup::FLAG,
        build: disk_cleanup::build,
    },
];

// Routes whose domain already runs in Rust (terminal shells, diagnostic
// pack list, boot timeline, the app Studio UI state write, the archive list).
#[path = "native_route_rust_domains.rs"]
pub mod rust_domains;
const RUST_DOMAINS: &[Registration] = &[
    // Before `rust_domains`: it owns both methods of the diagnostic-pack path
    // (the first matching row owns every method of its path) and hands the GET
    // to the same reader.
    Registration {
        name: "diagnostic_pack",
        flag: rust_domains::FLAG,
        build: rust_domains::diagnostic_export::build,
    },
    Registration {
        name: "rust_domains",
        flag: rust_domains::FLAG,
        build: rust_domains::build,
    },
    Registration {
        name: "studio_ui_state_write",
        flag: rust_domains::FLAG,
        build: rust_domains::build_studio_write,
    },
    Registration {
        name: "archive_conversations",
        flag: rust_domains::FLAG,
        build: rust_domains::archive_conversations::build,
    },
];

// Settings > Storage and the low-disk warning (8 Nov 2026): what the app keeps
// on this computer, by category, and the free space on its drive. Read only.
#[path = "native_route_storage.rs"]
pub mod storage;
// n10 H2.5: Settings > Disk space, the three rows and the owner's "Delete".
#[path = "native_route_disk_space.rs"]
pub mod disk_space;
// PC resources (18 Dec 2026): the phone bridge's signed host-load read.
#[path = "native_route_host_load.rs"]
pub mod host_load;
const STORAGE: &[Registration] = &[
    Registration {
        name: "host_load",
        flag: host_load::FLAG,
        build: host_load::build,
    },
    Registration {
        name: "storage",
        flag: storage::FLAG,
        build: storage::build,
    },
    Registration {
        name: "disk_space",
        flag: disk_space::FLAG,
        build: disk_space::build,
    },
];

// Opt-in error reports (8 Nov 2026): the only way a report leaves the
// computer; the page may not reach the internet itself.
#[path = "native_route_error_reports.rs"]
pub mod error_reports;
const ERROR_REPORTS: &[Registration] = &[Registration {
    name: "error_reports",
    flag: error_reports::FLAG,
    build: error_reports::build,
}];

// What's new from codevalanche.com (25 Nov 2026): a text fix without a new
// build. Asked only while the What's new window is open; no credential.
#[path = "native_route_whats_new_online.rs"]
pub mod whats_new_online;
const WHATS_NEW_ONLINE: &[Registration] = &[Registration {
    name: "whats_new_online",
    flag: whats_new_online::FLAG,
    build: whats_new_online::build,
}];

// FN-8: routes the shell answers only in a payload without Node. Before
// RUST_DOMAINS: it owns the boot-timeline path and hands the GET to it.
#[path = "native_route_fn8.rs"]
pub mod fn8;
const FN8: &[Registration] = &[Registration {
    name: "fn8_nodeless",
    flag: fn8::FLAG,
    build: fn8::build,
}];

#[path = "native_route_extensions/missions.rs"]
pub mod missions;
/// Missions v2 answers the Projects mode routes before FN-1's workspace rows.
const MISSIONS: &[Registration] = &[Registration {
    name: "missions_v2",
    flag: missions::FLAG,
    build: missions::build,
}];

#[path = "native_route_extensions/projects.rs"]
pub mod projects;
const FN1: &[Registration] = &[Registration {
    name: "projects",
    flag: "CODEVALANCHE_DESKTOP_RUST_PROJECTS",
    build: projects::build,
}];

#[path = "native_route_extensions/agents.rs"]
pub mod agents;
#[path = "native_route_extensions/artifacts.rs"]
pub mod artifacts;
const FN3: &[Registration] = &[
    Registration {
        name: "agents",
        flag: agents::FLAG,
        build: agents::build,
    },
    // L9: the Studio's artifacts panel.
    Registration {
        name: "artifacts",
        flag: artifacts::FLAG,
        build: artifacts::build,
    },
];

// L5c: the ACP registry catalog (providers/acp/registry), under FN-3's flag.
#[path = "native_route_extensions/acp_registry.rs"]
pub mod acp_registry;
const L5C: &[Registration] = &[Registration {
    name: "acp_registry",
    flag: acp_registry::FLAG,
    build: acp_registry::build,
}];

// L5d: the ACP connections route (setup, install, sign-in), under FN-3's flag,
// on the person's own npm / npx / uv.
#[path = "native_route_extensions/acp_connections.rs"]
pub mod acp_connections;
const L5D: &[Registration] = &[Registration {
    name: "acp_connections",
    flag: acp_connections::FLAG,
    build: acp_connections::build,
}];

/// Every lot's rows, in this order: each lot keeps its own list and adds it
/// to `PARTS`.
const PARTS: &[&[Registration]] = &[workspace_web::REGISTERED, FN4, FN2, FN7, WEB_REMOTE, ANDROID, EXCLUDED, FN7_HOST, MISSIONS, FN1, FN3, L5C, L5D, FN8, RUST_DOMAINS, STORAGE, ERROR_REPORTS, WHATS_NEW_ONLINE];
pub const REGISTERED: &[Registration] = &joined::<{ count(PARTS) }>(PARTS);

const fn count(parts: &[&[Registration]]) -> usize {
    let (mut total, mut part) = (0, 0);
    while part < parts.len() {
        total += parts[part].len();
        part += 1;
    }
    total
}

fn unused(_: &std::collections::HashMap<&str, &str>) -> Option<std::sync::Arc<dyn crate::proxy::http_ingress::extensions::ExtensionHandler>> {
    None
}

const fn joined<const N: usize>(parts: &[&[Registration]]) -> [Registration; N] {
    const EMPTY: Registration = Registration { name: "", flag: "", build: unused };
    let mut rows = [EMPTY; N];
    let (mut at, mut part) = (0, 0);
    while part < parts.len() {
        let mut row = 0;
        while row < parts[part].len() {
            let source = &parts[part][row];
            rows[at] = Registration { name: source.name, flag: source.flag, build: source.build };
            at += 1;
            row += 1;
        }
        part += 1;
    }
    rows
}
pub use fn4::ForeignOwners as Fn4ForeignOwners;
#[cfg(test)]
pub(crate) use fn4::{missing_with as fn4_missing_with, owner_relay as fn4_owner_relay};
/// Startup composition binds FN-4's foreign owners before the ingress exists.
pub fn bind_fn4_foreign_owners(owners: Fn4ForeignOwners) -> Result<(), &'static str> {
    fn4::bind_foreign_owners(owners)
}
pub fn mark_studio_interactive() {
    fn4::mark_interactive();
}
pub fn sweep_fn4_voice_idle(
    profile: &std::path::Path,
    idle_ms: i64,
) -> Result<Vec<&'static str>, String> {
    fn4::sweep_idle(profile, idle_ms)
}
pub fn studio_interactivity_signal() -> std::sync::Arc<std::sync::atomic::AtomicBool> {
    fn4::interactive_signal()
}
pub fn schedule_fn4_at_boot(
    values: &std::collections::BTreeMap<String, String>,
    cookie: Option<&str>,
) -> Result<bool, String> {
    fn4::schedule_boot(values, cookie)
}
pub fn fn4_boot_available(
    values: &std::collections::BTreeMap<String, String>,
    cookie: Option<&str>,
    ingress: Option<&str>,
    native: Option<&str>,
    _standalone: Option<&std::path::Path>,
) -> bool {
    if values
        .get("CODEVALANCHE_NATIVE_ROUTES_FN4")
        .map(String::as_str)
        != Some("1")
    {
        return false;
    }
    let Some(cookie) = cookie else { return false };
    if crate::proxy::http_ingress::HttpIngress::from_values(ingress, values).is_none()
        || !crate::proxy::http_ingress::enabled(native)
    {
        return false;
    }
    let refs = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    // Ș5, 28 Nov 2026: only the fn4 row (see `builds_row`).
    if !builds_row(REGISTERED, "fn4", &refs) {
        return false;
    }
    let session = crate::proxy::http_ingress::session::SessionConfig::from_values(&refs);
    matches!(
        crate::proxy::http_ingress::session::admit(
            &session,
            cookie,
            crate::proxy::cookies::now_ms()
        ),
        crate::proxy::http_ingress::session::Admission::Admit(_)
    )
}

/// Whether the row `name` would answer, building only that row. Building the
/// whole table to ask this built every row (FN-7's ports, Projects…) a second
/// time before the real ingress did: 1.2 s of a cold start on a real profile.
fn builds_row(
    registered: &[Registration],
    name: &str,
    environment: &std::collections::HashMap<&str, &str>,
) -> bool {
    registered
        .iter()
        .filter(|row| row.name == name)
        .filter(|row| crate::proxy::http_ingress::enabled(environment.get(row.flag).copied()))
        .any(|row| (row.build)(environment).is_some())
}

#[cfg(test)]
#[path = "native_route_extensions_row_tests.rs"]
mod row_tests;
