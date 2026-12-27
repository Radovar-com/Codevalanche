//! `codevalancheAcpAuthPolicy.ts`, `codevalancheDedicatedAcpAgent.ts` and the
//! option projection of `codevalancheDesktopAcpConfiguredConnections.ts`.
use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

/// `codevalancheExternalAgentRoute`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AgentRoute {
    pub driver_id: &'static str,
    pub harness_id: &'static str,
    pub protocol: &'static str,
}
pub fn external_agent_route(agent_id: &str) -> AgentRoute {
    match agent_id {
        "dedicated:pi" => AgentRoute {
            driver_id: "pi",
            harness_id: "pi",
            protocol: "pi_rpc",
        },
        "dedicated:muse" => AgentRoute {
            driver_id: "muse",
            harness_id: "muse",
            protocol: "muse_msp",
        },
        "dedicated:opencode" => AgentRoute {
            driver_id: "opencode",
            harness_id: "opencode",
            protocol: "opencode_http",
        },
        _ => AgentRoute {
            driver_id: "acp",
            harness_id: "acp",
            protocol: "acp",
        },
    }
}

/// A publisher pin of a dedicated binary.
pub struct ArtifactPin {
    pub agent_id: &'static str,
    pub version: &'static str,
    pub publisher_manifest: &'static str,
    pub source: &'static str,
    pub algorithm: &'static str,
    pub hex: &'static str,
    /// `zip`, `tar` or a plain `file`.
    pub format: &'static str,
    /// The executable inside the artifact.
    pub command: &'static str,
    pub args: &'static [&'static str],
    /// A Brotli-compressed executable beside the command (`command.br`), unpacked on install.
    pub compressed_command: Option<&'static str>,
}
/// Pi's npm package name. Pi is the person's own install, at whatever version they have.
/// The Google account sign-in method of `agy acp`.
pub const ANTIGRAVITY_SIGN_IN: &str = "oauth-personal";
/// The line `agy acp` prints when it needs a browser sign-in.
pub const ANTIGRAVITY_SIGN_IN_PREFIX: &str = "Open the following link to authenticate the ACP server: ";
pub const PI_NAME: &str = "@earendil-works/pi-coding-agent";
pub const PINS: [ArtifactPin; 5] = [
    ArtifactPin {
        agent_id: "grok-build",
        version: "1.0.62",
        publisher_manifest: "https://registry.npmjs.org/@xai-official%2Fgrok-win32-x64/1.0.62",
        source: "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-win32-x64-1.0.62.tgz",
        algorithm: "sha512",
        hex: "cb4dd1815c20d77ae35cf4cf56ba0398028ff47fa024afb6302f3126034a470f5a577c12e1e10ca961f7914cb1c81c3ddf39403ef0d60a048d9838358f577663",
        format: "tar",
        command: "package/bin/grok.exe",
        args: &["--no-auto-update", "agent", "stdio"],
        compressed_command: Some("package/bin/grok.exe.br"),
    },
    ArtifactPin {
        agent_id: "opencode",
        version: "1.19.3",
        publisher_manifest: "https://api.github.com/repos/anomalyco/opencode/releases/tags/v1.19.3",
        source: "https://github.com/anomalyco/opencode/releases/download/v1.19.3/opencode-windows-x64.zip",
        algorithm: "sha256",
        hex: "e4ce9117f55fc068414513789f8c7d1049f855d7518bb4e350b9170a3a20d8c3",
        format: "zip",
        command: "opencode.exe",
        args: &["serve", "--hostname", "127.0.0.1", "--port", "0"],
        compressed_command: None,
    },
    ArtifactPin {
        agent_id: "muse",
        version: "1.4.11-R6667.1",
        publisher_manifest: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.11-R6667.1&file=manifest.json",
        source: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.11-R6667.1&file=muse-x86-windows.exe",
        algorithm: "sha256",
        hex: "8844783f7e02b2f6b21ad0d60eefb1ddda392576f11fa811ae95e1448bcfa1f8",
        format: "file",
        command: "muse.exe",
        args: &["serve"],
        compressed_command: None,
    },
    ArtifactPin {
        agent_id: "kimi-code",
        version: "2.3.0",
        publisher_manifest: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip.sha256",
        source: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%402.3.0/kimi-code-win32-x64.zip",
        algorithm: "sha256",
        hex: "12ea32ea0cc0f878628c6dc64d007df5ec4f24abb5563136946007e4b7b02dff",
        format: "zip",
        command: "kimi.exe",
        args: &["acp"],
        compressed_command: None,
    },
    // Google's own CLI build, as its auto-updater manifest names it.
    ArtifactPin {
        agent_id: "antigravity",
        version: "1.5.13",
        publisher_manifest: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json",
        source: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.13-5999302598852608/windows-x64/cli_windows_x64.exe",
        algorithm: "sha512",
        hex: "6b80a17a2bc34a969ed9ba31500a8201b0b4aad3e7fe061374022d161fec8bd7de49b6dc069a6ac67a90632e8671bbe860a7e94309bc5adbc536d27a75a86b58",
        format: "file",
        command: "agy.exe",
        args: &["acp"],
        compressed_command: None,
    },
];

