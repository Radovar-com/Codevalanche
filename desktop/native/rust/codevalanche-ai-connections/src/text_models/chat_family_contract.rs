//! The three contract tables of the chat-completions family of the text route:
//! DeepSeek (`deepseekModelContract.ts`, `deepseekChatCompletionsRuntime.ts`),
//! Moonshot (`moonshotModelContract.ts`, `moonshotChatCompletionsRuntime.ts`)
//! and Meta (`metaModelContract.ts`, `metaChatCompletionsRuntime.ts`). One
//! runtime speaks to all three ([`super::chat_family`]); what differs between
//! them is data and is kept here: the fixed endpoint, the credential's name,
//! the models each serves, the output-limit field, the reasoning rules, the
//! sentences of every refusal and the usage fields each provider's parser reads.
use crate::trim_ecma;

/// One model a family serves: Codevalanche's selection id, the id sent on the
/// wire and the ceiling of the output limit.
pub(super) struct Model {
    pub selected: &'static str,
    pub wire: &'static str,
    pub ceiling: u64,
    /// Whether the route can answer in `reasoning_content` instead of `content`
    /// (and so drops a sampling temperature it was given).
    pub reasons: bool,
}

/// What names the model's thinking in an answerless turn.
pub(super) enum Subject {
    /// A fixed name (`Kimi`, `Muse Spark`).
    Named(&'static str),
    /// The model's wire id, with the billing note DeepSeek adds.
    WireModelBilled,
}

/// How a family's usage parser reads the counts and whether its result passes
/// through the capability registry's door (which drops a report without any
/// token count) or is read directly.
pub(super) struct UsageRules {
    /// The cache-read field read first (DeepSeek's own spelling, Moonshot's flat one).
    pub cache_field: &'static str,
    /// Reads `completion_tokens_details.reasoning_tokens`.
    pub reasoning_tokens: bool,
    /// `parseCodevalancheProviderReportedUsage` (true) or the parser called directly (false).
    pub through_door: bool,
}

pub(super) struct Family {
    /// The provider id: the prefix of every error code.
    pub provider: &'static str,
    /// The name the sentences use (`DeepSeek`).
    pub label: &'static str,
    pub error_name: &'static str,
    pub endpoint: &'static str,
    /// The legacy environment variable of the key.
    pub env_var: &'static str,
    /// The wire field of the output limit.
    pub limit_field: &'static str,
    /// Whether an HTTP 402 has its own refusal (an account without balance).
    pub balance_refusal: bool,
    /// DeepSeek sends a temperature the model can honour; the other two never send one.
    pub temperature_by_model: bool,
    pub subject: Subject,
    pub usage: UsageRules,
    /// How the route refuses a model that is not its own.
    model_refusal: fn(&str) -> String,
    /// `<provider>_reasoning_unsupported`: the sentence.
    pub reasoning_refusal: &'static str,
    /// The sentence a transcript turn with empty content is refused with (after its label).
    empty_content: &'static str,
    resolve: fn(&str) -> Option<&'static Model>,
}

impl Family {
    pub(super) fn code(&self, reason: &str) -> String {
        format!("{}_{reason}", self.provider)
    }
    /// `<code>: <detail>`: the message of every error of the family.
    pub(super) fn message(&self, reason: &str, detail: &str) -> String {
        format!("{}: {detail}", self.code(reason))
    }
    pub(super) fn model_refusal(&self, model_id: &str) -> String {
        (self.model_refusal)(model_id)
    }
    pub(super) fn resolve(&self, model_id: &str) -> Option<&'static Model> {
        (self.resolve)(model_id)
    }
    pub(super) fn text_only(&self) -> String {
        format!("The Codevalanche {} route accepts text prompts only.", self.label)
    }
    pub(super) fn structured_output(&self) -> String {
        format!("The Codevalanche {} route does not expose structured output.", self.label)
    }
    pub(super) fn plain_text_only(&self) -> String {
        format!("The Codevalanche {} route publishes plain text only.", self.label)
    }
    pub(super) fn key_missing(&self) -> String {
        format!("{} is missing. Add a {} API key in Desktop settings.", self.env_var, self.label)
    }
    pub(super) fn network(&self) -> String {
        format!("{} request failed before a response was received.", self.label)
    }
    pub(super) fn empty_turn(&self, label: &str) -> String {
        format!("{label} has empty content; {}", self.empty_content)
    }
    pub(super) fn no_messages(&self) -> String {
        format!("A {} transcript must contain at least one message.", self.label)
    }
    pub(super) fn text_array_only(&self) -> String {
        format!("The {} transcript accepts a text prompt or a text message array only.", self.label)
    }
    /// `create<Provider>HttpError`: the reason, the sentence and the status.
    pub(super) fn http(&self, status: u16) -> (&'static str, String) {
        let label = self.label;
        match status {
            401 | 403 => ("auth_rejected", format!("{label} rejected the API credential. Update the {label} API key in Desktop settings.")),
            402 if self.balance_refusal => ("insufficient_balance", format!("The {label} account has insufficient balance. Top up the {label} account to continue.")),
            429 => ("rate_limited", format!("{label} rate-limited the selected request. Retry it explicitly later.")),
            500.. => ("service_unavailable", format!("{label} could not complete the selected request.")),
            _ => ("http_error", format!("{label} rejected the selected request with HTTP {status}.")),
        }
    }
    /// The turn produced no answer: what it carried decides the refusal.
    pub(super) fn answerless(&self, reasoning: &str, surface: &str, model: &Model) -> (&'static str, String) {
        let label = self.label;
        if trim_ecma(reasoning).is_empty() {
            return ("response_invalid", format!("{label} {surface} did not include visible text output."));
        }
        let tail = match self.subject {
            Subject::Named(name) => format!("{name} spent the turn thinking and produced nothing to show."),
            Subject::WireModelBilled => format!("{} spent the turn thinking and produced nothing to show. The tokens were still generated and billed.", model.wire),
        };
        ("reasoning_only_response", format!("{label} {surface} carried reasoning but no answer text; {tail}"))
    }
    pub(super) fn terminal_mismatch(&self, wire: &str, model: &Model) -> String {
        format!("{} terminal model \"{wire}\" differs from selected model \"{}\".", self.label, model.selected)
    }
    pub(super) fn output_limit(&self, model: &Model) -> String {
        if self.provider == "deepseek" {
            format!("{} must be an integer between 1 and {} for {}.", self.limit_field, model.ceiling, model.wire)
        } else {
            format!("{} must be an integer between 1 and {}.", self.limit_field, model.ceiling)
        }
    }
}

