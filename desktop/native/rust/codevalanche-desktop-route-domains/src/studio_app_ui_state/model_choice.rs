//! The descriptive app-wide model choice (`lastModelChoicePreference`) and the
//! harness-default rules for the legacy scalar (`lastModelPreference.modelId`).
//!
//! Mirrors `CodevalancheModelPreferenceSchema` (lib/ai/codevalancheModelPreference.ts),
//! `decodeCodevalancheAgentDefaultChoice`, `CodevalancheModelChoiceSchema`,
//! `serializeCodevalancheRunModelChoice` and `isCodevalancheHarnessDefaultModelId`.
//! Parsing grants no native execution authority; the write checks only refuse.

use super::*;

pub(super) const FIELD: &str = "lastModelChoicePreference";
const HARNESS_DEFAULT_MODEL_ID: &str = "codevalanche-harness-default";
/// `CODEVALANCHE_PROVIDER_DRIVER_IDS` / `CODEVALANCHE_HARNESS_IDS`, read from
/// the one registry (`codevalanche-harness-registry`).
fn drivers() -> Vec<&'static str> {
    codevalanche_harness_registry::provider_driver_ids().iter().map(String::as_str).collect()
}
fn harnesses() -> Vec<&'static str> {
    codevalanche_harness_registry::ids().iter().map(String::as_str).collect()
}
const AGENT_DEFAULT_FIELDS: [&str; 8] = [
    "kind",
    "connectionId",
    "driverId",
    "harnessId",
    "harnessConnectionId",
    "nativeDefaultRef",
    "configurationRevision",
    "options",
];
const EXACT_FIELDS: [&str; 6] = [
    "connectionId",
    "driverId",
    "modelId",
    "harnessId",
    "harnessConnectionId",
    "options",
];
/// Native process doors with verified model-omission support.
const NATIVE_DEFAULT_DOORS: [(&str, &str); 7] = [
    ("anthropic-cli", "claude-code"),
    ("codex", "codex"),
    ("gemini", "gemini-cli"),
    ("acp", "acp"),
    ("opencode", "opencode"),
    ("pi", "pi"),
    ("muse", "muse"),
];

/// `CodevalancheModelPreferenceWriteError` codes, answered as HTTP 400.
pub(super) const CONFLICTING: &str = "conflicting_model_preferences";
pub(super) const ATTESTATION_REQUIRED: &str = "native_default_attestation_required";
const ROUTE_UNQUALIFIED: &str = "native_default_route_unqualified";
const INVALID_MODEL_CHOICE: &str = "invalid_model_choice";

fn is(value: Option<&J>, text: &str) -> bool {
    matches!(value, Some(J::String(units)) if *units == super::units(text))
}
fn one_of(value: Option<&J>, names: &[&str]) -> bool {
    names.iter().any(|name| is(value, name))
}
fn lowercase(value: &[u16]) -> Option<String> {
    String::from_utf16(value)
        .ok()
        .map(|text| text.to_lowercase())
}

/// True for the bare id and for any `<driver>:` spelling of it.
pub(super) fn is_harness_default_model_id(value: &[u16]) -> bool {
    let trimmed = trim(value);
    if trimmed.is_empty() {
        return false;
    }
    let bare = match trimmed.iter().position(|unit| *unit == b':' as u16) {
        Some(separator) => &trimmed[separator + 1..],
        None => &trimmed[..],
    };
    lowercase(bare).as_deref() == Some(HARNESS_DEFAULT_MODEL_ID)
}
fn is_auto_model_sentinel(value: &[u16]) -> bool {
    matches!(
        lowercase(&trim(value)).as_deref(),
        Some("auto" | "codevalanche-auto")
    )
}

/// Record decoding keeps opaque entries but never the `__proto__` own key.
fn record_entries(entries: &[(JsString, J)]) -> J {
    J::Object(
        entries
            .iter()
            .filter(|(key, _)| *key != units("__proto__"))
            .map(|(key, value)| (key.clone(), js_json::deep_clone(value)))
            .collect(),
    )
}

