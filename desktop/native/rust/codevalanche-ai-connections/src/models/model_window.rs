//! How much text a cloud model takes, and who says so: the one answer.
//!
//! The model list (`details::window`) and the move of a conversation to another
//! model (`handoff_window` in codevalanche-agent-runtime) both ask here. Each
//! used to keep its own list, and they disagreed: GPT-5.4 on an OpenAI key was
//! 258 400 on screen and 400 000 in the move, a newer Codex model the other way
//! round, and only the screen read the signed list from the network.
//!
//! In order: the harness's own live number, what it reported for this model
//! before, the number it ships itself, the declared rows (the shipped list with
//! the signed one over it), the harness's default.
use super::catalog;
use crate::harness::{classify_selection, is_local_driver, Selection};
use crate::Context;
use serde_json::Value;
use std::{path::Path, sync::LazyLock};

/// `learned-model-windows.json` in the desktop user-data dir.
pub const LEARNED_STORE: &str = "learned-model-windows.json";
const LEARNED_MAX_STORE_BYTES: u64 = 64 * 1024;
const MAX_TOKENS: u64 = 100_000_000;
/// Claude Code's own default window.
const CLAUDE_CODE_DEFAULT: u64 = 200_000;
const CODEX_DEFAULT_PERCENT: u64 = 95;

/// Where the window came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowOrigin {
    Native,
    Learned,
    HarnessDefault,
    Catalog,
    Estimate,
}

struct CodexModels {
    /// Slug and the window Codex itself budgets for it.
    rows: Vec<(String, u64)>,
    /// The window of a slug Codex does not know.
    default: u64,
}
static CODEX: LazyLock<CodexModels> = LazyLock::new(|| {
    let metadata: Value = crate::json_compat::from_str(include_str!(
        "../../../../../../lib/desktop/codexCliLocalEngineFallbackMetadata.generated.json"
    ))
    .unwrap_or_default();
    let budget = |row: &Value| {
        let percent = row["effective_context_window_percent"].as_u64().filter(|p| *p > 0).unwrap_or(CODEX_DEFAULT_PERCENT);
        row["context_window"].as_u64().map(|window| window * percent.min(100) / 100)
    };
    CodexModels {
        rows: metadata["nativeCatalog"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| Some((row["slug"].as_str()?.to_owned(), budget(row)?)))
            .collect(),
        default: budget(&metadata["model"]).unwrap_or_default(),
    }
});

/// The canonical driver and the model, when the id names one model.
fn qualified(id: &str) -> Option<(String, String)> {
    match classify_selection(id) {
        Selection::Qualified { driver_id, model_id } => Some((driver_id, model_id)),
        _ => None,
    }
}

/// The drivers whose window the harness knows itself.
fn native_drivers(harness: &str) -> Option<&'static [&'static str]> {
    match harness {
        "claude-code" => Some(&["anthropic", "anthropic-cli"]),
        "codex" => Some(&["codex", "openai"]),
        _ => None,
    }
}
/// Whether this harness runs this driver's models at a window of its own.
pub fn is_native_route(harness: &str, driver: &str) -> bool {
    native_drivers(harness).is_some_and(|drivers| {
        qualified(&format!("{driver}:model")).is_some_and(|(driver, _)| drivers.contains(&driver.as_str()))
    })
}

/// The declared window of each model.
pub struct DeclaredWindows(Vec<(String, String, u64)>);
impl DeclaredWindows {
    /// The rows of a declarations document (`models[].declaredWindowTokens`).
    pub(super) fn of(declarations: &Value) -> Self {
        Self(
            declarations["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| {
                    let (driver, model) = qualified(row["id"].as_str()?)?;
                    Some((driver, model, row["declaredWindowTokens"].as_u64().filter(|n| *n > 0)?))
                })
                .collect(),
        )
    }
    /// The list this build ships.
    pub fn shipped() -> Self {
        Self::of(&shipped())
    }
    /// The shipped list with the accepted signed one over it, as the model list reads them.
    pub fn current(ctx: &Context) -> Self {
        let mut declarations = shipped();
        catalog::overlay(ctx, &mut declarations);
        Self::of(&declarations)
    }
    /// The model's own row, then the same model on the other Anthropic route,
    /// then the newest known version of the same Claude family.
    fn find(&self, driver: &str, model: &str) -> Option<u64> {
        let anthropic = |driver: &str| driver == "anthropic" || driver == "anthropic-cli";
        let exact = self.0.iter().find(|(d, m, _)| d == driver && m == model);
        let row = exact.or_else(|| {
            anthropic(driver).then(|| {
                self.0.iter().find(|(d, m, _)| anthropic(d) && m == model).or_else(|| {
                    let (family, _) = claude_version(model)?;
                    self.0
                        .iter()
                        .filter(|(d, _, _)| anthropic(d))
                        .filter_map(|row| Some((claude_version(&row.1)?, row)))
                        .filter(|((other, _), _)| *other == family)
                        .max_by(|((_, a), x), ((_, b), y)| a.cmp(b).then((x.0 == driver).cmp(&(y.0 == driver))))
                        .map(|(_, row)| row)
                })
            })?
        })?;
        Some(row.2)
    }
}
fn shipped() -> Value {
    static SHIPPED: LazyLock<Value> = LazyLock::new(|| {
        crate::json_compat::from_str(include_str!("shipped-catalog.json")).unwrap_or_default()
    });
    crate::json_compat::clone_iterative(&SHIPPED)
}
/// `claude-opus-5-6` is version 5.6 of `opus`; a trailing release date is left out.
fn claude_version(model: &str) -> Option<(&str, Vec<u32>)> {
    let mut parts = model.strip_prefix("claude-")?.split('-');
    let family = parts.next()?;
    let version = parts.map_while(|part| (part.len() < 8).then(|| part.parse().ok())?).collect::<Vec<_>>();
    (!version.is_empty()).then_some((family, version))
}

