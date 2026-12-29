//! `lib/ai/codevalancheApiKeyHarnessGateways.ts`: the API-key providers whose
//! vendor endpoint a harness CLI is pointed at (Claude Code over an Anthropic
//! compatible endpoint, Codex over an OpenAI Responses one). The table
//! is the incumbent's, row for row.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    AnthropicMessages,
    OpenAiResponses,
}

#[derive(Debug)]
pub struct Gateway {
    pub driver_id: &'static str,
    pub harness_id: &'static str,
    pub dialect: Dialect,
    pub base_url: &'static str,
    /// The sidecar environment key the provider's key is loaded under.
    pub credential_env_key: &'static str,
    pub vendor_label: &'static str,
    /// The vendor's own wire ids, for the ids it renames (`wireModelIds`).
    pub wire_model_ids: &'static [(&'static str, &'static str)],
}

/// `CODEVALANCHE_API_KEY_GATEWAY_MAX_RETRIES`.
pub const MAX_RETRIES: u32 = 5;

pub const GATEWAYS: [Gateway; 6] = [
    Gateway {
        driver_id: "deepseek",
        harness_id: "claude-code",
        dialect: Dialect::AnthropicMessages,
        base_url: "https://api.deepseek.com/anthropic",
        credential_env_key: "DEEPSEEK_API_KEY",
        vendor_label: "DeepSeek",
        wire_model_ids: &[
            ("deepseek-flash", "deepseek-flash"),
            ("deepseek-v4-pro", "deepseek-v4-pro"),
            ("deepseek-chat", "deepseek-flash"),
            ("deepseek-reasoner", "deepseek-flash"),
        ],
    },
    Gateway {
        driver_id: "zai",
        harness_id: "claude-code",
        dialect: Dialect::AnthropicMessages,
        base_url: "https://api.z.ai/api/anthropic",
        credential_env_key: "ZAI_API_KEY",
        vendor_label: "Z.ai",
        wire_model_ids: &[],
    },
    Gateway {
        driver_id: "moonshot",
        harness_id: "claude-code",
        dialect: Dialect::AnthropicMessages,
        base_url: "https://api.moonshot.ai/anthropic",
        credential_env_key: "MOONSHOT_API_KEY",
        vendor_label: "Moonshot",
        wire_model_ids: &[],
    },
    Gateway {
        driver_id: "grok",
        harness_id: "codex",
        dialect: Dialect::OpenAiResponses,
        base_url: "https://api.x.ai/v1",
        credential_env_key: "XAI_API_KEY",
        vendor_label: "xAI",
        wire_model_ids: &[],
    },
    Gateway {
        driver_id: "meta",
        harness_id: "codex",
        dialect: Dialect::OpenAiResponses,
        base_url: "https://api.meta.ai/v1",
        credential_env_key: "META_API_KEY",
        vendor_label: "Meta",
        wire_model_ids: &[],
    },
    Gateway {
        driver_id: "openrouter",
        harness_id: "codex",
        dialect: Dialect::OpenAiResponses,
        base_url: "https://openrouter.ai/api/v1",
        credential_env_key: "OPENROUTER_API_KEY",
        vendor_label: "OpenRouter",
        wire_model_ids: &[],
    },
];

/// `resolveCodevalancheApiKeyHarnessGateway`.
pub fn gateway(driver_id: &str) -> Option<&'static Gateway> {
    GATEWAYS.iter().find(|row| row.driver_id == driver_id)
}

/// `resolveCodevalancheApiKeyGatewayWireModelId`: the vendor's own id for the
/// selection, explicit, never a silent substitution.
pub fn wire_model_id(gateway: &Gateway, model_id: &str) -> String {
    let trimmed = codevalanche_ai_connections::trim_ecma(model_id);
    gateway
        .wire_model_ids
        .iter()
        .find(|(from, _)| *from == trimmed)
        .map_or(trimmed, |(_, to)| *to)
        .to_owned()
}

/// `buildCodevalancheGatewayModelClassPins`: Claude Code's own model classes
/// (main, small/fast, opus, sonnet, haiku) all name the vendor's id.
pub fn model_class_pins(model_id: &str) -> Vec<(&'static str, String)> {
    let model = codevalanche_ai_connections::trim_ecma(model_id);
    if model.is_empty() {
        return vec![];
    }
    [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ]
    .into_iter()
    .map(|name| (name, model.to_owned()))
    .collect()
}