/// `decodeCodevalancheAgentDefaultChoice`: strict, and its output keeps only
/// the tuple (`nativeDefaultRef`, `configurationRevision` and
/// `harnessConnectionId` are checked, then dropped).
fn decode_agent_default(value: &J) -> Option<J> {
    let J::Object(entries) = value else {
        return None;
    };
    if !is(value.get("kind"), "agent_default")
        || entries
            .iter()
            .any(|(key, _)| !AGENT_DEFAULT_FIELDS.iter().any(|name| *key == units(name)))
    {
        return None;
    }
    let reference = |value: Option<&J>| matches!(value, Some(J::String(text)) if !text.is_empty() && text.len() <= 128 && trim(text) == *text);
    let connection = value.get("connectionId");
    let revision_ok = match value.get("configurationRevision") {
        None => true,
        Some(J::Number(number)) => {
            number.is_finite()
                && number.fract() == 0.0
                && number.abs() <= 9_007_199_254_740_991.0
                && *number > 0.0
        }
        Some(_) => false,
    };
    if !reference(connection)
        || !one_of(value.get("driverId"), &drivers())
        || !one_of(value.get("harnessId"), &harnesses())
        || value
            .get("nativeDefaultRef")
            .is_some_and(|value| !reference(Some(value)))
        || !revision_ok
        || value
            .get("harnessConnectionId")
            .is_some_and(|value| Some(value) != connection)
        || value
            .get("options")
            .is_some_and(|value| !matches!(value, J::Object(_)))
    {
        return None;
    }
    let mut fields = vec![
        ("kind", string("agent_default")),
        ("connectionId", connection?.clone()),
        ("driverId", value.get("driverId")?.clone()),
        ("harnessId", value.get("harnessId")?.clone()),
    ];
    if let Some(J::Object(options)) = value.get("options") {
        fields.push(("options", record_entries(options)));
    }
    Some(object(fields))
}

fn unrecognized_keys(path: &[J], keys: Vec<&JsString>) -> J {
    let mut message = units(if keys.len() == 1 {
        "Unrecognized key: "
    } else {
        "Unrecognized keys: "
    });
    for (index, key) in keys.into_iter().enumerate() {
        if index > 0 {
            message.extend(units(", "));
        }
        message.push(b'"' as u16);
        message.extend(key);
        message.push(b'"' as u16);
    }
    issue_units("unrecognized_keys", path.to_vec(), message)
}

/// Zod v4 lets these issues continue; any other issue aborts its union option.
fn continuable(issue: &J) -> bool {
    matches!(issue.get("code"), Some(J::String(code)) if ["too_small", "too_big", "unrecognized_keys"].iter().any(|name| *code == units(name)))
}

impl Validation {
    /// `CodevalancheModelChoiceSchema`: a strict object, strings untrimmed.
    fn exact_choice(&mut self, value: &J, path: &[J]) -> Option<J> {
        let J::Object(entries) = value else {
            self.issues
                .push(invalid_type("object", Some(value), path.to_vec()));
            return None;
        };
        let at = |name: &str| extended(path, string(name));
        let enumeration = |validation: &mut Validation, name: &str, names: &[&str]| {
            if !one_of(value.get(name), names) {
                validation
                    .issues
                    .push(issue("invalid_value", at(name), "Invalid enum value."));
            }
        };
        self.string(
            value.get("connectionId"),
            &at("connectionId"),
            false,
            1,
            128,
        );
        enumeration(self, "driverId", &drivers());
        self.string(value.get("modelId"), &at("modelId"), false, 1, 256);
        if value.get("harnessId").is_some() {
            enumeration(self, "harnessId", &harnesses());
        }
        if let Some(connection) = value.get("harnessConnectionId") {
            self.string(Some(connection), &at("harnessConnectionId"), false, 1, 128);
        }
        if let Some(options) = value.get("options") {
            if !matches!(options, J::Object(_)) {
                self.issues
                    .push(invalid_type("record", Some(options), at("options")));
            }
        }
        let unknown: Vec<&JsString> = entries
            .iter()
            .map(|(key, _)| key)
            .filter(|key| !EXACT_FIELDS.iter().any(|name| **key == units(name)))
            .collect();
        if !unknown.is_empty() {
            self.issues.push(unrecognized_keys(path, unknown));
        }
        if !self.issues.is_empty() {
            return None;
        }
        Some(J::Object(
            EXACT_FIELDS
                .iter()
                .filter_map(|name| {
                    let value = value.get(name)?;
                    Some((
                        units(name),
                        match value {
                            J::Object(options) => record_entries(options),
                            other => other.clone(),
                        },
                    ))
                })
                .collect(),
        ))
    }

    /// `CodevalancheRunModelChoiceSchema`: the agent default decoder, then the
    /// exact schema. Only an exact attempt whose issues all continue reports
    /// them; otherwise the union answers one `invalid_union`.
    fn run_model_choice(&mut self, value: Option<&J>, path: &[J]) -> Option<J> {
        if let Some(choice) = value.and_then(decode_agent_default) {
            return Some(choice);
        }
        let mut exact = Validation::default();
        let parsed = match value {
            Some(value) => exact.exact_choice(value, path),
            None => {
                exact
                    .issues
                    .push(invalid_type("object", None, path.to_vec()));
                None
            }
        };
        self.schema_exception |= exact.schema_exception;
        if parsed.is_some() {
            return parsed;
        }
        if exact.issues.iter().all(continuable) {
            self.issues.extend(exact.issues);
        } else {
            self.issues
                .push(issue("invalid_union", path.to_vec(), "Invalid input"));
        }
        None
    }

