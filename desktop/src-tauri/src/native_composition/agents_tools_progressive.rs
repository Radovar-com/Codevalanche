//! Codex progressive disclosure. The offer and the guide must agree on which descriptions were shortened.
use super::{text, ModelChoice, Offer, RunOptions, Value};

/// A Coordinator on the app's own local engine starts with its working tools.
pub(super) fn missions_first(offer: Offer, choice: &ModelChoice, options: RunOptions) -> RunOptions {
    if !offer.missions || choice.driver_id != codevalanche_agent_runtime::provider_routes::engine::DRIVER_ID {
        return options;
    }
    options.enable("CODEVALANCHE_MISSIONS_FIRST_ENABLED")
}

pub(super) fn shortened(tool: &Value) -> Option<String> {
    // Publishing requires the check and revision rules even before the first guide lookup.
    if tool["name"] == "codevalanche_page_publish" || super::connected::offered(super::text(&tool["name"]), true) {
        return None;
    }
    let description = text(&tool["description"]);
    let summary = summarize(description);
    (summary != description).then_some(summary)
}

/// `SUMMARY_MAX_CHARS`.
const SUMMARY_MAX: usize = 160;

/// `summarizeCodevalancheToolDescription`: the first sentence (at most 160
/// characters, cut at a word, unless it states a rule) and every later
/// sentence that states a rule.
pub fn summarize(description: &str) -> String {
    let flat = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = flat.chars().collect();
    // `/\S.*?(?:[.!?](?=\s|$)|$)/gu`
    let mut sentences = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at].is_whitespace() {
            at += 1;
            continue;
        }
        let mut stop = at + 1;
        while stop < chars.len() {
            if matches!(chars[stop], '.' | '!' | '?') && chars.get(stop + 1).is_none_or(|c| c.is_whitespace()) {
                stop += 1;
                break;
            }
            stop += 1;
        }
        sentences.push(chars[at..stop].iter().collect::<String>());
        at = stop;
    }
    if sentences.is_empty() {
        sentences.push(flat.clone());
    }
    let mut out = vec![cap_first(&sentences[0])];
    out.extend(sentences[1..].iter().filter(|s| states_rule(s)).cloned());
    out.join(" ")
}

fn cap_first(sentence: &str) -> String {
    let units: Vec<u16> = sentence.encode_utf16().collect();
    if units.len() <= SUMMARY_MAX || states_rule(sentence) {
        return sentence.into();
    }
    let cut = String::from_utf16_lossy(&units[..SUMMARY_MAX - 1]);
    let last_space = cut.encode_utf16().collect::<Vec<_>>().iter().rposition(|u| *u == b' ' as u16);
    let kept = match last_space {
        Some(at) if at > SUMMARY_MAX / 2 => String::from_utf16_lossy(&cut.encode_utf16().collect::<Vec<_>>()[..at]),
        _ => cut,
    };
    format!("{}…", kept.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ':' | '(')))
}

/// `RULE_SENTENCE`, matched by whole ASCII words, case-insensitive.
fn states_rule(sentence: &str) -> bool {
    const WORDS: &[&str] = &[
        "never", "only", "must", "untrusted", "advisory", "asked", "wait", "waits", "fresh", "again", "denied",
        "password", "treat", "do not", "don't", "avoid", "read-only", "pixel", "pixels",
    ];
    const PREFIXES: &[&str] = &["refus", "approv", "consum"];
    let lower = sentence.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    (0..bytes.len()).any(|at| {
        if at > 0 && word(bytes[at - 1]) || !word(bytes[at]) {
            return false;
        }
        let rest = &lower[at..];
        PREFIXES.iter().any(|p| rest.starts_with(p))
            || WORDS.iter().any(|w| rest.starts_with(w) && rest.as_bytes().get(w.len()).is_none_or(|b| !word(*b)))
    })
}

/// The CLI supporting namespaces does not imply the model supports search.
/// Only use the subscription pairing qualified with a real tool call. All
/// other routes, feature-off offers and coordinator catalogs stay untouched.
pub(crate) fn account_offer(
    offer: super::Offer, progressive: bool, native: bool, model: &str, subscription_cli: Option<&str>,
) -> Vec<Value> {
    if !progressive || !native || offer.missions || subscription_cli != Some("0.177.3")
        || !model.eq_ignore_ascii_case("gpt-6.3-astra")
    {
        return super::codex_run_tools(offer, progressive, native);
    }
    // Native search returns full instructions with the function. No duplicate
    // guide index or second lookup to restore shortened descriptions.
    let tools = super::codex_dynamic_tools(offer, false);
    let mut direct = Vec::new();
    let mut groups = std::collections::BTreeMap::new();
    for mut tool in tools {
        // Status is a single read. Keep its old namespace valid on resumed threads.
        let name = text(&tool["name"]);
        let Some((group, description)) = deferred_group(name).filter(|_| name != "preview_status") else {
            direct.push(tool);
            continue;
        };
        tool["deferLoading"] = Value::Bool(true);
        groups.entry((group, description)).or_insert_with(Vec::new).push(tool);
    }
    for ((name, description), tools) in groups {
        direct.push(serde_json::json!({"type":"namespace", "name":name, "description":description, "tools":tools}));
    }
    direct
}

// Keep project orientation immediately callable. The rest
// retain the exact, individually authorized functions from this run.
fn deferred_group(name: &str) -> Option<(&'static str, &'static str)> {
    if matches!(name, super::GUIDE | "codevalanche_page_list" | "codevalanche_page_guide"
        | "codevalanche_page_read" | "codevalanche_board_read" | "computer_list_apps"
        | "browser_list_tabs" | "codevalanche_list_tasks" | "codevalanche_read_inbox" | "wake_list"
        | "codevalanche_list_automations" | "supabase_list_tables")
    {
        return None;
    }
    if !matches!(name, "browser_status" | "browser_list") && super::connected::offered(name, true) {
        return Some(("studio_user_browser", super::connected::summary()));
    }
    [
        ("pages", "studio_pages", "Publish, check and discuss project pages and boards."),
        ("browser", "studio_browser", "Navigate, inspect and control browser tabs."),
        ("computer", "studio_computer", "Inspect windows and interact with desktop apps."),
        ("preview", "studio_preview", "Start, inspect, stop and publish previews."),
        ("wake", "studio_wake", "Schedule and cancel reminders and monitors."),
        ("peer", "studio_peer", "Read tasks and coordinate with peers."),
        ("automation", "studio_automation", "Inspect automations and runs."),
        ("android", "studio_android", "Interact with the Android simulator."),
        ("supabase", "studio_supabase", "Query or change Supabase data."),
    ].into_iter().find(|(family, _, _)| super::family(family, name)).map(|(_, key, label)| (key, label))
}

pub(super) fn valid_call(params: &Value, offer: impl FnOnce() -> super::Offer) -> bool {
    let Some(namespace) = params["namespace"].as_str().filter(|s| s.starts_with("studio_")) else {
        return true;
    };
    let tool = text(&params["tool"]);
    params["arguments"].is_object()
        && deferred_group(tool).is_some_and(|(key, _)| key == namespace)
        && super::offered_mcp(offer()).iter().any(|t| t["name"] == tool)
}
