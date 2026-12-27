//! Cheap official ZCode installation and credential-shape observation shared
//! by CLI qualification and model readiness. No catalog or process is started.
use super::profiles;
use crate::{storage, Context};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The one service address of the Coding Plan. A key named for another address is never used.
pub const SERVICE: &str = "https://api.z.ai/api/anthropic";

/// The Coding Plan key in one of ZCode's own files, in either shape it has written:
/// `config.json` (`provider["builtin:zai-coding-plan"]`), and since ZCode 4
/// `provider_config.json`, where a key the person typed stands under the
/// template `zai-api`. The key of a browser sign-in is encrypted by ZCode and
/// is not read here.
pub fn coding_plan_key(document: &Value) -> Option<String> {
    let usable = |key: &Value| key.as_str().map(crate::trim_ecma).filter(|key| !key.is_empty()).map(str::to_owned);
    let row = &document["provider"]["builtin:zai-coding-plan"];
    if row["enabled"] == true
        && row["kind"] == "anthropic"
        && row["source"] == "custom"
        && row["options"]["baseURL"] == SERVICE
        && row["options"]["apiKeyRequired"] == true
    {
        return usable(&row["options"]["apiKey"]);
    }
    document["config"]["providerConfigRules"]["providerRules"].as_array()?.iter().find_map(|rule| {
        let (access, api) = (&rule["config"]["access"], &rule["config"]["api"]);
        let plan = rule["templateId"] == "zai-api"
            && rule["enabled"] != false
            && (access["type"].is_null() || access["type"] == "zhipu-coding-plan-api-key")
            && (api["baseUrl"].is_null() || api["baseUrl"] == SERVICE);
        plan.then(|| usable(&access["apiKey"])).flatten()
    })
}

fn credential_state(path: &Path) -> Option<&'static str> {
    if !path.is_absolute() {
        return Some("provider_config_missing");
    }
    match storage::read_json(path) {
        Ok(Some(document)) => coding_plan_key(&document).is_none().then_some("provider_config_invalid"),
        Ok(None) => Some("provider_config_missing"),
        Err(_) => Some("provider_config_unreadable"),
    }
}

pub fn installation(ctx: &Context) -> Value {
    let home = ctx
        .env("USERPROFILE")
        .or_else(|| ctx.env("HOME"))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let bundle = ctx
        .env("CODEVALANCHE_ZCODE_CLI_PATH")
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(windows)]
            {
                Some(
                    ctx.env("LOCALAPPDATA")
                        .map(PathBuf::from)
                        .or_else(|| home.as_ref().map(|p| p.join("AppData/Local")))?
                        .join("Programs/ZCode/resources/glm/zcode.cjs"),
                )
            }
            #[cfg(target_os = "macos")]
            {
                Some(PathBuf::from(
                    "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
                ))
            }
            #[cfg(not(any(windows, target_os = "macos")))]
            {
                home.as_ref()
                    .map(|p| p.join(".local/share/zcode/resources/glm/zcode.cjs"))
            }
        });
    let mut config = ctx
        .env("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH")
        .map(PathBuf::from)
        .or_else(|| home.map(|p| p.join(".zcode/v2/config.json")));
    let reason = if !bundle
        .as_ref()
        .is_some_and(|p| p.is_absolute() && profiles::plain_path(p) && p.is_file())
    {
        Some("bundle_missing")
    } else {
        let state = config.as_deref().map_or(Some("provider_config_missing"), credential_state);
        // ZCode 4 keeps the plan key the person typed in its new provider file,
        // beside the old one. The old file still answers wherever it is usable.
        let newer = config
            .as_ref()
            .filter(|_| matches!(state, Some("provider_config_missing" | "provider_config_invalid")))
            .map(|p| p.with_file_name("provider_config.json"))
            .filter(|p| credential_state(p).is_none());
        if newer.is_some() {
            config = newer;
            None
        } else {
            state
        }
    };
    json!({"bundlePath":bundle,"providerConfigPath":config,"ready":reason.is_none(),"state":if reason.is_none(){"credential_present"}else if reason==Some("bundle_missing"){"missing"}else if reason==Some("provider_config_missing"){"credential_absent"}else{"none"},"reason":reason})
}