    /// `CodevalancheModelPreferenceSchema.nullable()`.
    pub(super) fn model_choice_preference(&mut self, value: &J, path: &[J]) -> Option<J> {
        if matches!(value, J::Null) {
            return Some(J::Null);
        }
        let J::Object(entries) = value else {
            self.issues
                .push(invalid_type("object", Some(value), path.to_vec()));
            return None;
        };
        let before = self.issues.len();
        let choice = self.run_model_choice(
            value.get("modelChoice"),
            &extended(path, string("modelChoice")),
        );
        let effort = match value.get("reasoningEffort") {
            Some(J::Null) => Some(J::Null),
            effort => self.string(
                effort,
                &extended(path, string("reasoningEffort")),
                true,
                1,
                64,
            ),
        };
        let unknown: Vec<&JsString> = entries
            .iter()
            .map(|(key, _)| key)
            .filter(|key| **key != units("modelChoice") && **key != units("reasoningEffort"))
            .collect();
        if !unknown.is_empty() {
            self.issues.push(unrecognized_keys(path, unknown));
        }
        match (choice, effort) {
            (Some(choice), Some(effort)) if self.issues.len() == before => Some(object(vec![
                ("modelChoice", choice),
                ("reasoningEffort", effort),
            ])),
            (choice, _) => {
                // Opaque options may nest deeply: never drop them recursively.
                choice.map(js_json::discard);
                None
            }
        }
    }
}

/// Stored documents: `.nullable().optional().catch(null)`. An absent field
/// stays absent; an unreadable one reads as null; a coercion exception is not
/// an issue and still fails the read.
pub(super) fn normalize_stored(value: &J, validation: &mut Validation) -> J {
    let mut scratch = Validation::default();
    let parsed = scratch.model_choice_preference(value, &[]);
    validation.schema_exception |= scratch.schema_exception;
    parsed
        .filter(|_| scratch.issues.is_empty())
        .unwrap_or(J::Null)
}

/// `serializeCodevalancheModelPreference` without an attestation: the write
/// refusals of a preference that already passed the schema.
pub(super) fn check_write(preference: &J) -> Result<(), &'static str> {
    let Some(choice) = preference.get("modelChoice") else {
        return Err(INVALID_MODEL_CHOICE);
    };
    let driver = choice.get("driverId");
    let harness = choice.get("harnessId");
    if choice.get("kind").is_some() {
        return if NATIVE_DEFAULT_DOORS
            .iter()
            .any(|(d, h)| is(driver, d) && is(harness, h))
        {
            Ok(())
        } else {
            Err(ROUTE_UNQUALIFIED)
        };
    }
    let Some(J::String(model)) = choice.get("modelId") else {
        return Err(INVALID_MODEL_CHOICE);
    };
    if !is_harness_default_model_id(model) {
        // Gemini's own `--model auto` is a genuine native alias.
        let gemini_auto =
            *model == units("auto") && is(driver, "gemini") && is(harness, "gemini-cli");
        return if is_auto_model_sentinel(model) && !gemini_auto {
            Err(INVALID_MODEL_CHOICE)
        } else {
            Ok(())
        };
    }
    // A driver-local id never nests a qualified spelling.
    if *model != units(HARNESS_DEFAULT_MODEL_ID) {
        return Err(INVALID_MODEL_CHOICE);
    }
    Err(ATTESTATION_REQUIRED)
}

/// Rollback dual write: 1.0.1 reads only the legacy scalar, so an exact choice
/// is mirrored there as `<driver>:<model>`; a model-less choice writes null.
pub(super) fn legacy_mirror(preference: &J) -> J {
    let Some(choice) = preference.get("modelChoice") else {
        return J::Null;
    };
    if is(choice.get("kind"), "agent_default") {
        return J::Null;
    }
    let (Some(J::String(driver)), Some(J::String(model))) =
        (choice.get("driverId"), choice.get("modelId"))
    else {
        return J::Null;
    };
    if trim(model).is_empty() || is_harness_default_model_id(model) {
        return J::Null;
    }
    let mut qualified = driver.clone();
    qualified.push(b':' as u16);
    qualified.extend(model);
    object(vec![
        ("modelId", J::String(qualified)),
        (
            "reasoningEffort",
            preference
                .get("reasoningEffort")
                .cloned()
                .unwrap_or(J::Null),
        ),
    ])
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod registry_ids {
    /// The lists this file declared by hand until 1.1.36.
    const DRIVERS_1_1_36: [&str; 20] = [
        "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "openrouter", "creator-local",
        "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "acp", "opencode", "pi", "muse",
    ];
    const HARNESSES_1_1_36: [&str; 10] = ["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "acp", "opencode", "pi", "muse"];

    #[test]
    fn the_registry_lists_the_same_ids_in_the_same_order() {
        assert_eq!(super::drivers(), DRIVERS_1_1_36);
        assert_eq!(super::harnesses(), HARNESSES_1_1_36);
    }
}
