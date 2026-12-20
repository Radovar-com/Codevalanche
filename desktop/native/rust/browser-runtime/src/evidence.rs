//! Ordered evidence bytes, content hashing and contained artifact persistence.
//! Receipt minting and capture freshness remain with the capture authority.
use codevalanche_browser_cdp::{redact_command_output_raw, Error};
use codevalanche_browser_data::Utf16String;
use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode};
use serde::{
    de::{MapAccess, Visitor},
    ser::{SerializeMap, SerializeSeq},
    Deserialize, Serialize,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub(crate) const MAX_ARTIFACT_BYTES: usize = 32 * 1024;
pub(crate) const RECEIPT_RESERVE_BYTES: usize = 4 * 1024;
const RETENTION: usize = 40;
const MARKER: &str = "\n[... truncated preview browser text ...]";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArtifactContent {
    pub(crate) binding: Value,
    pub(crate) title: Utf16String,
    pub(crate) console_errors: Vec<Utf16String>,
    pub(crate) network_failures: Vec<Utf16String>,
    pub(crate) dropped_message_count: usize,
    pub(crate) screenshot_sha256: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactV1<'a> {
    version: u8,
    binding: &'a Value,
    title: &'a Utf16String,
    console_errors: &'a [Utf16String],
    network_failures: &'a [Utf16String],
    dropped_message_count: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactV2<'a> {
    version: u8,
    binding: &'a Value,
    title: &'a Utf16String,
    console_errors: &'a [Utf16String],
    network_failures: &'a [Utf16String],
    dropped_message_count: usize,
    screenshot_sha256: &'a Option<String>,
    receipt: &'a Value,
}

fn white(unit: u16) -> bool {
    matches!(unit,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn from_units(units: &[u16]) -> Utf16String {
    let mut raw = String::with_capacity(units.len() * 6 + 2);
    raw.push('"');
    for unit in units {
        raw.push_str(&format!("\\u{unit:04x}"));
    }
    raw.push('"');
    Utf16String::from_json(&raw).expect("escaped UTF-16 units form JSON")
}
/// Matches the legacy whitespace passes and JS.slice, including a lone
/// surrogate created by cutting through the middle of a non-BMP character.
pub(crate) fn truncate_text(value: &Utf16String, max: usize) -> Utf16String {
    let units = value.as_units();
    let mut normalized = Vec::with_capacity(units.len());
    let mut i = 0;
    while i < units.len() {
        if white(units[i]) {
            let mut end = i;
            while end < units.len() && white(units[end]) {
                end += 1;
            }
            if let Some(last_newline) = (i..end)
                .rfind(|&index| units[index] == 10)
                .filter(|&index| index > i)
            {
                normalized.push(10);
                i = last_newline + 1;
                continue;
            }
        }
        normalized.push(units[i]);
        i += 1;
    }
    let mut collapsed = vec![];
    let mut i = 0;
    while i < normalized.len() {
        if normalized[i] == 10 {
            let mut end = i + 1;
            while end < normalized.len() && normalized[end] == 10 {
                end += 1;
            }
            collapsed.extend(std::iter::repeat_n(
                10,
                if end - i >= 3 { 2 } else { end - i },
            ));
            i = end;
        } else {
            collapsed.push(normalized[i]);
            i += 1;
        }
    }
    let normalized = from_units(&collapsed).trimmed();
    if normalized.len() <= max {
        return normalized;
    }
    let mut head = normalized.as_units()[..normalized.len().min(max.saturating_sub(42))].to_vec();
    while head.last().is_some_and(|&unit| white(unit)) {
        head.pop();
    }
    head.extend(MARKER.encode_utf16());
    from_units(&head)
}
fn binding_tuple(binding: &Value) -> Value {
    json!({"launchId":binding["launchId"],"runKey":binding["runKey"],"evidenceSequence":binding["evidenceSequence"],"capturedAt":binding["capturedAt"],"allowedOrigin":binding["allowedOrigin"],"url":binding["url"]})
}
pub(crate) fn bound_content_raw_title(
    binding: &Value,
    title: &Utf16String,
    console: &[Utf16String],
    network: &[Utf16String],
    screenshot_sha: Option<&str>,
    reserved: usize,
) -> ArtifactContent {
    let sanitize = |value: &Utf16String| truncate_text(&redact_command_output_raw(value), 500);
    let mut content = ArtifactContent {
        binding: binding_tuple(binding),
        title: truncate_text(title, 300),
        console_errors: console.iter().map(sanitize).collect(),
        network_failures: network.iter().map(sanitize).collect(),
        dropped_message_count: 0,
        screenshot_sha256: screenshot_sha.map(str::to_owned),
    };
    let ceiling = MAX_ARTIFACT_BYTES.saturating_sub(reserved);
    while serialize_v1(&content).len() > ceiling
        && (!content.console_errors.is_empty() || !content.network_failures.is_empty())
    {
        if content.console_errors.len() >= content.network_failures.len() {
            content.console_errors.remove(0);
        } else {
            content.network_failures.remove(0);
        }
        content.dropped_message_count += 1;
    }
    content
}
pub(crate) fn serialize_v1(content: &ArtifactContent) -> Vec<u8> {
    serde_json::to_vec_pretty(&ArtifactV1 {
        version: 1,
        binding: &content.binding,
        title: &content.title,
        console_errors: &content.console_errors,
        network_failures: &content.network_failures,
        dropped_message_count: content.dropped_message_count,
    })
    .expect("evidence fields serialize")
}
pub(crate) fn content_sha256(content: &ArtifactContent) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(content).expect("evidence fields serialize"))
    )
}
pub(crate) fn serialize_v2(content: &ArtifactContent, receipt: &Value) -> Result<Vec<u8>, Error> {
    let bytes = serde_json::to_vec_pretty(&ArtifactV2 {
        version: 2,
        binding: &content.binding,
        title: &content.title,
        console_errors: &content.console_errors,
        network_failures: &content.network_failures,
        dropped_message_count: content.dropped_message_count,
        screenshot_sha256: &content.screenshot_sha256,
        receipt,
    })
    .map_err(|_| Error::new("browser_artifact_unavailable"))?;
    if bytes.len() > MAX_ARTIFACT_BYTES {
        return Err(Error::new("Preview evidence artifact with receipt exceeded its byte ceiling; refusing to persist."));
    }
    Ok(bytes)
}

