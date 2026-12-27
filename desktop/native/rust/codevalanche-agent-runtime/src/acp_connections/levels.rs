//! The reasoning levels a connected agent announces, model by model.
//!
//! Nothing here names a level of its own: ids and names are the ones the
//! person's program answered with. ACP agents announce them as the session's
//! `thought_level` selector, which describes the model in use; OpenCode lists
//! them on each model. The setup check keeps them under `thoughtLevels`:
//! `{ "<model id>": { "current", "options": [{ "value", "name" }] } }`.
use super::policy::{selector_values, text256};
use serde_json::{json, Map, Value};

pub const KEY: &str = "thoughtLevels";
const MAX_LEVELS: usize = 16;
/// The longest level id a saved run reads back (`reasoningEffort`).
const MAX_ID: usize = 40;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Levels {
    /// The level the agent itself is on when it takes this model.
    pub current: Option<String>,
    /// `(id, the agent's name for it)`, from the shortest thinking to the longest.
    pub options: Vec<(String, String)>,
}

/// The session's selector of one category, when it is one a client can set.
pub(crate) fn selector<'a>(options: &'a Value, category: &str) -> Option<&'a Value> {
    options
        .as_array()?
        .iter()
        .take(128)
        .find(|option| option["category"] == category)
        .filter(|option| option["type"] == "select" && text256(&option["id"]).is_some())
}

/// What a `thought_level` selector says, in the shape kept under [`KEY`].
/// `None` when it leaves nothing to choose.
pub(crate) fn from_selector(selector: &Value) -> Option<Value> {
    let options: Vec<Value> = selector_values(selector, MAX_LEVELS)
        .into_iter()
        .map(|(value, name)| json!({"value": value, "name": name}))
        .collect();
    let levels = json!({"current": selector["currentValue"], "options": options});
    read(&levels).map(|_| levels)
}

/// OpenCode's own list: the `variants` of a model.
pub(crate) fn from_variants(variants: &Value) -> Option<Value> {
    let options: Vec<Value> = variants
        .as_object()?
        .iter()
        .filter(|(_, variant)| variant["disabled"] != true)
        .map(|(id, _)| json!({"value": id, "name": id}))
        .collect();
    let levels = json!({"current": null, "options": options});
    read(&levels).map(|_| levels)
}

fn read(levels: &Value) -> Option<Levels> {
    let mut options: Vec<(String, String)> = vec![];
    for option in levels["options"].as_array()?.iter().take(MAX_LEVELS) {
        let Some(id) = text256(&option["value"]).filter(|id| id.encode_utf16().count() <= MAX_ID) else {
            continue;
        };
        if options.iter().any(|(seen, _)| seen == id) {
            continue;
        }
        options.push((id.to_owned(), text256(&option["name"]).unwrap_or(id).to_owned()));
    }
    if options.len() < 2 {
        return None;
    }
    // Agents list them in either direction (Grok starts from the longest).
    // Words this list does not know keep the agent's own order.
    if options.iter().all(|(id, _)| rank(id).is_some()) {
        options.sort_by_key(|(id, _)| rank(id));
    }
    let current = levels["current"].as_str().filter(|id| options.iter().any(|(seen, _)| seen == id)).map(str::to_owned);
    Some(Levels { current, options })
}

fn rank(id: &str) -> Option<usize> {
    ["off", "none", "minimal", "low", "light", "medium", "on", "high", "xhigh", "max", "ultra"]
        .iter()
        .position(|known| *known == id)
}

fn legacy_ids(probe: &Value) -> Vec<&str> {
    probe["models"]["availableModels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| model["modelId"].as_str())
        .collect()
}

/// `agy` answers with both of ACP's lists, and its older one names every model
/// together with every level (`<model>-<level>`). Its current entry proves the
/// spelling and each entry has to read that way, or nothing is taken from it.
fn from_older_list(probe: &Value) -> Option<Map<String, Value>> {
    let model = selector(&probe["configOptions"], "model")?;
    let thought = selector(&probe["configOptions"], "thought_level")?;
    let (current_model, current_level) = (model["currentValue"].as_str()?, thought["currentValue"].as_str()?);
    if probe["models"]["currentModelId"] != format!("{current_model}-{current_level}") {
        return None;
    }
    let levels = selector_values(thought, MAX_LEVELS);
    let listed = legacy_ids(probe);
    let mut understood = 0;
    let mut out = Map::new();
    for (id, _) in selector_values(model, 512) {
        let Some(id) = text256(&id) else { continue };
        let own: Vec<Value> = levels
            .iter()
            .filter(|(value, _)| value.as_str().is_some_and(|level| listed.contains(&format!("{id}-{level}").as_str())))
            .map(|(value, name)| json!({"value": value, "name": name}))
            .collect();
        understood += own.len() + usize::from(listed.contains(&id));
        let current = if id == current_model { json!(current_level) } else { Value::Null };
        out.insert(id.to_owned(), json!({"current": current, "options": own}));
    }
    (understood == listed.len()).then_some(out)
}

/// Whether the levels of the other models are known only by asking the session
/// for each of them. A program this app knows is asked even when the model in
/// use has no levels; another one only when it announced some.
pub(crate) fn unread(probe: &Value, known_program: bool) -> bool {
    let options = &probe["configOptions"];
    probe.get(KEY).is_none()
        && selector(options, "model").is_some()
        && (known_program || selector(options, "thought_level").is_some())
        && from_older_list(probe).is_none()
}

/// The levels of one model (the agent's own id, without the app's prefix).
pub fn observed(probe: &Value, model_id: &str) -> Option<Levels> {
    if let Some(kept) = probe.get(KEY) {
        return read(&kept[model_id]);
    }
    if let Some(listed) = from_older_list(probe) {
        return read(listed.get(model_id)?);
    }
    let options = &probe["configOptions"];
    if selector(options, "model")?["currentValue"] != model_id {
        return None;
    }
    read(&from_selector(selector(options, "thought_level")?)?)
}

/// Whether the agent announced this level for this model.
pub fn offers(probe: &Value, model_id: &str, level: &str) -> bool {
    observed(probe, model_id).is_some_and(|levels| levels.options.iter().any(|(id, _)| id == level))
}