fn object<'a>(value: &'a Value, key: &str) -> Option<&'a serde_json::Map<String, Value>> {
    value.get(key).and_then(Value::as_object)
}

/// `codevalancheDedicatedAcpArtifactAllowed`.
pub fn dedicated_artifact_allowed(agent_id: &str, installation: Option<&Value>) -> bool {
    let installation = installation.filter(|v| v.is_object());
    if agent_id == "dedicated:pi" {
        // An earlier install made by the app (an npm package it fetched), or the
        // person's own install of Pi (`distribution: "user"`), at whatever version they have.
        return installation.is_some_and(|i| {
            i["agentId"] == "pi"
                && i["version"].as_str().is_some_and(|version| !version.is_empty() && i["source"] == format!("{PI_NAME}@{version}").as_str())
                && (i["distribution"] == "npx" && i["installScripts"] == "disabled"
                    || i["distribution"] == "user" && i["integrity"] == "user_install")
        });
    }
    // The person's own `agy` (Google's installer, self-updating).
    if agent_id == "dedicated:antigravity" && installation.is_some_and(crate::acp_setup::user_antigravity::is_user_installation) {
        return true;
    }
    let Some(pin) = PINS
        .iter()
        .find(|pin| agent_id == format!("dedicated:{}", pin.agent_id))
    else {
        return false;
    };
    let Some(i) = installation else { return false };
    if i["integrity"] != "verified_publisher_checksum" {
        return false;
    }
    let checksum = object(i, "checksum");
    i["agentId"] == pin.agent_id
        && i["version"] == pin.version
        && i["source"] == pin.source
        && i["publisherManifest"] == pin.publisher_manifest
        && checksum.is_some_and(|c| {
            c.get("algorithm").and_then(Value::as_str) == Some(pin.algorithm)
                && c.get("hex").and_then(Value::as_str) == Some(pin.hex)
        })
}
/// `codevalancheDedicatedAcpAgentOffered`.
pub fn dedicated_offered(agent_id: &str, platform: &str) -> bool {
    !(platform == "win32" && (agent_id == "muse" || agent_id == "dedicated:muse"))
}

/// `codevalancheAcpInstalledArtifactAllowed`.
pub fn installed_artifact_allowed(agent_id: &str, installation: Option<&Value>) -> bool {
    if agent_id.starts_with("dedicated:") {
        return dedicated_artifact_allowed(agent_id, installation);
    }
    !agent_id.starts_with("registry:")
        || installation.is_some_and(|i| {
            i["integrity"] == "verified_publisher_checksum"
                || i["distribution"] == "npx"
                || i["distribution"] == "uvx"
        })
}

/// One reported authentication method (`CodevalancheAcpAuthenticationMethodObservation`):
/// `kind` is `None` when `type` is absent (undefined), `Some(None)` for null.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthMethod {
    pub id: String,
    pub kind: Option<Option<String>>,
}
impl AuthMethod {
    /// Reads `{id, type?}` as zod's probe schema keeps it.
    pub fn from_value(value: &Value) -> Option<Self> {
        let id = value.get("id")?.as_str()?.to_owned();
        let kind = match value.get("type") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(text)) => Some(Some(text.clone())),
            Some(_) => Some(None),
        };
        Some(Self { id, kind })
    }
    fn type_is(&self, wanted: &str) -> bool {
        self.kind.is_none() || self.kind == Some(Some(wanted.to_owned()))
    }
}
pub fn auth_methods(values: &[Value]) -> Vec<AuthMethod> {
    values.iter().filter_map(AuthMethod::from_value).collect()
}

