use crate::Request;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Domain {
    Automations,
    Sandbox,
    ComputerUse,
    FeatureFlags,
    LocalServers,
    Settings,
    Terminal,
    TerminalCommand,
    Updates,
    Accounts,
    Adoption,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Owner {
    Native(Domain),
    Authentication,
    AccountsService,
}
#[derive(Clone, Copy, Debug)]
pub struct Route {
    pub path: &'static str,
    pub methods: &'static str,
    pub owner: Owner,
}
macro_rules! native {
    ($path:literal,$methods:literal,$domain:ident) => {
        Route {
            path: $path,
            methods: $methods,
            owner: Owner::Native(Domain::$domain),
        }
    };
}
macro_rules! auth {
    ($path:literal,$methods:literal) => {
        Route {
            path: $path,
            methods: $methods,
            owner: Owner::Authentication,
        }
    };
}
pub const ROUTES: &[Route] = &[
    native!(
        "/api/codevalanche-desktop/automations",
        "GET, POST",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/[automationId]",
        "PATCH, DELETE",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/[automationId]/cancel",
        "POST",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/[automationId]/retry",
        "POST",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/[automationId]/run",
        "POST",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/runs",
        "GET",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/automations/tick",
        "GET, POST",
        Automations
    ),
    native!(
        "/api/codevalanche-desktop/codex/windows-sandbox",
        "GET, POST",
        Sandbox
    ),
    native!(
        "/api/codevalanche-desktop/computer-use",
        "POST",
        ComputerUse
    ),
    native!(
        "/api/codevalanche-desktop/feature-flags",
        "GET, PUT",
        FeatureFlags
    ),
    native!(
        "/api/codevalanche-desktop/local-servers",
        "GET",
        LocalServers
    ),
    native!(
        "/api/codevalanche-desktop/settings",
        "GET, PUT, POST",
        Settings
    ),
    native!("/api/codevalanche-desktop/terminal", "GET, POST", Terminal),
    native!(
        "/api/codevalanche-desktop/terminal-command",
        "GET, POST",
        TerminalCommand
    ),
    native!(
        "/api/codevalanche-desktop/terminal/[...segments]",
        "GET, POST",
        Terminal
    ),
    native!(
        "/api/codevalanche-desktop/update/download",
        "GET, POST",
        Updates
    ),
    native!("/api/codevalanche-desktop/update/idle", "GET", Updates),
    native!("/api/codevalanche-desktop/update/status", "GET", Updates),
    native!("/api/codevalanche/accounts", "GET, POST, OPTIONS", Accounts),
    Route {
        path: "/api/codevalanche/accounts/admin",
        methods: "GET, POST, OPTIONS",
        owner: Owner::AccountsService,
    },
    native!("/api/codevalanche/accounts/adoption", "GET, POST", Adoption),
    native!(
        "/api/codevalanche/accounts/events",
        "POST, OPTIONS",
        Accounts
    ),
    native!(
        "/api/codevalanche/accounts/feedback",
        "POST, OPTIONS",
        Accounts
    ),
    auth!("/api/codevalanche/auth/desktop/oidc", "POST"),
    auth!("/api/codevalanche/auth/dev-signin", "GET"),
    auth!("/api/codevalanche/auth/logout", "POST"),
    auth!("/api/codevalanche/auth/oidc/admit", "POST"),
    auth!("/api/codevalanche/auth/oidc/session", "POST"),
    auth!("/api/codevalanche/auth/session", "GET"),
    auth!("/api/codevalanche/auth/web/callback", "GET"),
    auth!("/api/codevalanche/auth/web/capabilities", "GET"),
    auth!("/api/codevalanche/auth/web/start", "GET"),
];
fn matches(pattern: &str, path: &str) -> bool {
    let mut actual = path.split('/');
    for expected in pattern.split('/') {
        if expected == "[...segments]" {
            return actual.next().is_some_and(|segment| !segment.is_empty());
        }
        let Some(segment) = actual.next() else {
            return false;
        };
        if expected == "[automationId]" {
            if segment.is_empty() {
                return false;
            }
        } else if segment != expected {
            return false;
        }
    }
    actual.next().is_none()
}
pub fn resolve(path: &str) -> Option<&'static Route> {
    ROUTES
        .iter()
        .filter(|route| matches(route.path, path))
        .max_by_key(|route| {
            route
                .path
                .split('/')
                .filter(|part| !part.starts_with('['))
                .map(str::len)
                .sum::<usize>()
        })
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Tenant(&'static str),
    Account,
    OptionalAccount,
    LaunchToken,
    NativePrivate,
}
pub fn required_access(request: &Request) -> Option<Access> {
    let route = resolve(&request.path)?;
    let Owner::Native(domain) = route.owner else {
        return None;
    };
    let read = request.method == "GET";
    Some(match domain {
        Domain::Automations => Access::Tenant("agent.run"),
        Domain::ComputerUse => {
            if request.method == "POST"
                && serde_json::from_str::<serde_json::Value>(&request.body)
                    .ok()
                    .is_some_and(|body| body["action"] == "stop")
            {
                Access::LaunchToken
            } else {
                Access::Tenant("tool.invoke")
            }
        }
        Domain::Terminal => Access::LaunchToken,
        Domain::LocalServers => Access::Tenant("workspace.read"),
        Domain::Adoption => Access::Tenant(if read {
            "workspace.read"
        } else {
            "workspace.edit"
        }),
        Domain::Accounts => {
            if request.path == "/api/codevalanche/accounts" {
                Access::Account
            } else {
                Access::OptionalAccount
            }
        }
        Domain::Updates if request.path.ends_with("/idle") => Access::NativePrivate,
        Domain::Updates if request.path.ends_with("/status") => Access::Tenant("workspace.read"),
        _ => Access::Tenant(if read {
            "desktop.settings_read"
        } else {
            "desktop.settings_write"
        }),
    })
}
