//! FN-3's DeepSeek Harness route (L5c): `deepseek-harness` over the managed
//! engine (`creator-local`), the harness running in this process
//! (`codevalanche_deepseek_launcher::native`, no Node).
//!
//! Node's admission order (`deepseekHarnessExternalAgentProvider.ts`): the
//! model tag (`local_harness_engine_only`), added folders
//! (`deepseek_harness_execution_context_unsupported`, in the launch plan),
//! then the engine grant (`local_engine_unavailable`). The grant (base URL,
//! token, model-ready wait) belongs to the `creator-local` admission at the
//! reservation; its contract with this owner is two names in the
//! reservation's environment, `DSH_MODEL_BASE_URL` and `DSH_MODEL_API_KEY`.
//! Without them the run is refused with Node's code and sentence.
use codevalanche_agent_runtime::{ports::ModelReservation, AgentError, AgentResult};
use codevalanche_deepseek_launcher::LaunchInput;
use std::{collections::BTreeMap, path::PathBuf};

pub const HARNESS_ID: &str = "deepseek-harness";
pub const DRIVER_ID: &str = "creator-local";
pub const BASE_URL_ENV: &str = "DSH_MODEL_BASE_URL";
pub const TOKEN_ENV: &str = "DSH_MODEL_API_KEY";

/// `resolveDeepseekHarnessLocalModelTag` refusal, Node's words.
pub fn engine_only() -> AgentError {
    AgentError::new(
        409,
        "local_harness_engine_only",
        "The DeepSeek Harness executes only Codevalanche-served local models (creator-local / grok-build ids), byte-for-byte.",
    )
}
/// `resolveLocalEngineLaunch` refusal, Node's words.
pub fn engine_unavailable() -> AgentError {
    AgentError::new(
        409,
        "local_engine_unavailable",
        "Codevalanche Local AI Engine is not running, so the DeepSeek Harness cannot execute this local model.",
    )
}

fn value<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).map(str::trim).filter(|v| !v.is_empty())
}

/// `resolveDeepseekHarnessSessionsRoot`: an explicit override, else the
/// desktop's data folder, else the platform data folder, else the home.
pub fn sessions_root(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    if let Some(explicit) = value(env, "CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_SESSIONS_PATH") {
        return Some(PathBuf::from(explicit));
    }
    if let Some(user_data) = value(env, "CODEVALANCHE_DESKTOP_USER_DATA_DIR") {
        return Some(PathBuf::from(user_data).join("dsh-sessions"));
    }
    if let Some(app_data) = value(env, "LOCALAPPDATA").or_else(|| value(env, "APPDATA")) {
        return Some(PathBuf::from(app_data).join("CodevalancheDesktop").join("dsh-sessions"));
    }
    value(env, "HOME")
        .or_else(|| value(env, "USERPROFILE"))
        .map(|home| PathBuf::from(home).join(".creator-desktop").join("dsh-sessions"))
}

/// The launch facts the plan completes (helper, workspace, environment,
/// permission mode and folders come from the plan and the request).
pub fn launch_input(model: &dyn ModelReservation) -> AgentResult<LaunchInput> {
    let facts = model.facts();
    if codevalanche_deepseek_launcher::model_tag(Some(&facts.choice.model_id)).is_none() {
        return Err(engine_only());
    }
    let env = model.launch_material(&[])?.environment;
    let (Some(base), Some(token)) = (value(&env, BASE_URL_ENV), value(&env, TOKEN_ENV)) else {
        return Err(engine_unavailable());
    };
    let sessions_root = sessions_root(&env)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| AgentError::new(409, "deepseek_harness_directory_invalid", "deepseek_harness_directory_invalid"))?;
    Ok(LaunchInput {
        process_helper: PathBuf::new(),
        workspace_root: PathBuf::new(),
        sessions_root,
        selected_model_id: facts.choice.model_id.clone(),
        engine_base_url: base.to_owned(),
        engine_token: token.to_owned(),
        permission_mode: None,
        parent_env: serde_json::Value::Null,
        credential_custody: serde_json::json!({}),
        additional_directories: vec![],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sessions_live_where_node_puts_them() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<BTreeMap<_, _>>();
        assert_eq!(sessions_root(&env(&[("CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_SESSIONS_PATH", "/x"), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", "/u")])), Some(PathBuf::from("/x")));
        assert_eq!(sessions_root(&env(&[("CODEVALANCHE_DESKTOP_USER_DATA_DIR", " /u "), ("HOME", "/h")])), Some(PathBuf::from("/u/dsh-sessions")));
        assert_eq!(sessions_root(&env(&[("APPDATA", "/a"), ("HOME", "/h")])), Some(PathBuf::from("/a/CodevalancheDesktop/dsh-sessions")));
        assert_eq!(sessions_root(&env(&[("HOME", "/h")])), Some(PathBuf::from("/h/.creator-desktop/dsh-sessions")));
        assert_eq!(sessions_root(&env(&[])), None);
    }
}
