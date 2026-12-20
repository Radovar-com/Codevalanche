//! Catalog-backed project/workspace bindings. The catalog asset is generated from the authoritative TS APIs.
use crate::{registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::OnceLock};
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BindingErrorCode {
    InvalidProjectContextId,
    AlreadyBound,
    WorkspaceUnbound,
}
impl BindingErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidProjectContextId => "invalid_project_context_id",
            Self::AlreadyBound => "already_bound",
            Self::WorkspaceUnbound => "workspace_unbound",
        }
    }
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceProjectBindingError {
    pub code: BindingErrorCode,
    pub message: String,
}
impl WorkspaceProjectBindingError {
    pub fn new(message: impl Into<String>, code: BindingErrorCode) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn name(&self) -> &'static str {
        "WorkspaceProjectBindingError"
    }
    pub fn as_json(&self) -> Value {
        json!({"name":self.name(),"code":self.code.as_str(),"message":self.message})
    }
}
impl std::fmt::Display for WorkspaceProjectBindingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for WorkspaceProjectBindingError {}
impl From<WorkspaceProjectBindingError> for ProjectsError {
    fn from(e: WorkspaceProjectBindingError) -> Self {
        let status = match e.code {
            BindingErrorCode::InvalidProjectContextId => 400,
            BindingErrorCode::AlreadyBound => 409,
            BindingErrorCode::WorkspaceUnbound => 404,
        };
        Self::new(status, e.code.as_str(), e.message)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    schema_version: u8,
    catalog_ids: Vec<String>,
    studio_url_id_by_catalog_id: BTreeMap<String, String>,
    catalog_id_by_studio_url_id: BTreeMap<String, String>,
}
fn catalog() -> &'static Catalog {
    static VALUE: OnceLock<Catalog> = OnceLock::new();
    VALUE.get_or_init(|| {
        let v: Catalog = serde_json::from_str(include_str!("bindings_catalog.json"))
            .expect("generated catalog JSON");
        assert_eq!(v.schema_version, 1);
        assert!(v
            .studio_url_id_by_catalog_id
            .keys()
            .all(|id| v.catalog_ids.contains(id)));
        assert!(v
            .catalog_id_by_studio_url_id
            .values()
            .all(|id| v.catalog_ids.contains(id)));
        v
    })
}
pub fn list_valid_project_context_ids() -> Vec<String> {
    catalog().catalog_ids.clone()
}
pub fn is_valid_project_context_id(value: Option<&str>) -> bool {
    value.is_some_and(|v| !v.is_empty() && catalog().catalog_ids.iter().any(|id| id == v))
}
pub fn assert_valid_project_context_id(
    value: Option<&str>,
) -> Result<String, WorkspaceProjectBindingError> {
    if is_valid_project_context_id(value) {
        Ok(value.unwrap().into())
    } else {
        Err(WorkspaceProjectBindingError::new(
            format!(
                "Unknown projectContextId: {}. Valid ids come from the project catalog.",
                value.unwrap_or("(null)")
            ),
            BindingErrorCode::InvalidProjectContextId,
        ))
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectContextIdInputForm {
    CatalogId,
    StudioUrlId,
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContextIdResolution {
    pub raw_id: String,
    pub catalog_project_context_id: String,
    pub studio_url_id: Option<String>,
    pub input_form: ProjectContextIdInputForm,
}
pub fn resolve_project_context_id_resolution(
    raw: Option<&str>,
) -> Option<ProjectContextIdResolution> {
    let raw = raw.filter(|s| !s.is_empty())?;
    if is_valid_project_context_id(Some(raw)) {
        return Some(ProjectContextIdResolution {
            raw_id: raw.into(),
            catalog_project_context_id: raw.into(),
            studio_url_id: catalog().studio_url_id_by_catalog_id.get(raw).cloned(),
            input_form: ProjectContextIdInputForm::CatalogId,
        });
    }
    let id = catalog()
        .catalog_id_by_studio_url_id
        .get(raw)
        .filter(|id| is_valid_project_context_id(Some(id)))?;
    Some(ProjectContextIdResolution {
        raw_id: raw.into(),
        catalog_project_context_id: id.clone(),
        studio_url_id: Some(raw.into()),
        input_form: ProjectContextIdInputForm::StudioUrlId,
    })
}
pub fn resolve_project_context_id_to_catalog(raw: Option<&str>) -> Option<String> {
    resolve_project_context_id_resolution(raw).map(|r| r.catalog_project_context_id)
}
pub fn assert_project_context_id_resolution(
    raw: Option<&str>,
) -> Result<ProjectContextIdResolution, WorkspaceProjectBindingError> {
    resolve_project_context_id_resolution(raw).ok_or_else(||WorkspaceProjectBindingError::new(format!("Unknown projectContextId: {}. Pass a project catalog id (e.g. \"codevalanche-sample-workspace\") or a studio URL id (e.g. \"codevalanche-sample\").",raw.unwrap_or("(null)")),BindingErrorCode::InvalidProjectContextId))
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjectBinding {
    pub workspace_id: String,
    pub project_context_id: Option<String>,
}
pub fn get_workspace_for_project(
    ctx: &ProjectsContext,
    project: &str,
) -> ProjectsResult<Option<Value>> {
    assert_valid_project_context_id(Some(project))?;
    Ok(registry::list(ctx)?
        .into_iter()
        .find(|m| m["projectContextId"] == project))
}
pub fn list_workspace_project_bindings(
    ctx: &ProjectsContext,
) -> ProjectsResult<Vec<WorkspaceProjectBinding>> {
    Ok(registry::list(ctx)?
        .into_iter()
        .map(|m| WorkspaceProjectBinding {
            workspace_id: registry::text(&m, "id").into(),
            project_context_id: m["projectContextId"].as_str().map(str::to_string),
        })
        .collect())
}
pub fn bind_workspace_to_project(
    ctx: &ProjectsContext,
    workspace_id: &str,
    project: &str,
) -> ProjectsResult<Value> {
    assert_valid_project_context_id(Some(project))?;
    registry::with_registry_lock(|| {
        registry::refuse_while_deleted(ctx, workspace_id)?;
        if let Some(existing) = registry::list_binding_candidates(ctx)?
            .into_iter()
            .find(|m| m["projectContextId"] == project)
        {
            let id = registry::text(&existing, "id");
            if id != workspace_id {
                // Uniqueness covers the whole tenant even when a public read
                // projection hides a resource. Do not disclose its ID without authority.
                ctx.authorize_workspace(&existing, "workspace.read")?;
                return Err(WorkspaceProjectBindingError::new(format!("Project {project} is already bound to workspace {id}. Only one workspace per project is supported."),BindingErrorCode::AlreadyBound).into());
            }
        }
        registry::set_project_context_id_locked(ctx, workspace_id, Some(project))
    })
}
pub fn unbind_workspace_from_project(
    ctx: &ProjectsContext,
    workspace_id: &str,
) -> ProjectsResult<Value> {
    registry::with_registry_lock(|| {
        registry::refuse_while_deleted(ctx, workspace_id)?;
        registry::set_project_context_id_locked(ctx, workspace_id, None)
    })
}