#[derive(Clone, Debug)]
enum RawNode {
    String(Utf16String),
    Array(Vec<RawNode>),
    Object(Vec<(String, RawNode)>),
    Scalar(Value),
}
struct RawObject(Vec<(String, Box<serde_json::value::RawValue>)>);
impl<'de> Deserialize<'de> for RawObject {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> Visitor<'de> for ObjectVisitor {
            type Value = RawObject;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an observation object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = vec![];
                while let Some(field) =
                    map.next_entry::<String, Box<serde_json::value::RawValue>>()?
                {
                    fields.push(field);
                }
                Ok(RawObject(fields))
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}
impl RawNode {
    fn parse(text: &str) -> Result<Self, Error> {
        let invalid = |_| Error::new("browser_observation_invalid");
        let raw =
            serde_json::from_str::<Box<serde_json::value::RawValue>>(text).map_err(invalid)?;
        match raw.get().as_bytes().first() {
            Some(b'"') => Utf16String::from_json(raw.get())
                .map(Self::String)
                .ok_or_else(|| Error::new("browser_observation_invalid")),
            Some(b'[') => Ok(Self::Array(
                serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(raw.get())
                    .map_err(invalid)?
                    .iter()
                    .map(|raw| Self::parse(raw.get()))
                    .collect::<Result<_, _>>()?,
            )),
            Some(b'{') => Ok(Self::Object(
                serde_json::from_str::<RawObject>(raw.get())
                    .map_err(invalid)?
                    .0
                    .into_iter()
                    .map(|(key, raw)| Self::parse(raw.get()).map(|node| (key, node)))
                    .collect::<Result<_, _>>()?,
            )),
            _ => Ok(Self::Scalar(
                serde_json::from_str(raw.get()).map_err(invalid)?,
            )),
        }
    }
    fn lossy(&self) -> Value {
        match self {
            Self::String(text) => Value::String(text.to_url_input()),
            Self::Array(items) => Value::Array(items.iter().map(Self::lossy).collect()),
            Self::Object(fields) => {
                let mut object = serde_json::Map::new();
                for (key, value) in fields {
                    object.insert(key.clone(), value.lossy());
                }
                Value::Object(object)
            }
            Self::Scalar(value) => value.clone(),
        }
    }
    fn field(&self, name: &str) -> Option<&Self> {
        match self {
            Self::Object(fields) => fields
                .iter()
                .rev()
                .find(|(key, _)| key == name)
                .map(|(_, node)| node),
            _ => None,
        }
    }
    fn string(&self) -> Option<&Utf16String> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }
}
#[derive(Clone, Debug)]
pub(crate) struct ParsedObservation {
    pub(crate) value: Value,
    pub(crate) title: Utf16String,
    pub(crate) visible_text: Utf16String,
    raw: RawNode,
}
impl ParsedObservation {
    pub(crate) fn selector_json(&self, index: usize) -> Option<String> {
        let RawNode::Array(items) = self.raw.field("interactiveElements")? else {
            return None;
        };
        let selector = items.get(index)?.field("selector")?.string()?;
        let mut literal = String::from("\"");
        for unit in selector.as_units() {
            literal.push_str(&format!("\\u{unit:04x}"));
        }
        literal.push('"');
        Some(literal)
    }
}
pub(crate) fn parse_observation(text: &str) -> Result<ParsedObservation, Error> {
    let raw = RawNode::parse(text)?;
    if !matches!(raw, RawNode::Object(_)) {
        return Err(Error::new("browser_observation_invalid"));
    }
    let title = raw
        .field("title")
        .and_then(RawNode::string)
        .cloned()
        .unwrap_or_default();
    let visible_text = raw
        .field("visibleText")
        .and_then(RawNode::string)
        .cloned()
        .unwrap_or_default();
    let value = raw.lossy();
    Ok(ParsedObservation {
        value,
        title,
        visible_text,
        raw,
    })
}
struct ObservationPatch<'a> {
    original: Option<&'a RawNode>,
    value: &'a Value,
    force_raw_string: bool,
    diagnostics: Option<(&'a [Utf16String], &'a [Utf16String])>,
    visible_text: Option<&'a Utf16String>,
    raw_fields: &'a [(&'a str, &'a serde_json::value::RawValue)],
}
impl Serialize for ObservationPatch<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if let Some(RawNode::String(raw)) = self.original {
            if self.force_raw_string || self.value.as_str() == Some(raw.to_url_input().as_str()) {
                return raw.serialize(serializer);
            }
        }
        if let Some(object) = self.value.as_object() {
            let mut map = serializer.serialize_map(None)?;
            let mut console = false;
            let mut network = false;
            let mut visible = false;
            for (key, value) in object {
                if let Some((_, raw)) = self.raw_fields.iter().find(|(field, _)| *field == key) {
                    map.serialize_entry(key, raw)?;
                    continue;
                }
                if let Some((console_errors, network_failures)) = self.diagnostics {
                    match key.as_str() {
                        "consoleErrors" => {
                            map.serialize_entry(key, console_errors)?;
                            console = true;
                            continue;
                        }
                        "networkFailures" => {
                            map.serialize_entry(key, network_failures)?;
                            network = true;
                            continue;
                        }
                        _ => {}
                    }
                }
                if key == "visibleText" {
                    if let Some(raw) = self.visible_text {
                        map.serialize_entry(key, raw)?;
                        visible = true;
                        continue;
                    }
                }
                map.serialize_entry(
                    key,
                    &ObservationPatch {
                        original: self.original.and_then(|raw| raw.field(key)),
                        value,
                        force_raw_string: matches!(
                            key.as_str(),
                            "title"
                                | "visibleText"
                                | "text"
                                | "ariaLabel"
                                | "placeholder"
                                | "selector"
                        ),
                        diagnostics: None,
                        visible_text: None,
                        raw_fields: &[],
                    },
                )?;
            }
            if let Some((console_errors, network_failures)) = self.diagnostics {
                if !console {
                    map.serialize_entry("consoleErrors", console_errors)?;
                }
                if !network {
                    map.serialize_entry("networkFailures", network_failures)?;
                }
            }
            if !visible && !object.contains_key("visibleText") {
                if let Some(raw) = self.visible_text {
                    map.serialize_entry("visibleText", raw)?;
                }
            }
            return map.end();
        }
        if let Some(items) = self.value.as_array() {
            let original = match self.original {
                Some(RawNode::Array(items)) => Some(items),
                _ => None,
            };
            let mut array = serializer.serialize_seq(Some(items.len()))?;
            for (index, value) in items.iter().enumerate() {
                array.serialize_element(&ObservationPatch {
                    original: original.and_then(|items| items.get(index)),
                    value,
                    force_raw_string: false,
                    diagnostics: None,
                    visible_text: None,
                    raw_fields: &[],
                })?;
            }
            return array.end();
        }
        self.value.serialize(serializer)
    }
}
pub(crate) fn serialize_parsed_observation_raw_fields(
    parsed: &ParsedObservation,
    observation: &Value,
    console: &[Utf16String],
    network: &[Utf16String],
    visible_override: Option<&Utf16String>,
    raw_fields: &[(&str, &serde_json::value::RawValue)],
) -> Result<Vec<u8>, Error> {
    if !observation.is_object() {
        return Err(Error::new("browser_observation_invalid"));
    }
    serde_json::to_vec(&ObservationPatch {
        original: Some(&parsed.raw),
        value: observation,
        force_raw_string: false,
        diagnostics: Some((console, network)),
        visible_text: visible_override,
        raw_fields,
    })
    .map_err(|_| Error::new("browser_observation_invalid"))
}

