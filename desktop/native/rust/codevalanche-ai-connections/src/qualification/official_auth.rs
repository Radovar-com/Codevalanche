//! The official Gemini/Kimi local credential law. No CLI or remote probe is involved.
use crate::{storage, trim_ecma, Context};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
/// The final harness policy, with no app-selected credential overlay for interactive sign-in.
pub fn sign_in_environment(ctx: &Context) -> std::collections::BTreeMap<String, String> {
    crate::accounts::environment::harness_environment(ctx)
}
fn value(s: Option<&str>) -> bool {
    s.is_some_and(|s| !trim_ecma(s).is_empty())
}
fn text(path: &Path, credential: bool) -> Result<Option<String>, ()> {
    match storage::read_bytes(path, 256 * 1024) {
        Ok(bytes) => Ok(bytes.map(|b| String::from_utf8_lossy(&b).into_owned())),
        Err(code)
            if !credential
                || [
                    "profile_file_invalid",
                    "profile_file_too_large",
                    "profile_file_linked",
                ]
                .contains(&code.as_str()) =>
        {
            Ok(None)
        }
        Err(_) => Err(()),
    }
}
fn json_file(path: &Path, credential: bool) -> Result<Option<Value>, ()> {
    let Some(raw) = text(path, credential)? else {
        return Ok(None);
    };
    match crate::json_compat::from_str(&raw) {
        Ok(v) if v.is_object() => Ok(Some(v)),
        Ok(_) => Ok(None),
        Err(_) if credential => Err(()),
        Err(_) => Ok(None),
    }
}
fn root(ctx: &Context, name: &str, fallback: &Path) -> PathBuf {
    ctx.env(name)
        .map(trim_ecma)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| fallback.into())
}
fn dotenv(root: &Path, name: &str) -> Option<String> {
    let raw = text(&root.join(".env"), false).ok()??;
    for line in raw.lines() {
        let line = trim_ecma(line);
        let line = line
            .strip_prefix("export")
            .filter(|rest| rest.starts_with(char::is_whitespace))
            .map(trim_ecma)
            .unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if trim_ecma(key) != name {
            continue;
        }
        let mut value = trim_ecma(value);
        if value.len() >= 2 {
            let first = value.as_bytes()[0];
            if [b'\'', b'"'].contains(&first) && value.as_bytes().last() == Some(&first) {
                value = &value[1..value.len() - 1];
            }
        }
        if !trim_ecma(value).is_empty() {
            return Some(value.into());
        }
    }
    None
}
/// The auth type Gemini's own settings, or else its environment, select.
fn gemini_selected(ctx: &Context, root: &Path) -> Result<Option<String>, ()> {
    let settings = json_file(&root.join("settings.json"), false)?.unwrap_or(Value::Null);
    Ok(settings["security"]["auth"]["selectedType"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            if value(ctx.env("GEMINI_API_KEY")) {
                Some("gemini-api-key".into())
            } else if ctx.env("GOOGLE_GENAI_USE_VERTEXAI") == Some("true") {
                Some("vertex-ai".into())
            } else if ctx.env("GOOGLE_GENAI_USE_GCA") == Some("true") {
                Some("oauth-personal".into())
            } else {
                None
            }
        }))
}
/// `readCodevalancheDesktopGeminiCliSignIn(...) === "api-key"`.
pub(crate) fn gemini_api_key_selected(ctx: &Context, home: &Path) -> bool {
    let root = root(ctx, "GEMINI_CLI_HOME", home).join(".gemini");
    gemini_selected(ctx, &root).ok().flatten().as_deref() == Some("gemini-api-key")
}
fn gemini(ctx: &Context, home: &Path) -> Result<bool, ()> {
    let root = root(ctx, "GEMINI_CLI_HOME", home).join(".gemini");
    let selected = gemini_selected(ctx, &root)?;
    match selected.as_deref() {
        Some("gemini-api-key" | "gateway") => {
            Ok(value(ctx.env("GEMINI_API_KEY")) || dotenv(&root, "GEMINI_API_KEY").is_some())
        }
        Some("vertex-ai") => {
            if value(ctx.env("GOOGLE_API_KEY")) {
                return Ok(true);
            }
            if !value(ctx.env("GOOGLE_CLOUD_PROJECT")) || !value(ctx.env("GOOGLE_CLOUD_LOCATION")) {
                return Ok(false);
            }
            let Some(path) = ctx
                .env("GOOGLE_APPLICATION_CREDENTIALS")
                .filter(|s| Path::new(s).is_absolute())
            else {
                return Ok(false);
            };
            Ok(text(Path::new(path), false)?.is_some_and(|s| !s.is_empty()))
        }
        Some("oauth-personal") => {
            let Some(v) = json_file(&root.join("oauth_creds.json"), true)? else {
                return Ok(false);
            };
            Ok(value(v["refresh_token"].as_str())
                || value(v["access_token"].as_str())
                    && v["expiry_date"]
                        .as_f64()
                        .is_some_and(|n| n.is_finite() && n > ctx.now_ms as f64))
        }
        _ => Ok(false),
    }
}
fn quoted_assignment<'a>(text: &'a str, name: &str) -> Option<(&'a str, usize)> {
    let mut cursor = 0;
    while let Some(index) = text[cursor..].find(name) {
        let at = cursor + index;
        cursor = at + name.len();
        if at > 0 && text.as_bytes()[at - 1].is_ascii_alphanumeric()
            || at > 0 && text.as_bytes()[at - 1] == b'_'
        {
            continue;
        }
        let tail = trim_ecma(&text[cursor..]);
        let Some(tail) = tail.strip_prefix('=') else {
            continue;
        };
        let tail = trim_ecma(tail);
        if !tail.starts_with(['\'', '"']) {
            continue;
        }
        let body = &tail[1..];
        let Some(end) = body.find(['\'', '"', '\r', '\n']) else {
            continue;
        };
        if end == 0 || matches!(body.as_bytes()[end], b'\r' | b'\n') {
            continue;
        }
        let value = &body[..end];
        let offset = text.len() - body[end + 1..].len();
        return Some((value, offset));
    }
    None
}
fn managed_oauth(config: &str) -> bool {
    let mut cursor = 0;
    while let Some(index) = config[cursor..].find("oauth") {
        let at = cursor + index + 5;
        cursor = at;
        let tail = trim_ecma(&config[at..]);
        let Some(tail) = tail.strip_prefix('=') else {
            continue;
        };
        let tail = trim_ecma(tail);
        let Some(tail) = tail.strip_prefix('{') else {
            continue;
        };
        let Some((body, _)) = tail.split_once('}') else {
            continue;
        };
        let Some((storage, after)) = quoted_assignment(body, "storage") else {
            continue;
        };
        if storage == "file"
            && quoted_assignment(&body[after..], "key")
                .is_some_and(|(key, _)| key == "oauth/kimi-code")
        {
            return true;
        }
    }
    false
}
fn kimi(ctx: &Context, home: &Path) -> Result<bool, ()> {
    let root = root(ctx, "KIMI_CODE_HOME", &home.join(".kimi-code"));
    let Some(config) = text(&root.join("config.toml"), true)? else {
        return Ok(false);
    };
    if quoted_assignment(&config, "api_key").is_some() {
        return Ok(true);
    }
    if !managed_oauth(&config) {
        return Ok(false);
    }
    let Some(v) = json_file(&root.join("credentials/kimi-code.json"), true)? else {
        return Ok(false);
    };
    Ok(value(v["refresh_token"].as_str())
        || value(v["access_token"].as_str())
            && v["expires_at"]
                .as_f64()
                .is_some_and(|n| n.is_finite() && n > ctx.now_ms as f64 / 1000.))
}
pub(crate) fn evidence(ctx: &Context, id: &str, home: &Path) -> Value {
    match if id == "gemini" {
        gemini(ctx, home)
    } else {
        kimi(ctx, home)
    } {
        Ok(present) => {
            json!({"kind":if present{"credential_present"}else{"credential_absent"},"detail":if present{format!("{id} official local authentication evidence is present.")}else{format!("{id} has no usable official local authentication evidence.")}})
        }
        Err(()) => {
            json!({"kind":"none","detail":format!("{id} sign-in files could not be read just now; Codevalanche will check again.")})
        }
    }
}
