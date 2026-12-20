//! Cheap official ZCode installation and credential-shape observation shared
//! by CLI qualification and model readiness. No catalog or process is started.
use super::profiles;
use crate::{storage, Context};
use serde_json::{json, Value};
use std::path::PathBuf;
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
    let config = ctx
        .env("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH")
        .map(PathBuf::from)
        .or_else(|| home.map(|p| p.join(".zcode/v2/config.json")));
    let reason = if !bundle
        .as_ref()
        .is_some_and(|p| p.is_absolute() && profiles::plain_path(p) && p.is_file())
    {
        Some("bundle_missing")
    } else {
        match config
            .as_ref()
            .filter(|p| p.is_absolute())
            .map(|p| storage::read_json(p))
        {
            Some(Ok(Some(document))) => {
                let row = &document["provider"]["builtin:zai-coding-plan"];
                if row["enabled"] == true
                    && row["kind"] == "anthropic"
                    && row["source"] == "custom"
                    && row["options"]["baseURL"] == "https://api.z.ai/api/anthropic"
                    && row["options"]["apiKeyRequired"] == true
                    && row["options"]["apiKey"]
                        .as_str()
                        .is_some_and(|s| !crate::trim_ecma(s).is_empty())
                {
                    None
                } else {
                    Some("provider_config_invalid")
                }
            }
            Some(Err(_)) => Some("provider_config_unreadable"),
            _ => Some("provider_config_missing"),
        }
    };
    json!({"bundlePath":bundle,"providerConfigPath":config,"ready":reason.is_none(),"state":if reason.is_none(){"credential_present"}else if reason==Some("bundle_missing"){"missing"}else if reason==Some("provider_config_missing"){"credential_absent"}else{"none"},"reason":reason})
}
