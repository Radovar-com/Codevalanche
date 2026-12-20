//! `createCodevalancheAcpEnvironment` and `createCodevalancheDedicatedAgentEnvironment`:
//! the environment an ACP child starts with. Managed `cvconn_` key bindings are
//! L5b's; with none, a credential binding is refused (`acp_key_binding_unqualified`).
use crate::provider_routes::env::{final_environment, overlay, Env};
use regex::Regex;
use std::{path::Path, sync::OnceLock};

const FORBIDDEN: [&str; 9] = [
    "ANTHROPIC_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_CONFIG_DIR",
    "GEMINI_CLI_HOME",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTIGRAVITY_CONFIG_DIR",
];
const PROFILE: [&str; 10] = [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TEMP",
    "TMP",
];
/// `CODEVALANCHE_DESKTOP_SECRET_PROVIDERS` env vars, upper case.
const SECRET_PROVIDER_VARS: [&str; 10] = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
    "ZAI_API_KEY",
    "MOONSHOT_API_KEY",
    "META_API_KEY",
    "GROQ_API_KEY",
];
const AGENT_AUTHENTICATION: [&str; 15] = [
    "ANTHROPIC_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CURSOR_API_KEY",
    "CURSOR_AUTH_TOKEN",
    "AGENT_CLI_CREDENTIAL_STORE",
    "MODEL_API_KEY",
    "KIMI_API_KEY",
    "GROK_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_BASE_URL",
    "GEMINI_BASE_URL",
    "GOOGLE_GEMINI_BASE_URL",
];
const PERSONAL: [&str; 9] = [
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "HF_TOKEN",
    "NPM_TOKEN",
    "CREATOR_DESKTOP_UPDATE_TOKEN",
];

fn pattern(cell: &'static OnceLock<Regex>, source: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(source).expect("static pattern"))
}
/// `isCodevalancheAcpAgentAuthenticationName`.
pub fn is_agent_authentication_name(name: &str) -> bool {
    static VENDOR: OnceLock<Regex> = OnceLock::new();
    let upper = name.to_uppercase();
    SECRET_PROVIDER_VARS.contains(&upper.as_str())
        || AGENT_AUTHENTICATION.contains(&upper.as_str())
        || pattern(&VENDOR, r"^(?:CURSOR_|GROK_|PI_|MUSE_|KIMI_|OPENCODE_|ANTIGRAVITY_|AGENT_CLI_CREDENTIAL_STORE$|NODE_COMPILE_CACHE$)").is_match(&upper)
}
fn is_personal_credential_name(upper: &str) -> bool {
    static SHAPED: OnceLock<Regex> = OnceLock::new();
    static AZURE: OnceLock<Regex> = OnceLock::new();
    PERSONAL.contains(&upper)
        || pattern(&SHAPED, r"(?i)(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD)$").is_match(upper)
        || pattern(
            &AZURE,
            r"^AZURE_\w*(?:SECRET|KEY|TOKEN|PASSWORD|CONNECTION_STRING|CERTIFICATE)",
        )
        .is_match(upper)
}
fn own_name(name: &str) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, r"^(?:CODEVALANCHE_|CREATOR_|AI_USAGE_|NEXT_PUBLIC_CODEVALANCHE_|NODE_OPTIONS$|NODE_REPL_EXTERNAL_MODULE$|ELECTRON_RUN_AS_NODE$)").is_match(name)
}
/// `createCodevalancheAcpEnvironment`, without a credential binding.
pub fn acp_environment(
    source: &Env,
    home: &Path,
    overrides: &Env,
    personal_credentials_inherit: bool,
) -> Result<Env, &'static str> {
    static NAME: OnceLock<Regex> = OnceLock::new();
    if !super::node_is_absolute(&home.to_string_lossy()) {
        return Err("acp_managed_home_required");
    }
    for (name, value) in overrides {
        let upper = name.to_uppercase();
        if FORBIDDEN.contains(&upper.as_str())
            || PROFILE.contains(&upper.as_str())
            || own_name(&upper)
            || !pattern(&NAME, r"^[A-Za-z_][A-Za-z0-9_]*$").is_match(name)
            || value.contains('\0')
        {
            return Err("acp_environment_override_forbidden");
        }
    }
    let mut base = final_environment(false, source, &[]);
    base.retain(|name, _| {
        let upper = name.to_uppercase();
        !(FORBIDDEN.contains(&upper.as_str())
            || is_agent_authentication_name(&upper)
            || (!personal_credentials_inherit && is_personal_credential_name(&upper)))
    });
    let join = |leaf: &str| home.join(leaf).to_string_lossy().into_owned();
    let home_text = home.to_string_lossy().into_owned();
    let profile: Env = [
        ("HOME", home_text.clone()),
        ("USERPROFILE", home_text),
        ("APPDATA", join("appdata")),
        ("LOCALAPPDATA", join("localappdata")),
        ("XDG_CONFIG_HOME", join("config")),
        ("XDG_DATA_HOME", join("data")),
        ("XDG_CACHE_HOME", join("cache")),
        ("XDG_STATE_HOME", join("state")),
        ("TEMP", join("tmp")),
        ("TMP", join("tmp")),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    Ok(overlay(&overlay(&base, overrides), &profile))
}

