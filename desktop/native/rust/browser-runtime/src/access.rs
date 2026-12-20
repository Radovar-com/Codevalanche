//! Workspace-scoped browser admission composed with canonical workspace data.
use crate::{
    field_utf, parse_fields, BrowserAnswer, BrowserAuthority, BrowserCancellation, BrowserRequest,
    BrowserSubject,
};
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Debug)]
pub struct BrowserWorkspaceAccess {
    authority: usize,
    tenant: String,
    user: String,
    roles: Vec<String>,
    disabled: Vec<String>,
    preview: String,
    artifact: String,
    action: String,
    producer: Option<String>,
    cancellation: uuid::Uuid,
}
fn deny(status: u16, reason: &str, detail: impl Into<String>) -> BrowserAnswer {
    BrowserAnswer::json(
        status,
        json!({"ok":false,"error":detail.into(),"reasons":[reason]}),
    )
}
fn scope(request: &BrowserRequest) -> Result<(String, String, String), BrowserAnswer> {
    let fields = parse_fields(&String::from_utf8_lossy(&request.body))
        .ok_or_else(|| BrowserAnswer::json(400, json!({"ok":false,"error":"invalid_json"})))?;
    let scalar = |name: &str| field_utf(&fields, name).and_then(|value| value.to_unicode());
    let preview = scalar("workspaceId")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            BrowserAnswer::json(400, json!({"ok":false,"error":"workspace_id_required"}))
        })?;
    let artifact = scalar("artifactWorkspaceId")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| preview.clone());
    let action = scalar("action").unwrap_or_else(|| "observe".into());
    Ok((preview, artifact, action))
}
impl BrowserWorkspaceAccess {
    pub(crate) fn matches(
        &self,
        authority: &BrowserAuthority,
        request: &BrowserRequest,
        cancel: &BrowserCancellation,
    ) -> bool {
        request.method == "POST"
            && request.path == "/api/codevalanche-desktop/browser/preview"
            && self.authority == authority as *const BrowserAuthority as usize
            && self.tenant == request.subject.tenant_id
            && self.user == request.subject.user_id
            && self.roles == request.subject.roles
            && self.disabled == request.subject.disabled_actions
            && self.cancellation == cancel.identity
            && BrowserAuthority::producer_generation(request)
                .ok()
                .is_some_and(|producer| producer == self.producer)
            && scope(request).is_ok_and(|(preview, artifact, action)| {
                preview == self.preview && artifact == self.artifact && action == self.action
            })
    }
}
impl BrowserAuthority {
    pub fn authorize_public_preview_workspace(
        &self,
        request: &BrowserRequest,
        project_roles: &HashMap<String, Vec<String>>,
        constraints_available: bool,
        cancel: &BrowserCancellation,
    ) -> Result<BrowserWorkspaceAccess, BrowserAnswer> {
        let access = self.authorize_preview_workspace(
            request,
            project_roles,
            constraints_available,
            cancel,
        )?;
        if access.preview != access.artifact
            && !matches!(access.action.as_str(), "cancel" | "dispose")
        {
            self.authorize_workspace_action(
                request,
                &access.preview,
                "tool.invoke",
                project_roles,
                constraints_available,
            )?;
        }
        self.producer_commit(request,cancel,||access).map_err(|_|BrowserAnswer::json(500,json!({"ok":false,"error":"BrowserActionCancelled","code":"BrowserActionCancelled"})))
    }
    pub fn authorize_preview_workspace(
        &self,
        request: &BrowserRequest,
        project_roles: &HashMap<String, Vec<String>>,
        constraints_available: bool,
        cancel: &BrowserCancellation,
    ) -> Result<BrowserWorkspaceAccess, BrowserAnswer> {
        if request.method != "POST" || request.path != "/api/codevalanche-desktop/browser/preview" {
            return Err(BrowserAnswer::empty(404));
        }
        let (preview, artifact, action) = scope(request)?;
        if request.subject.tenant_id.is_empty() || request.subject.user_id.is_empty() {
            return Err(deny(
                401,
                "identity-session-missing",
                "Codevalanche identity provider rejected the request.",
            ));
        }
        // Revocation withdraws only this authenticated actor's existing scopes;
        // it neither invokes a tool nor requires an extant workspace manifest.
        if !matches!(action.as_str(), "cancel" | "dispose") {
            let permission = if action == "human_control" {
                "workspace.edit"
            } else {
                "tool.invoke"
            };
            self.authorize_workspace_action(
                request,
                &artifact,
                permission,
                project_roles,
                constraints_available,
            )?;
        }
        self.producer_commit(request,cancel,||BrowserWorkspaceAccess{authority:self as *const Self as usize,tenant:request.subject.tenant_id.clone(),user:request.subject.user_id.clone(),roles:request.subject.roles.clone(),disabled:request.subject.disabled_actions.clone(),preview,artifact,action,producer:Self::producer_generation(request).ok().flatten(),cancellation:cancel.identity}).map_err(|_|BrowserAnswer::json(500,json!({"ok":false,"error":"BrowserActionCancelled","code":"BrowserActionCancelled"})))
    }
    pub fn answer_with_workspace_access(
        &self,
        request: BrowserRequest,
        cancel: BrowserCancellation,
        access: BrowserWorkspaceAccess,
    ) -> BrowserAnswer {
        self.answer_internal(request, cancel, Some(access))
    }
    pub fn authorize_published_launch(
        &self,
        subject: &BrowserSubject,
        workspace: &str,
        project_roles: &HashMap<String, Vec<String>>,
        constraints_available: bool,
    ) -> Result<(), BrowserAnswer> {
        let request = BrowserRequest {
            method: "POST".into(),
            path: "/api/codevalanche-desktop/browser/preview".into(),
            query: vec![],
            headers: vec![],
            body: vec![],
            subject: subject.clone(),
            app_origin: String::new(),
        };
        self.authorize_workspace_action(
            &request,
            workspace,
            "workspace.preview",
            project_roles,
            constraints_available,
        )
    }
    fn authorize_workspace_action(
        &self,
        request: &BrowserRequest,
        workspace_id: &str,
        action: &str,
        project_roles: &HashMap<String, Vec<String>>,
        constraints_available: bool,
    ) -> Result<(), BrowserAnswer> {
        if request.subject.tenant_id.is_empty() || request.subject.user_id.is_empty() {
            return Err(deny(
                401,
                "identity-session-missing",
                "Codevalanche identity provider rejected the request.",
            ));
        }
        let mut context = self.workspace_context(request);
        context.browser_policy = action == "tool.invoke";
        let workspace = codevalanche_browser_bootstrap::read_workspace(&context, workspace_id)
            .map_err(|_| {
                BrowserAnswer::json(404, json!({"ok":false,"error":"Workspace not found."}))
            })?;
        workspace_decision(
            &request.subject,
            &workspace,
            action,
            project_roles,
            constraints_available,
        )
    }
}
fn workspace_decision(
    subject: &BrowserSubject,
    workspace: &Value,
    action: &str,
    project_roles: &HashMap<String, Vec<String>>,
    constraints_available: bool,
) -> Result<(), BrowserAnswer> {
    if workspace["tenantId"].as_str() != Some(subject.tenant_id.as_str()) {
        return Err(deny(
            404,
            "cross-tenant",
            "Resource tenant does not match session entitlements tenant.",
        ));
    }
    if !constraints_available {
        return Err(deny(
            503,
            "browser_session_constraints_unavailable",
            "Browser session constraints are unavailable.",
        ));
    }
    if subject.disabled_actions.iter().any(|value| value == action) {
        return Err(deny(
            403,
            "local-constraint",
            format!("Action {action} is disabled by local Codevalanche constraints."),
        ));
    }
    let has = |role: &str| subject.roles.iter().any(|value| value == role);
    let writing = action != "workspace.preview";
    if has("auditor") && writing {
        return Err(deny(
            403,
            "insufficient-rights",
            "Auditor role may not write, export, or invoke tools.",
        ));
    }
    if has("tenant_admin") || has("auditor") && !writing {
        return Ok(());
    }
    if let Some(project) = workspace["projectContextId"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        let roles = project_roles.get(project);
        let has = |role: &str| roles.is_some_and(|roles| roles.iter().any(|value| value == role));
        if has("admin") || has("editor") || !writing && has("viewer") {
            return Ok(());
        }
        return Err(deny(
            403,
            "insufficient-rights",
            if writing {
                format!("Project role 'admin' or 'editor' required to {action} a project-bound workspace. Workspace owner does not grant access on project-bound workspaces.")
            } else {
                format!("Project role required to {action} a project-bound workspace.")
            },
        ));
    }
    if workspace["ownerId"].as_str() == Some(subject.user_id.as_str()) || !writing && has("viewer")
    {
        return Ok(());
    }
    Err(deny(
        403,
        "insufficient-rights",
        format!("User lacks rights for {action} on workspace."),
    ))
}