fn safe_segment(value: &str) -> String {
    let mut out = String::new();
    let mut rejected = false;
    for unit in value.encode_utf16() {
        if unit <= 127 && ((unit as u8).is_ascii_alphanumeric() || b"_.-".contains(&(unit as u8))) {
            if rejected {
                out.push('-');
                rejected = false;
            }
            out.push(char::from_u32(unit as u32).unwrap());
        } else {
            rejected = true;
        }
    }
    if rejected {
        out.push('-');
    }
    let out = out.trim_matches('-');
    let out = if out.is_empty() { "preview" } else { out };
    let out = &out[..out.len().min(80)];
    let mut result = String::new();
    let mut dot = false;
    for c in out.chars() {
        if c != '.' || !dot {
            result.push(c);
        }
        dot = c == '.';
    }
    result
}
fn short_launch(launch: &str) -> String {
    let units = launch
        .encode_utf16()
        .filter(|unit| *unit != 45)
        .take(8)
        .collect::<Vec<_>>();
    if units.is_empty() {
        return "launch".into();
    }
    // The sanitizer treats each non-ASCII code unit as the same rejected run.
    let text = units
        .into_iter()
        .map(|unit| {
            if unit <= 127 {
                char::from_u32(unit as u32).unwrap()
            } else {
                '\u{fffd}'
            }
        })
        .collect::<String>();
    safe_segment(&text)
}
pub(crate) fn screenshot_name(
    run_key: Option<&str>,
    launch_id: Option<&str>,
    timestamp: i64,
    unique_id: &str,
) -> String {
    let run = safe_segment(run_key.filter(|key| !key.is_empty()).unwrap_or("preview"));
    let launch = launch_id
        .filter(|id| !id.is_empty())
        .map(|id| format!("-{}", short_launch(id)))
        .unwrap_or_default();
    format!("{run}{launch}-{timestamp}-{unique_id}.png")
}
pub(crate) fn artifact_name(
    run_key: Option<&str>,
    launch_id: &str,
    timestamp: i64,
    sequence: u64,
) -> String {
    format!(
        "{}-{timestamp}-{}-{sequence:04}.json",
        safe_segment(run_key.filter(|key| !key.is_empty()).unwrap_or("preview")),
        short_launch(launch_id)
    )
}
fn physical(path: &Path) -> Result<(), Error> {
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(Error::new("browser_artifact_unavailable"));
    }
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                #[cfg(windows)]
                let reparse = {
                    use std::os::windows::fs::MetadataExt;
                    metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
                };
                #[cfg(not(windows))]
                let reparse = metadata.file_type().is_symlink();
                if reparse {
                    return Err(Error::new("browser_artifact_unavailable"));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::new("browser_artifact_unavailable")),
        }
    }
    Ok(())
}
pub(crate) fn persist(
    metadata: &Path,
    run_key: Option<&str>,
    launch_id: &str,
    timestamp: i64,
    sequence: u64,
    content: &ArtifactContent,
    receipt: &Value,
) -> Result<PathBuf, Error> {
    let unavailable = |_| Error::new("browser_artifact_unavailable");
    physical(metadata)?;
    if !metadata.exists() {
        let parent = metadata
            .parent()
            .ok_or_else(|| Error::new("browser_artifact_unavailable"))?;
        let name = metadata
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| Error::new("browser_artifact_unavailable"))?;
        let fs =
            ContainedFs::open(FsGrant::new(parent, GrantMode::ReadWrite).map_err(unavailable)?);
        fs.create_dir_all(name).map_err(unavailable)?;
    }
    physical(metadata)?;
    let filesystem =
        ContainedFs::open(FsGrant::new(metadata, GrantMode::ReadWrite).map_err(unavailable)?);
    filesystem
        .create_dir_all("browser-evidence")
        .map_err(unavailable)?;
    let prefix = format!(
        "{}-",
        safe_segment(run_key.filter(|key| !key.is_empty()).unwrap_or("preview"))
    );
    let mut existing = filesystem
        .list_dir("browser-evidence")
        .unwrap_or_default()
        .into_iter()
        .filter(|name| name.starts_with(&prefix) && name.ends_with(".json"))
        .collect::<Vec<_>>();
    existing.sort();
    let overflow = existing.len().saturating_sub(RETENTION - 1);
    for name in existing.into_iter().take(overflow) {
        filesystem
            .remove_file(&format!("browser-evidence/{name}"))
            .map_err(unavailable)?;
    }
    let bytes = serialize_v2(content, receipt)?;
    let name = artifact_name(run_key, launch_id, timestamp, sequence);
    // ContainedFs rechecks every existing component and link count immediately
    // at stage/commit, rather than treating an earlier resolved path as proof.
    physical(metadata)?;
    filesystem
        .stage_write(&format!("browser-evidence/{name}"), &bytes)
        .and_then(|staged| staged.commit())
        .map_err(unavailable)?;
    Ok(metadata.join("browser-evidence").join(name))
}