/// Per-agent settings of a dedicated profile (`createCodevalancheDedicatedAgentEnvironment`).
pub fn dedicated_environment(
    agent: &str,
    home: &Path,
    source: &Env,
    native_provider_id: Option<&str>,
) -> Result<Env, &'static str> {
    dedicated_environment_for(agent, home, source, native_provider_id, false)
}
/// `credentialed`: a managed key binding names the native provider instead of the
/// OpenCode sign-in providers.
pub fn dedicated_environment_for(
    agent: &str,
    home: &Path,
    source: &Env,
    native_provider_id: Option<&str>,
    credentialed: bool,
) -> Result<Env, &'static str> {
    let known = [
        "cursor",
        "grok-build",
        "pi",
        "muse",
        "kimi-code",
        "opencode",
        "antigravity",
    ];
    if !known.contains(&agent) {
        return Err("dedicated_agent_not_qualified");
    }
    if agent == "opencode"
        && if credentialed {
            native_provider_id.is_none_or(str::is_empty)
        } else {
            !matches!(native_provider_id, Some("openai") | Some("github-copilot"))
        }
    {
        return Err("dedicated_agent_provider_binding_changed");
    }
    let filtered: Env = source
        .iter()
        .filter(|(name, _)| !is_agent_authentication_name(name))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let env = acp_environment(&filtered, home, &Env::new(), true)?;
    let join = |leaf: &str| home.join(leaf).to_string_lossy().into_owned();
    let mut settings = Env::new();
    settings.insert("NODE_COMPILE_CACHE".into(), join("node-compile-cache"));
    let mut put = |pairs: &[(&str, String)]| {
        for (k, v) in pairs {
            settings.insert((*k).to_owned(), v.clone());
        }
    };
    match agent {
        "cursor" => put(&[
            ("CURSOR_CONFIG_DIR", join("cursor-config")),
            ("CURSOR_DATA_DIR", join("cursor-data")),
            ("AGENT_CLI_CREDENTIAL_STORE", "file".into()),
        ]),
        "grok-build" => put(&[
            ("GROK_HOME", join("grok")),
            (
                "GROK_LOG_FILE",
                home.join("grok")
                    .join("agent.log")
                    .to_string_lossy()
                    .into_owned(),
            ),
            ("GROK_DISABLE_AUTOUPDATER", "1".into()),
        ]),
        "pi" => put(&[
            ("PI_CODING_AGENT_DIR", join("pi")),
            ("PI_SKIP_VERSION_CHECK", "1".into()),
            ("PI_TELEMETRY", "0".into()),
        ]),
        "opencode" => {
            let content = serde_json::json!({"enabled_providers":[native_provider_id],"autoupdate":false,"share":"disabled","plugin":[],"permission":{"*":"ask"}});
            put(&[
                ("OPENCODE_TEST_HOME", home.to_string_lossy().into_owned()),
                ("OPENCODE_CONFIG_DIR", join("opencode-config")),
                ("OPENCODE_TEST_MANAGED_CONFIG_DIR", join("managed")),
                ("OPENCODE_PURE", "true".into()),
                ("OPENCODE_DISABLE_AUTOUPDATE", "true".into()),
                ("OPENCODE_DISABLE_MODELS_FETCH", "true".into()),
                ("OPENCODE_DISABLE_PROJECT_CONFIG", "true".into()),
                ("OPENCODE_DISABLE_CLAUDE_CODE", "true".into()),
                ("OPENCODE_DISABLE_LSP_DOWNLOAD", "true".into()),
                ("OPENCODE_DISABLE_EXTERNAL_SKILLS", "true".into()),
                ("OPENCODE_CONFIG_CONTENT", content.to_string()),
            ])
        }
        "kimi-code" => put(&[("KIMI_CODE_HOME", join("kimi"))]),
        "muse" => put(&[
            ("TBH_CREDENTIAL_BACKEND", "file".into()),
            ("TBH_DISABLE_TELEMETRY", "1".into()),
            ("MUSE_EXPERIMENTAL_SDK_ENABLED", "on".into()),
        ]),
        _ => {}
    }
    Ok(overlay(&env, &settings))
}
