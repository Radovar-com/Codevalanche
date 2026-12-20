#![allow(dead_code)]
#[path = "../../../../desktop/native/rust/browser-runtime/src/evidence.rs"]
mod evidence;
use codevalanche_browser_data::Utf16String;
use serde::Deserialize;
use serde_json::{json, Value};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    binding: Value,
    title: String,
    console: Vec<Utf16String>,
    network: Vec<Utf16String>,
    screenshot_sha256: Option<String>,
    reserved: usize,
    receipt: Value,
    observation: Value,
    run_key: Option<String>,
    launch_id: Option<String>,
    timestamp: i64,
    sequence: u64,
    unique_id: String,
}
pub fn probe(line: &str) -> Value {
    let p: Probe = serde_json::from_str(line).unwrap();
    let c = evidence::bound_content_raw_title(
        &p.binding,
        &Utf16String::from_unicode(&p.title),
        &p.console,
        &p.network,
        p.screenshot_sha256.as_deref(),
        p.reserved,
    );
    let parsed =
        evidence::parse_observation(&serde_json::to_string(&p.observation).unwrap()).unwrap();
    json!({"v1":String::from_utf8(evidence::serialize_v1(&c)).unwrap(),"v2":evidence::serialize_v2(&c,&p.receipt).ok().map(|bytes|String::from_utf8(bytes).unwrap()),"hash":evidence::content_sha256(&c),"observation":String::from_utf8(evidence::serialize_parsed_observation_raw_fields(&parsed,&p.observation,&p.console,&p.network,None,&[]).unwrap()).unwrap(),"screenshotName":evidence::screenshot_name(p.run_key.as_deref(),p.launch_id.as_deref(),p.timestamp,&p.unique_id),"artifactName":evidence::artifact_name(p.run_key.as_deref(),p.launch_id.as_deref().unwrap_or(""),p.timestamp,p.sequence)})
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParsedProbe {
    raw: String,
    console: Vec<Utf16String>,
    network: Vec<Utf16String>,
    max_text: Option<usize>,
    extra: Value,
    binding: Value,
}
pub fn parsed_probe(line: &str) -> Value {
    let p: ParsedProbe = serde_json::from_str(line).unwrap();
    let parsed = evidence::parse_observation(&p.raw).unwrap();
    let mut patched = parsed.value.clone();
    if let Some(extra) = p.extra.as_object() {
        for (key, value) in extra {
            patched[key] = value.clone();
        }
    }
    let count = patched["interactiveElements"]
        .as_array()
        .map_or(0, Vec::len);
    for index in 0..count {
        if parsed.selector_json(index).is_some() {
            patched["interactiveElements"][index]["ref"] = json!(format!("e{}", index + 1));
        }
    }
    let visible = p
        .max_text
        .map(|max| evidence::truncate_text(&parsed.visible_text, max));
    let c = evidence::bound_content_raw_title(
        &p.binding,
        &parsed.title,
        &p.console,
        &p.network,
        None,
        4096,
    );
    json!({"wire":String::from_utf8(evidence::serialize_parsed_observation_raw_fields(&parsed,&patched,&p.console,&p.network,visible.as_ref(),&[]).unwrap()).unwrap(),"v1":String::from_utf8(evidence::serialize_v1(&c)).unwrap(),"hash":evidence::content_sha256(&c),"selectors":(0..count).map(|i|parsed.selector_json(i).and_then(|literal|Utf16String::from_json(&literal)).and_then(|selector|selector.to_unicode())).collect::<Vec<_>>(),"selectorLiterals":(0..count).map(|i|parsed.selector_json(i)).collect::<Vec<_>>()})
}
#[cfg(test)]
#[path = "../contracts.rs"]
mod tests;