/// `codevalancheAcpAllowedAuthenticationMethods(agentId, reported?)`.
pub fn allowed_authentication_methods(
    agent_id: &str,
    reported: Option<&[AuthMethod]>,
) -> Vec<String> {
    if agent_id == "dedicated:kimi-code" {
        let terminal = reported.is_none_or(|methods| {
            methods
                .iter()
                .any(|m| m.id == "login" && m.kind == Some(Some("terminal".into())))
        });
        return if terminal {
            vec!["login".into()]
        } else {
            vec![]
        };
    }
    if agent_id == "dedicated:antigravity" {
        // The Google account sign-in `agy acp` offers; API keys stay elsewhere.
        return if reported.is_none_or(|methods| methods.iter().any(|m| m.id == ANTIGRAVITY_SIGN_IN && m.type_is("agent"))) {
            vec![ANTIGRAVITY_SIGN_IN.into()]
        } else {
            vec![]
        };
    }
    if agent_id == "dedicated:opencode" {
        static CELL: OnceLock<Regex> = OnceLock::new();
        let pattern = CELL.get_or_init(|| {
            Regex::new(r"^opencode:oauth:(?:openai|github-copilot):(?:[0-9]|[12][0-9]|3[01])$")
                .expect("static")
        });
        let mut seen: Vec<String> = vec![];
        for method in reported.unwrap_or_default() {
            if pattern.is_match(&method.id)
                && (method.kind.is_none() || method.kind == Some(Some("oauth".into())))
                && !seen.contains(&method.id)
            {
                seen.push(method.id.clone());
            }
        }
        return seen;
    }
    let allowed: Vec<&str> = match agent_id {
        "registry:sigit" => vec!["sigit"],
        "dedicated:grok-build" => vec!["grok.com"],
        _ => vec![],
    };
    match reported {
        Some(methods) => allowed
            .into_iter()
            .filter(|id| methods.iter().any(|m| m.id == *id && m.type_is("agent")))
            .map(str::to_owned)
            .collect(),
        None => allowed.into_iter().map(str::to_owned).collect(),
    }
}
/// `codevalancheAcpAuthenticationNotRequired`.
pub fn authentication_not_required(agent_id: &str, reported: &[AuthMethod]) -> bool {
    reported.is_empty()
        || (agent_id == "registry:crow-cli"
            && reported
                .iter()
                .all(|m| m.id == "none" && m.type_is("agent")))
}
/// `codevalancheAcpAuthenticationPermitted`.
pub fn authentication_permitted(
    agent_id: &str,
    reported: &[AuthMethod],
    authenticated: Option<&str>,
    credential_provider: Option<&str>,
) -> bool {
    if agent_id == "dedicated:grok-build" && credential_provider == Some("grok") {
        return authenticated == Some("xai.api_key")
            && reported
                .iter()
                .any(|m| m.id == "xai.api_key" && m.type_is("agent"));
    }
    authentication_not_required(agent_id, reported)
        || authenticated.is_some_and(|id| {
            !id.is_empty()
                && allowed_authentication_methods(agent_id, Some(reported))
                    .iter()
                    .any(|a| a == id)
        })
}

pub(super) fn text256(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let n = text.encode_utf16().count();
    (n > 0
        && n <= 256
        && text == text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        && text.chars().all(|c| {
            let code = c as u32;
            // `charCodeAt(0)` of the first UTF-16 unit; astral characters are >= 0xD800.
            let first = if code > 0xffff { 0xd800 } else { code };
            first >= 32 && !(127..=159).contains(&first)
        }))
    .then_some(text)
}
/// `isCodevalancheHarnessDefaultModelId`: the bare id, or any `<driver>:` spelling.
pub fn harness_default(id: &str) -> bool {
    let trimmed = id.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'));
    if trimmed.is_empty() {
        return false;
    }
    let bare = trimmed.split_once(':').map_or(trimmed, |(_, rest)| rest);
    bare.to_lowercase() == "codevalanche-harness-default"
}

/// One selectable value of a config selector (groups flattened, as `observedModes`).
pub(crate) fn selector_values(selector: &Value, cap: usize) -> Vec<(Value, Value)> {
    let mut out = vec![];
    for option in selector["options"]
        .as_array()
        .into_iter()
        .flatten()
        .take(cap)
    {
        if !option.is_object() {
            continue;
        }
        if option["group"].is_string() {
            for child in option["options"].as_array().into_iter().flatten().take(cap) {
                if child.is_object() {
                    out.push((child["value"].clone(), child["name"].clone()));
                }
            }
        } else {
            out.push((option["value"].clone(), option["name"].clone()));
        }
    }
    out
}