/// The number the harness ships itself for a model, whatever a list says.
fn harness_own(harness: &str, id: &str, driver: &str, model: &str) -> Option<u64> {
    match harness {
        "codex" if native_drivers(harness)?.contains(&driver) => {
            CODEX.rows.iter().find(|(slug, _)| slug == model).map(|(_, window)| *window)
        }
        // Claude Code names the one-million variant of a model this way.
        "claude-code" => crate::trim_ecma(id).to_lowercase().ends_with("[1m]").then_some(1_000_000),
        // Gemini CLI 0.63.0 `tokenLimit`.
        "gemini-cli" if driver == "gemini" => Some(match model {
            "gemma-4-31b-it" | "gemma-4-26b-a4b-it" => 256_000,
            _ => 1_048_576,
        }),
        _ => None,
    }
}
/// The window the harness gives a cloud model nobody told it about.
fn harness_default(harness: &str, driver: &str) -> Option<u64> {
    if is_local_driver(driver) {
        return None;
    }
    match harness {
        "claude-code" => Some(CLAUDE_CODE_DEFAULT),
        "codex" => Some(CODEX.default),
        _ => None,
    }
}

/// The one answer. `live` is the harness's own number for this run or a loaded
/// local engine's; `learned` is what the harness reported before.
pub fn resolve(declared: &DeclaredWindows, id: &str, harness: &str, live: Option<u64>, learned: Option<u64>) -> (Option<u64>, WindowOrigin) {
    let usable = |tokens: Option<u64>| tokens.filter(|n| *n > 0 && *n <= 9_007_199_254_740_991);
    if let Some(tokens) = usable(live) {
        return (Some(tokens), WindowOrigin::Native);
    }
    if let Some(tokens) = usable(learned) {
        return (Some(tokens), WindowOrigin::Learned);
    }
    let Some((driver, model)) = qualified(id) else { return (None, WindowOrigin::Estimate) };
    if let Some(tokens) = harness_own(harness, id, &driver, &model) {
        return (Some(tokens), WindowOrigin::Native);
    }
    let default = harness_default(harness, &driver);
    match declared.find(&driver, &model) {
        // A row that only repeats the harness's default is that default, not an estimate.
        Some(tokens) if Some(tokens) != default => (Some(tokens), WindowOrigin::Catalog),
        _ if default.is_some() => (default, WindowOrigin::HarnessDefault),
        _ => (None, WindowOrigin::Estimate),
    }
}

/// What this harness last reported for this model on a route of its own, from
/// the learned store. Never fails: what it cannot vouch for reads as `None`.
pub fn learned(store: &Path, harness: &str, id: &str) -> Option<u64> {
    let key = |harness: &str, id: &str| -> Option<String> {
        let (driver, model) = qualified(id)?;
        let key = format!("{driver}:{model}");
        (native_drivers(harness)?.contains(&driver.as_str()) && key.encode_utf16().count() <= 256).then_some(key)
    };
    let wanted = key(harness, id)?;
    if std::fs::metadata(store).ok()?.len() > LEARNED_MAX_STORE_BYTES {
        return None;
    }
    let document: Value = crate::json_compat::from_str(&std::fs::read_to_string(store).ok()?).ok()?;
    if document["format"] != "codevalanche.desktop.learned_model_windows.v1" {
        return None;
    }
    let tokens = |value: &Value| value.as_u64().filter(|n| (1..=MAX_TOKENS).contains(n));
    document["entries"].as_array()?.iter().find_map(|row| {
        let model = row["modelId"].as_str()?;
        let window = tokens(&row["windowTokens"])?;
        let output_known = row.get("maxOutputTokens").is_some_and(|v| v.is_null() || tokens(v).is_some());
        let dated = row["observedAt"].as_str().is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok());
        (row["harnessId"] == harness && model == wanted && output_known && dated).then_some(window)
    })
}

#[cfg(all(test, feature = "connections"))]
#[path = "model_window_tests.rs"]
mod tests;