// ---------------------------------------------------------------------------
// The tables.
// ---------------------------------------------------------------------------

const MOONSHOT_MODELS: [Model; 1] = [Model { selected: "moonshot:kimi-k3", wire: "kimi-k3", ceiling: 1_048_576, reasons: true }];
const META_MODELS: [Model; 1] = [Model { selected: "meta:muse-spark-1.3", wire: "muse-spark-1.3", ceiling: 1_048_576, reasons: true }];
const DEEPSEEK_MODELS: [Model; 2] = [
    Model { selected: "deepseek:deepseek-flash", wire: "deepseek-flash", ceiling: 384_000, reasons: true },
    Model { selected: "deepseek:deepseek-v4-pro", wire: "deepseek-v4-pro", ceiling: 384_000, reasons: true },
];

/// `resolveDeepSeekModel`: the id trimmed and lower-cased, the two retired ids
/// read as Flash, then an exact match; nothing is served by its nearest entry.
fn deepseek_model(model_id: &str) -> Option<&'static Model> {
    let normalized = trim_ecma(model_id).to_lowercase();
    let resolved = match normalized.as_str() {
        "deepseek:deepseek-chat" | "deepseek:deepseek-reasoner" => "deepseek:deepseek-flash",
        other => other,
    };
    DEEPSEEK_MODELS.iter().find(|model| model.selected == resolved)
}
/// The other two serve one model, matched exactly (no trim, no case folding).
fn only(models: &'static [Model; 1], model_id: &str) -> Option<&'static Model> {
    models.iter().find(|model| model.selected == model_id)
}
fn moonshot_model(model_id: &str) -> Option<&'static Model> {
    only(&MOONSHOT_MODELS, model_id)
}
fn meta_model(model_id: &str) -> Option<&'static Model> {
    only(&META_MODELS, model_id)
}

pub(super) static MOONSHOT: Family = Family {
    provider: "moonshot",
    label: "Moonshot",
    error_name: "MoonshotChatCompletionsError",
    endpoint: "https://api.moonshot.ai/v1/chat/completions",
    env_var: "MOONSHOT_API_KEY",
    limit_field: "max_completion_tokens",
    balance_refusal: false,
    temperature_by_model: false,
    subject: Subject::Named("Kimi"),
    usage: UsageRules { cache_field: "cached_tokens", reasoning_tokens: false, through_door: true },
    model_refusal: |id| format!("Model \"{id}\" is not the fixed Moonshot Kimi K3 route."),
    reasoning_refusal: "Codevalanche reasoning controls are not mapped for Moonshot Kimi K3; it runs at the vendor default reasoning effort.",
    empty_content: "Moonshot documents that content must not be empty.",
    resolve: moonshot_model,
};

pub(super) static META: Family = Family {
    provider: "meta",
    label: "Meta",
    error_name: "MetaChatCompletionsError",
    endpoint: "https://api.meta.ai/v1/chat/completions",
    env_var: "META_API_KEY",
    limit_field: "max_completion_tokens",
    balance_refusal: false,
    temperature_by_model: false,
    subject: Subject::Named("Muse Spark"),
    usage: UsageRules { cache_field: "cached_tokens", reasoning_tokens: false, through_door: true },
    model_refusal: |id| format!("Model \"{id}\" is not the fixed Meta Muse Spark route."),
    reasoning_refusal: "Codevalanche reasoning controls are not mapped for Meta Muse Spark; it reasons at the vendor default.",
    empty_content: "Codevalanche does not dispatch an empty turn to Meta.",
    resolve: meta_model,
};

pub(super) static DEEPSEEK: Family = Family {
    provider: "deepseek",
    label: "DeepSeek",
    error_name: "DeepSeekChatCompletionsError",
    endpoint: "https://api.deepseek.com/v1/chat/completions",
    env_var: "DEEPSEEK_API_KEY",
    limit_field: "max_tokens",
    balance_refusal: true,
    temperature_by_model: true,
    subject: Subject::WireModelBilled,
    usage: UsageRules { cache_field: "prompt_cache_hit_tokens", reasoning_tokens: true, through_door: false },
    model_refusal: |id| format!("Model \"{id}\" is not a Codevalanche DeepSeek route."),
    reasoning_refusal: "Codevalanche reasoning controls are not mapped for DeepSeek; its thinking mode sets its own reasoning depth.",
    empty_content: "DeepSeek's chat-completions surface rejects an empty content field.",
    resolve: deepseek_model,
};

/// The family a provider id belongs to.
pub(super) fn of(provider: &str) -> Option<&'static Family> {
    match provider {
        "moonshot" => Some(&MOONSHOT),
        "meta" => Some(&META),
        "deepseek" => Some(&DEEPSEEK),
        _ => None,
    }
}
