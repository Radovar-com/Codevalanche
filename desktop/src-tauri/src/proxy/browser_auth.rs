//! Browser composition adapter. Session verification belongs to the existing
//! cookie authority and canonical session bridge, never to this module.
use serde_json::Value;
use std::collections::HashMap;
#[derive(Clone, Debug)]
pub struct AuthenticatedBrowserSubject {
    pub tenant_id: String,
    pub user_id: String,
    pub roles: Vec<String>,
    pub disabled_actions: Vec<String>,
    pub project_roles: HashMap<String, Vec<String>>,
    pub constraints_available: bool,
}
#[derive(Clone, Debug)]
pub struct BrowserAuthFailure {
    pub status: u16,
    pub error: String,
    pub reason: String,
}
impl BrowserAuthFailure {
    fn denied(reason: &str, detail: &str) -> Self {
        Self {
            status: 403,
            error: detail.into(),
            reason: reason.into(),
        }
    }
}
pub struct BrowserAuth {
    native_guest: bool,
}
impl BrowserAuth {
    pub fn from_values(environment: &HashMap<String, String>) -> Option<Self> {
        let entitlements = environment
            .get("CODEVALANCHE_ENTITLEMENTS_ADAPTER")
            .map(|s| s.trim().to_lowercase())
            .unwrap_or_else(|| "local-dev".into());
        Some(Self {
            native_guest: environment
                .get("CODEVALANCHE_IDENTITY_ADAPTER")
                .map(String::as_str)
                == Some("desktop-cookie")
                && environment
                    .get("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH")
                    .is_none_or(|s| s != "1")
                && matches!(entitlements.as_str(), "local-dev" | "database"),
        })
    }
    /// The caller must supply provenance from the existing jar's native minting
    /// state. Neither a renderer header nor decoded token claims are evidence.
    pub fn local_native_subject(
        &self,
        owned_by_native_jar: bool,
    ) -> Option<AuthenticatedBrowserSubject> {
        (self.native_guest && owned_by_native_jar).then(|| AuthenticatedBrowserSubject {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            roles: vec!["owner".into(), "tenant_admin".into()],
            disabled_actions: vec![],
            project_roles: HashMap::new(),
            constraints_available: true,
        })
    }
}
pub fn session_reply(
    status: u16,
    reply: &Value,
) -> Result<AuthenticatedBrowserSubject, BrowserAuthFailure> {
    let subject = session_identity_reply(status, reply)?;
    if !subject.constraints_available {
        return Err(BrowserAuthFailure {
            status: 503,
            error: "Browser session constraints are unavailable.".into(),
            reason: "browser_session_constraints_unavailable".into(),
        });
    }
    Ok(subject)
}
pub fn session_identity_reply(
    status: u16,
    reply: &Value,
) -> Result<AuthenticatedBrowserSubject, BrowserAuthFailure> {
    let unavailable = || BrowserAuthFailure {
        status: 503,
        error: "Browser session authority is unavailable.".into(),
        reason: "browser_session_authority_unavailable".into(),
    };
    if !(200..300).contains(&status) || reply["ok"] != true {
        return Err(BrowserAuthFailure {
            status: if (400..600).contains(&status) {
                status
            } else {
                503
            },
            error: reply["error"]
                .as_str()
                .unwrap_or("Browser session authority is unavailable.")
                .into(),
            reason: reply["reasons"]
                .as_array()
                .and_then(|r| r.first())
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
        });
    }
    let session = &reply["session"];
    let tenant = session["tenantId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(unavailable)?;
    let user = session["userId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(unavailable)?;
    let roles = session["globalRoles"]
        .as_array()
        .ok_or_else(unavailable)?
        .iter()
        .map(|v| v.as_str().map(str::to_owned).ok_or_else(unavailable))
        .collect::<Result<Vec<_>, _>>()?;
    // The current auth/session projection omits constraints. The local-dev and
    // database providers have fixed policies; variable enterprise constraints
    // require a complete canonical projection rather than an invented grant.
    let constraints_available = matches!(
        session["entitlementsSource"].as_str(),
        Some("local-dev" | "database")
    );
    let disabled_actions = match session["entitlementsSource"].as_str() {
        Some("local-dev") => vec![],
        Some("database") if session["identitySource"] == "codevalanche-account-offline" => vec![
            "admin.config_read".into(),
            "admin.config_write".into(),
            "audit.read".into(),
        ],
        Some("database") => vec![],
        _ => vec![],
    };
    let mut project_roles = HashMap::new();
    if let Some(projects) = session.get("projectRoles").filter(|value| !value.is_null()) {
        for (project, roles) in projects.as_object().ok_or_else(unavailable)? {
            let roles = roles
                .as_array()
                .ok_or_else(unavailable)?
                .iter()
                .map(|role| role.as_str().map(str::to_owned).ok_or_else(unavailable))
                .collect::<Result<Vec<_>, _>>()?;
            project_roles.insert(project.clone(), roles);
        }
    }
    Ok(AuthenticatedBrowserSubject {
        tenant_id: tenant.into(),
        user_id: user.into(),
        roles,
        disabled_actions,
        project_roles,
        constraints_available,
    })
}
pub fn action_for(method: &str, path: &str) -> Option<&'static str> {
    match (method, path) {
        (
            "GET" | "HEAD",
            "/api/codevalanche-desktop/browser-reachability"
            | "/api/codevalanche-desktop/browser/consent"
            | "/api/codevalanche-desktop/browser/downloads"
            | "/api/codevalanche-desktop/browser/history"
            | "/api/codevalanche-desktop/browser/studio-bootstrap",
        ) => Some("workspace.read"),
        (
            "POST",
            "/api/codevalanche-desktop/browser/consent"
            | "/api/codevalanche-desktop/browser/history",
        )
        | (
            "DELETE",
            "/api/codevalanche-desktop/browser/downloads"
            | "/api/codevalanche-desktop/browser/history",
        ) => Some("desktop.settings_write"),
        (
            "POST",
            "/api/codevalanche-desktop/browser/screenshot"
            | "/api/codevalanche-desktop/browser/preview",
        ) => Some("tool.invoke"),
        _ => None,
    }
}
pub fn authorize(
    subject: &AuthenticatedBrowserSubject,
    method: &str,
    path: &str,
) -> Result<(), BrowserAuthFailure> {
    let Some(action) = action_for(method, path) else {
        return Ok(());
    };
    if subject.disabled_actions.iter().any(|a| a == action) {
        return Err(BrowserAuthFailure::denied(
            "local-constraint",
            &format!("Action {action} is disabled by local Codevalanche constraints."),
        ));
    }
    let has = |role: &str| subject.roles.iter().any(|r| r == role);
    match action {
        "workspace.read" => Ok(()),
        "desktop.settings_write" if has("auditor") => Err(BrowserAuthFailure::denied(
            "insufficient-rights",
            "Auditor role may not change desktop settings.",
        )),
        "desktop.settings_write" if has("owner") || has("tenant_admin") => Ok(()),
        "tool.invoke" if has("auditor") => Err(BrowserAuthFailure::denied(
            "insufficient-rights",
            "Auditor role may not write, export, or invoke tools.",
        )),
        "tool.invoke" if has("tenant_admin") => Ok(()),
        "tool.invoke" if has("editor") || has("owner") => Ok(()),
        _ => Err(BrowserAuthFailure::denied(
            "insufficient-rights",
            if action == "desktop.settings_write" {
                "desktop.settings_write requires owner or tenant_admin role."
            } else {
                "Tenant scope tool.invoke requires editor/owner/tenant_admin."
            },
        )),
    }
}

#[cfg(test)]
#[path = "browser_auth_tests.rs"]
mod fn5_tests;