/// `observedModes(row, initialized)`: `None` is Node's `undefined`.
pub fn observed_modes(probe: Option<&Value>, initialized: bool) -> Option<Vec<(String, String)>> {
    let probe = probe?;
    if !initialized || probe["sessionCreated"] != true {
        return None;
    }
    let modern = probe["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .take(128)
        .filter(|o| o.is_object())
        .find(|o| o["category"] == "mode");
    let legacy = probe.get("modes").filter(|v| v.is_object());
    let available = legacy
        .and_then(|l| l.get("availableModes"))
        .and_then(Value::as_array);
    if modern.is_none() && available.is_none() {
        return None;
    }
    let mut modes: Vec<(String, String)> = vec![];
    let add = |id: &Value, name: &Value, modes: &mut Vec<(String, String)>| {
        let (Some(id), Some(label)) = (text256(id), text256(name)) else {
            return;
        };
        if id.encode_utf16().count() > 128
            || modes.len() >= 128
            || modes.iter().any(|(seen, _)| seen == id)
        {
            return;
        }
        modes.push((id.to_owned(), label.to_owned()));
    };
    if let Some(modern) = modern {
        let selector = text256(&modern["id"]);
        if modern["type"] != "select" || selector.is_none_or(|s| s.encode_utf16().count() > 128) {
            return Some(modes);
        }
        for (value, name) in selector_values(modern, 128) {
            add(&value, &name, &mut modes);
        }
    } else {
        for mode in available.into_iter().flatten().take(128) {
            if mode.is_object() {
                add(&mode["id"], &mode["name"], &mut modes);
            }
        }
    }
    Some(modes)
}

/// Models of the observed session, as `observedModels` (ACP protocol only):
/// `(modelId, label)` pairs and the effective model.
pub fn observed_models(
    probe: Option<&Value>,
    initialized: bool,
) -> (Vec<(String, Option<String>)>, Option<String>) {
    let mut references: Vec<(String, Option<String>)> = vec![];
    let Some(probe) = probe else {
        return (references, None);
    };
    if !initialized || probe["sessionCreated"] != true {
        return (references, None);
    }
    let modern = probe["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .take(128)
        .filter(|o| o.is_object())
        .find(|o| o["category"] == "model");
    let legacy = probe.get("models").filter(|v| v.is_object());
    let add = |value: &Value, label: &Value, references: &mut Vec<(String, Option<String>)>| {
        let Some(id) = text256(value) else { return };
        let model_id = format!("acp:{id}");
        if harness_default(id)
            || references.iter().any(|(seen, _)| seen == &model_id)
            || references.len() >= 512
        {
            return;
        }
        references.push((model_id, text256(label).map(str::to_owned)));
    };
    if let Some(modern) = modern {
        if modern["type"] != "select" || text256(&modern["id"]).is_none() {
            return (references, None);
        }
        for (value, name) in selector_values(modern, 512) {
            add(&value, &name, &mut references);
        }
    } else if let Some(models) = legacy
        .and_then(|l| l.get("availableModels"))
        .and_then(Value::as_array)
    {
        for model in models.iter().take(512).filter(|m| m.is_object()) {
            add(&model["modelId"], &model["name"], &mut references);
        }
    }
    let current = text256(match (modern, legacy) {
        (Some(m), _) => &m["currentValue"],
        (None, Some(l)) => &l["currentModelId"],
        _ => &Value::Null,
    });
    (
        references,
        current.filter(|c| !harness_default(c)).map(str::to_owned),
    )
}

/// `codevalancheAcpOptionsMatchModes`.
pub fn options_match_modes(
    options: &serde_json::Map<String, Value>,
    modes: &[(String, String)],
) -> bool {
    options.keys().all(|key| key == "modeId")
        && options.get("modeId").is_none_or(|mode| {
            mode.as_str()
                .is_some_and(|id| modes.iter().any(|(m, _)| m == id))
        })
}
/// `codevalancheAcpOptionsAvailable(row, options)`.
pub fn options_available(connection: &Value, options: &serde_json::Map<String, Value>) -> bool {
    if external_agent_route(connection["agentId"].as_str().unwrap_or_default()).protocol != "acp" {
        return options.is_empty();
    }
    let initialized = connection["state"] == "initialized"
        && connection["probe"]["protocolVersion"].as_f64() == Some(1.0);
    options_match_modes(
        options,
        &observed_modes(connection.get("probe"), initialized).unwrap_or_default(),
    )
}
