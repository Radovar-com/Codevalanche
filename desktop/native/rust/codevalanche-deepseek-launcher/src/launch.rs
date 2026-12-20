use crate::{model_tag, permission_mode, safe_child_environment};
use crate::native::NativeConfig;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

/// The native harness's launch facts. The model route is the caller's
/// acquired engine grant; there is no executable, loader or composition to
/// qualify (owner decision, 3 Nov 2026: the harness runs in process, no Node).
#[derive(Deserialize)]
pub struct LaunchInput {
    /// The process supervisor every tool child (bash) runs under.
    pub process_helper: PathBuf,
    pub workspace_root: PathBuf,
    pub sessions_root: PathBuf,
    pub selected_model_id: String,
    pub engine_base_url: String,
    pub engine_token: String,
    pub permission_mode: Option<String>,
    pub parent_env: Value,
    #[serde(default)]
    pub credential_custody: Value,
    #[serde(default)]
    pub additional_directories: Vec<PathBuf>,
}
#[derive(Debug, Clone)]
pub struct LaunchError {
    pub code: String,
    pub message: String,
}
impl LaunchError {
    pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: codevalanche_agent_process::redaction::diagnostic(&message.into()),
        }
    }
}
impl std::fmt::Display for LaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for LaunchError {}

pub struct LaunchPlan {
    pub(crate) native: NativeConfig,
    environment: BTreeMap<String, String>,
    pub workspace_root: PathBuf,
    pub model_tag: String,
    pub selected_model_id: String,
}
impl LaunchPlan {
    pub fn build(input: LaunchInput) -> Result<Self, LaunchError> {
        let tag = model_tag(Some(&input.selected_model_id)).ok_or_else(|| {
            LaunchError::new(
                "local_harness_engine_only",
                "A Codevalanche-served local model is required.",
            )
        })?;
        if !input.additional_directories.is_empty() {
            return Err(LaunchError::new(
                "deepseek_harness_execution_context_unsupported",
                "The pinned harness does not support additional directories.",
            ));
        }
        if !input.process_helper.is_absolute() || !input.process_helper.is_file() {
            return Err(LaunchError::new(
                "deepseek_harness_spawn_unavailable",
                "The caller must supply the process supervisor helper.",
            ));
        }
        if !input.sessions_root.is_absolute() || std::fs::create_dir_all(&input.sessions_root).is_err() {
            return Err(LaunchError::new(
                "deepseek_harness_directory_invalid",
                "Explicit existing workspace, sessions and harness directories are required.",
            ));
        }
        for directory in [&input.workspace_root, &input.sessions_root] {
            if !directory.is_absolute() || !directory.is_dir() {
                return Err(LaunchError::new(
                    "deepseek_harness_directory_invalid",
                    "Explicit existing workspace, sessions and harness directories are required.",
                ));
            }
        }
        let mode = permission_mode(input.permission_mode.as_deref());
        let overlay = json!({"DSH_MODEL_API_KEY":input.engine_token,"DSH_MODEL_BASE_URL":input.engine_base_url,
            "DSH_MODEL_ID":tag,"DSH_WORKSPACE_ROOT":input.workspace_root,"DSH_SESSIONS_ROOT":input.sessions_root,
            "DSH_PERMISSION_MODE":mode});
        let environment = safe_child_environment(
            &input.parent_env,
            &overlay,
            cfg!(windows),
            &input.credential_custody,
        )
        .map_err(|code| LaunchError::new(&code, "Invalid child environment."))?;
        let environment: BTreeMap<String, String> = environment
            .as_object()
            .unwrap()
            .iter()
            .filter_map(|(key, value)| value.as_str().map(|s| (key.clone(), s.into())))
            .collect();
        // A tool child never holds the engine credential and never opens a
        // Git sign-in window. n10 NATIV: it runs git as in the CLI.
        let mut tool_env: BTreeMap<String, String> = environment
            .iter()
            .filter(|(key, _)| !key.eq_ignore_ascii_case("DSH_MODEL_API_KEY"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        codevalanche_agent_process::git_env::no_git_sign_in_window(&mut tool_env);
        codevalanche_agent_process::git_env::ensure_windows_shell_cache_env(&mut tool_env);
        let mut environment = environment;
        codevalanche_agent_process::git_env::no_git_sign_in_window(&mut environment);
        codevalanche_agent_process::git_env::ensure_windows_shell_cache_env(&mut environment);
        let native = NativeConfig {
            base_url: input.engine_base_url,
            token: input.engine_token,
            model: tag.clone(),
            permission_mode: mode.into(),
            sessions_root: input.sessions_root,
            helper: input.process_helper,
            tool_env,
        };
        Ok(Self {
            native,
            environment,
            workspace_root: input.workspace_root,
            model_tag: tag,
            selected_model_id: input.selected_model_id,
        })
    }
    /// The harness's environment (`DSH_*` included): what the hosted child
    /// was given, and what the run's known secrets are read from.
    pub fn child_environment(&self) -> &BTreeMap<String, String> {
        &self.environment
    }
    /// What each tool child (shell, git) of the harness runs with.
    pub fn tool_environment(&self) -> &BTreeMap<String, String> {
        &self.native.tool_env
    }
    pub fn permission_mode(&self) -> &str {
        &self.native.permission_mode
    }
}
