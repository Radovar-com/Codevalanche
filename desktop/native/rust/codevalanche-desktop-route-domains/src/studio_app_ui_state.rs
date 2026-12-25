//! Native domain for the app-wide durable Studio renderer state.

pub mod js_json;
mod model_choice;
mod read_cache;
mod storage;
mod write_order;

use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use js_json::{JsString, JsValue as J};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use storage::*;

const FILE_NAME: &str = "studio-ui-state.json";
const PRIVATE_DIRECTORY: &str = ".creator-private";
const RELATIVE_FILE: &str = ".creator-private/studio-ui-state.json";
const MAX_DOCUMENT_BYTES: u64 = 4 * 1024 * 1024;
const SCHEMA_TYPE_ERROR: &str = "Cannot convert object to primitive value";
const PATCH_FIELDS: [&str; 6] = [
    "lastModelPreference",
    model_choice::FIELD,
    "collapsedProjectIds",
    "sidebarCollapsed",
    "sidebarOrganizerState",
    "rendererPreferences",
];

#[derive(Default)]
pub struct WritePathState<'a> {
    pub resolution_error: Option<&'a str>,
    pub encoding_invalid: bool,
}

/// The subject and tenant root have already been authorized at the route boundary.
/// Body JSON stays serialized across the wire so JavaScript UTF-16 strings,
/// including unpaired surrogates, survive without a Unicode replacement.
pub fn handle(
    tenant_root: &Path,
    tenant_id: &[u16],
    user_id: &[u16],
    method: &str,
    body: &str,
    now: &str,
    write_path: WritePathState<'_>,
) -> Value {
    let tenant = trim(tenant_id);
    let user = trim(user_id);
    if method == "GET" {
        return match read_cache::read(tenant_root, &tenant, &user, now) {
            Ok(response) => response,
            Err(message) => response(500, true, error(&message)),
        };
    }
    let raw = match js_json::parse(body) {
        Ok(raw) => js_json::JsValueGuard::new(raw),
        Err(_) => {
            return response(
                400,
                false,
                validation_error(vec![issue(
                    "invalid_json",
                    vec![],
                    "Request body is not valid JSON.",
                )]),
            )
        }
    };
    let mut patch = match validate_patch(&raw) {
        Ok(patch) => js_json::JsValueGuard::new(patch),
        Err(validation) if validation.schema_exception => {
            let mut frame = response(500, true, error(SCHEMA_TYPE_ERROR));
            frame["schemaException"] = json!("type_error");
            return frame;
        }
        Err(validation) => return response(400, true, validation_error(validation.issues)),
    };
    let order = write_order::WriteOrder::read(&raw);
    // The scalar schema trims ordinary exact preferences. Historical harness
    // defaults reach the locked comparison with their original bytes.
    if let Some(J::String(raw_model)) = raw
        .get("lastModelPreference")
        .and_then(|value| value.get("modelId"))
    {
        if model_choice::is_harness_default_model_id(raw_model) {
            if let Some(preference @ J::Object(_)) =
                patch_field_mut(&mut patch, "lastModelPreference")
            {
                set(preference, "modelId", J::String(raw_model.clone()));
            }
        }
    }
    if tenant.is_empty() || user.is_empty() {
        return response(
            500,
            true,
            error("Studio UI state requires a signed-in subject."),
        );
    }
    if let Some(message) = write_path.resolution_error {
        return response(500, true, error(message));
    }
    // The per-document lease covers both worker clones and other processes.
    // A slow profile must not stall unrelated profiles in this process.
    let result: Result<J, WriteError> = (|| {
        let (filesystem, _lease) = begin_mutation(tenant_root)?;
        let (stored, legacy_model_id) = read_document_for_mutation(tenant_root, &tenant, &user)?;
        let mut next =
            js_json::JsValueGuard::new(stored.unwrap_or_else(|| empty(&tenant, &user, now)));
        let profile = write_order::Profile { root: tenant_root, tenant: &tenant, user: &user };
        let superseded = order.superseded(&profile);
        if !superseded.is_empty() {
            patch = js_json::JsValueGuard::new(write_order::without(&patch, &superseded));
            // A newer save already replaced everything this one carries.
            if matches!(&*patch, J::Object(fields) if fields.is_empty()) {
                return Ok(next.into_inner());
            }
        }
        let legacy = patch.get("lastModelPreference");
        let canonical = patch.get(model_choice::FIELD);
        if matches!(legacy, Some(J::Object(_))) && matches!(canonical, Some(J::Object(_))) {
            return Err(WriteError::Model(model_choice::CONFLICTING));
        }
        if let Some(J::String(model)) = legacy.and_then(|value| value.get("modelId")) {
            if model_choice::is_harness_default_model_id(model)
                && legacy_model_id.as_ref() != Some(model)
            {
                return Err(WriteError::Model(model_choice::ATTESTATION_REQUIRED));
            }
        }
        if let Some(preference @ J::Object(_)) = canonical {
            model_choice::check_write(preference).map_err(WriteError::Model)?;
        }
        let legacy_value = if let Some(value) = legacy {
            Some(value.clone())
        } else if let Some(preference) = canonical {
            Some(model_choice::legacy_mirror(preference))
        } else {
            // A saved harness default keeps its original bytes across unrelated writes.
            match (next.get("lastModelPreference"), &legacy_model_id) {
                (Some(J::Object(_)), Some(raw_model))
                    if model_choice::is_harness_default_model_id(raw_model) =>
                {
                    let mut historical = next.get("lastModelPreference").unwrap().clone();
                    set(&mut historical, "modelId", J::String(raw_model.clone()));
                    Some(historical)
                }
                _ => None,
            }
        };
        if let Some(value) = legacy_value {
            set(&mut next, "lastModelPreference", value);
        }
        // An explicit change of either arm replaces the other; a stored choice
        // otherwise survives every write, and an absent one stays absent.
        if let Some(preference) = canonical {
            set(
                &mut next,
                model_choice::FIELD,
                js_json::deep_clone(preference),
            );
        } else if legacy.is_some() {
            set(&mut next, model_choice::FIELD, J::Null);
        }
        for field in PATCH_FIELDS {
            if field == "lastModelPreference" || field == model_choice::FIELD {
                continue;
            }
            let Some(value) = patch.get(field) else {
                continue;
            };
            let value = match field {
                "collapsedProjectIds" => {
                    let J::Array(ids) = value else { unreachable!() };
                    let mut unique = Vec::new();
                    for id in ids {
                        if !unique.contains(id) {
                            unique.push(id.clone());
                        }
                    }
                    J::Array(unique)
                }
                "rendererPreferences" => merge_preferences(next.get(field).unwrap(), value),
                _ => value.clone(),
            };
            set(&mut next, field, value);
        }
        set(&mut next, "schemaVersion", J::Number(1.0));
        set(&mut next, "tenantId", J::String(tenant.clone()));
        set(&mut next, "userId", J::String(user.clone()));
        set(&mut next, "updatedAt", string(now));
        publish(&filesystem, &next, write_path.encoding_invalid)?;
        order.applied(&profile, &superseded);
        Ok(next.into_inner())
    })();
    match result {
        Ok(document) => response(200, true, ok(document)),
        Err(WriteError::Internal(message)) => response(500, true, error(&message)),
        // `CodevalancheModelPreferenceWriteError`: the route answers its code.
        Err(WriteError::Model(code)) => response(
            400,
            true,
            object(vec![
                ("ok", J::Bool(false)),
                ("error", string(code)),
                ("code", string(code)),
            ]),
        ),
    }
}

enum WriteError {
    Internal(String),
    Model(&'static str),
}
impl From<String> for WriteError {
    fn from(message: String) -> Self {
        Self::Internal(message)
    }
}
fn patch_field_mut<'a>(patch: &'a mut J, key: &str) -> Option<&'a mut J> {
    let J::Object(entries) = patch else {
        return None;
    };
    let key = units(key);
    entries
        .iter_mut()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value)
}

fn units(value: &str) -> JsString {
    value.encode_utf16().collect()
}
fn string(value: &str) -> J {
    J::String(units(value))
}
fn object(fields: Vec<(&str, J)>) -> J {
    J::Object(fields.into_iter().map(|(k, v)| (units(k), v)).collect())
}
fn set(value: &mut J, key: &str, next: J) {
    let J::Object(entries) = value else {
        unreachable!()
    };
    let key = units(key);
    if let Some((_, value)) = entries.iter_mut().find(|(k, _)| *k == key) {
        *value = next;
    } else {
        entries.push((key, next));
    }
}
fn response(status: u16, no_store: bool, body: J) -> Value {
    let body_json = js_json::stringify(&body, false);
    js_json::discard(body);
    json!({"status":status,"noStore":no_store,"bodyJson":body_json})
}
fn ok(document: J) -> J {
    object(vec![("ok", J::Bool(true)), ("studioUiState", document)])
}
fn error(message: &str) -> J {
    object(vec![("ok", J::Bool(false)), ("error", string(message))])
}
fn validation_error(issues: Vec<J>) -> J {
    object(vec![
        ("ok", J::Bool(false)),
        ("error", string("Invalid Studio UI state update.")),
        ("issues", J::Array(issues.into_iter().take(20).collect())),
    ])
}
fn issue(code: &str, path: Vec<J>, message: &str) -> J {
    issue_units(code, path, units(message))
}
/// The route bounds each message to 200 UTF-16 units, as it does path segments.
fn issue_units(code: &str, path: Vec<J>, mut message: JsString) -> J {
    if message.len() > 200 {
        message.truncate(200);
        message.push(0x2026);
    }
    object(vec![
        ("code", string(code)),
        (
            "path",
            J::Array(
                path.into_iter()
                    .take(10)
                    .map(|segment| match segment {
                        J::String(mut text) if text.len() > 100 => {
                            text.truncate(100);
                            text.push(0x2026);
                            J::String(text)
                        }
                        other => other,
                    })
                    .collect(),
            ),
        ),
        ("message", J::String(message)),
    ])
}
fn invalid_type(expected: &str, value: Option<&J>, path: Vec<J>) -> J {
    let received = match value {
        None => "undefined",
        Some(J::Null) => "null",
        Some(J::Bool(_)) => "boolean",
        Some(J::Number(number)) if number.is_infinite() && number.is_sign_negative() => "-Infinity",
        Some(J::Number(number)) if number.is_infinite() => "Infinity",
        Some(J::Number(_)) => "number",
        Some(J::String(_)) => "string",
        Some(J::Array(_)) => "array",
        Some(J::Object(_)) => "object",
    };
    issue(
        "invalid_type",
        path,
        &format!("Invalid input: expected {expected}, received {received}"),
    )
}
fn field_path(name: &str) -> Vec<J> {
    vec![string(name)]
}
fn extended(path: &[J], value: J) -> Vec<J> {
    let mut next = path.to_vec();
    next.push(value);
    next
}
fn js_whitespace(unit: u16) -> bool {
    matches!(unit,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn trim(value: &[u16]) -> JsString {
    let start = value
        .iter()
        .position(|c| !js_whitespace(*c))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|c| !js_whitespace(*c))
        .map_or(start, |n| n + 1);
    value[start..end].to_vec()
}
fn codepoint_length(value: &[u16]) -> usize {
    char::decode_utf16(value.iter().copied()).count()
}

// Zod's explicit length checks also run after an invalid-type issue when the
// raw JSON value has a length. Comparisons coerce object-supplied lengths using
// JavaScript Number semantics; NaN fails both the minimum and maximum checks.
fn length_number(value: &J) -> Result<Option<f64>, ()> {
    Ok(match value {
        J::String(text) => Some(codepoint_length(text) as f64),
        J::Array(values) => Some(values.len() as f64),
        J::Object(_) => value.get("length").map(coerced_number).transpose()?,
        _ => None,
    })
}
fn coerced_number(value: &J) -> Result<f64, ()> {
    match value {
        J::Null => return Ok(0.0),
        J::Bool(value) => return Ok(if *value { 1.0 } else { 0.0 }),
        J::Number(value) => return Ok(*value),
        // JSON cannot supply a callable toString. Shadowing the inherited
        // method makes ToPrimitive throw instead of producing NaN.
        J::Object(_) => {
            return if value.get("toString").is_some() {
                Err(())
            } else {
                Ok(f64::NAN)
            }
        }
        _ => (),
    }
    // Array-to-primitive uses join, including nested arrays, without recursive
    // traversal of a potentially deeply nested untrusted length property.
    let mut text = Vec::new();
    let mut pending = vec![Some(value)];
    while let Some(value) = pending.pop() {
        match value {
            None => text.push(b',' as u16),
            Some(J::Null) => (),
            Some(J::String(value)) => text.extend(value),
            Some(J::Bool(value)) => text.extend(units(if *value { "true" } else { "false" })),
            Some(J::Number(value)) if *value == f64::INFINITY => text.extend(units("Infinity")),
            Some(J::Number(value)) if *value == f64::NEG_INFINITY => {
                text.extend(units("-Infinity"))
            }
            Some(J::Number(value)) => text.extend(units(&value.to_string())),
            Some(value @ J::Object(_)) => {
                if value.get("toString").is_some() {
                    return Err(());
                }
                text.extend(units("[object Object]"));
            }
            Some(J::Array(values)) => {
                for (index, value) in values.iter().enumerate().rev() {
                    pending.push(Some(value));
                    if index > 0 {
                        pending.push(None);
                    }
                }
            }
        }
    }
    let Ok(text) = String::from_utf16(&trim(&text)) else {
        return Ok(f64::NAN);
    };
    if text.is_empty() {
        return Ok(0.0);
    }
    match text.as_str() {
        "Infinity" | "+Infinity" => return Ok(f64::INFINITY),
        "-Infinity" => return Ok(f64::NEG_INFINITY),
        _ => (),
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return Ok(f64::NAN);
            }
            return Ok(digits
                .chars()
                .try_fold(0.0, |value, digit| {
                    digit
                        .to_digit(radix)
                        .map(|digit| value * radix as f64 + digit as f64)
                })
                .unwrap_or(f64::NAN));
        }
    }
    // Rust accepts spellings such as "inf" that JavaScript Number rejects.
    if text
        .bytes()
        .any(|byte| !matches!(byte, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        return Ok(f64::NAN);
    }
    Ok(text.parse().unwrap_or(f64::NAN))
}

#[derive(Default)]
struct Validation {
    issues: Vec<J>,
    schema_exception: bool,
}
impl Validation {
    fn length_checks(&mut self, value: &J, path: &[J], min: usize, max: usize) {
        let length = match length_number(value) {
            Ok(Some(length)) => length,
            Ok(None) => return,
            Err(()) => {
                self.schema_exception = true;
                return;
            }
        };
        let origin = match value {
            J::String(_) => "string to have",
            J::Array(_) => "array to have",
            _ => "unknown to be",
        };
        let suffix = match value {
            J::String(_) => " characters",
            J::Array(_) => " items",
            _ => "",
        };
        if min > 0 && !(length >= min as f64) {
            self.issues.push(issue(
                "too_small",
                path.to_vec(),
                &format!("Too small: expected {origin} >={min}{suffix}"),
            ));
        }
        if !(length <= max as f64) {
            self.issues.push(issue(
                "too_big",
                path.to_vec(),
                &format!("Too big: expected {origin} <={max}{suffix}"),
            ));
        }
    }
    fn string(
        &mut self,
        value: Option<&J>,
        path: &[J],
        trimmed: bool,
        min: usize,
        max: usize,
    ) -> Option<J> {
        let Some(J::String(value)) = value else {
            self.issues
                .push(invalid_type("string", value, path.to_vec()));
            if let Some(value) = value {
                self.length_checks(value, path, min, max);
            }
            return None;
        };
        let text = if trimmed { trim(value) } else { value.clone() };
        let len = codepoint_length(&text);
        if len < min {
            self.issues.push(issue(
                "too_small",
                path.to_vec(),
                &format!("Too small: expected string to have >={min} characters"),
            ));
        }
        if len > max {
            self.issues.push(issue(
                "too_big",
                path.to_vec(),
                &format!("Too big: expected string to have <={max} characters"),
            ));
        }
        Some(J::String(text))
    }
    fn model(&mut self, value: &J, path: &[J]) -> Option<J> {
        if matches!(value, J::Null) {
            return Some(J::Null);
        }
        if !matches!(value, J::Object(_)) {
            self.issues
                .push(invalid_type("object", Some(value), path.to_vec()));
            return None;
        }
        let model = self.string(
            value.get("modelId"),
            &extended(path, string("modelId")),
            true,
            1,
            200,
        );
        let effort = match value.get("reasoningEffort") {
            None | Some(J::Null) => Some(J::Null),
            value => self.string(
                value,
                &extended(path, string("reasoningEffort")),
                true,
                1,
                64,
            ),
        };
        match (model, effort) {
            (Some(model), Some(effort)) => Some(object(vec![
                ("modelId", model),
                ("reasoningEffort", effort),
            ])),
            _ => None,
        }
    }
    fn collapsed(&mut self, value: &J, path: &[J]) -> Option<J> {
        let J::Array(values) = value else {
            self.issues
                .push(invalid_type("array", Some(value), path.to_vec()));
            self.length_checks(value, path, 0, 2000);
            return None;
        };
        // The installed Zod array cap refuses the raw oversized container
        // before parsing any element, so no element issue may precede it.
        if values.len() > 2000 {
            self.length_checks(value, path, 0, 2000);
            return None;
        }
        let values = values
            .iter()
            .enumerate()
            .map(|(i, value)| {
                self.string(
                    Some(value),
                    &extended(path, J::Number(i as f64)),
                    true,
                    1,
                    200,
                )
            })
            .collect::<Vec<_>>();
        values.into_iter().collect::<Option<Vec<_>>>().map(J::Array)
    }
    fn field(&mut self, name: &str, value: &J) -> Option<J> {
        let path = field_path(name);
        match name {
            "lastModelPreference" => self.model(value, &path),
            model_choice::FIELD => self.model_choice_preference(value, &path),
            "collapsedProjectIds" => self.collapsed(value, &path),
            "sidebarCollapsed" => {
                if matches!(value, J::Null | J::Bool(_)) {
                    Some(value.clone())
                } else {
                    self.issues.push(invalid_type("boolean", Some(value), path));
                    None
                }
            }
            "sidebarOrganizerState" => {
                if matches!(value, J::Null) {
                    Some(J::Null)
                } else {
                    self.string(Some(value), &path, false, 0, 200000)
                }
            }
            "rendererPreferences" => {
                let J::Object(entries) = value else {
                    self.issues.push(invalid_type("record", Some(value), path));
                    return None;
                };
                let mut parsed = Vec::new();
                let mut aborted = false;
                for (key, value) in entries {
                    // Zod's record parser omits this property before parsing
                    // values and before the closed-key refinement runs.
                    if key == &units("__proto__") {
                        continue;
                    }
                    let next = if matches!(value, J::Null) {
                        Some(J::Null)
                    } else {
                        self.string(
                            Some(value),
                            &extended(&path, J::String(key.clone())),
                            false,
                            0,
                            32000,
                        )
                    };
                    if let Some(value) = next {
                        parsed.push((key.clone(), value));
                    } else {
                        aborted = true;
                    }
                }
                if !aborted
                    && (parsed.is_empty() || parsed.iter().any(|(key, _)| !renderer_key(key)))
                {
                    self.issues
                        .push(issue("custom", path, "Unknown renderer preference."));
                }
                Some(J::Object(parsed))
            }
            _ => None,
        }
    }
}
fn validate_patch(raw: &J) -> Result<J, Validation> {
    if !matches!(raw, J::Object(_)) {
        return Err(Validation {
            issues: vec![invalid_type("object", Some(raw), vec![])],
            ..Validation::default()
        });
    }
    let mut validation = Validation::default();
    let mut fields = Vec::new();
    for name in PATCH_FIELDS {
        if let Some(value) = raw.get(name) {
            if let Some(value) = validation.field(name, value) {
                fields.push((units(name), value));
            }
        }
    }
    if fields.is_empty() && validation.issues.is_empty() {
        validation.issues.push(issue(
            "custom",
            vec![],
            "Studio UI state update must include at least one field.",
        ));
    }
    if validation.issues.is_empty() {
        Ok(J::Object(fields))
    } else {
        js_json::discard(J::Object(fields));
        Err(validation)
    }
}

fn renderer_key(key: &[u16]) -> bool {
    const STATIC: [&str; 35] = [
        "codevalanche-appearance-v1",
        "codevalanche-appearance-first-paint-v1",
        "theme",
        "codevalanche.studio.activity-inbox.v2",
        "codevalanche.analytics.consent",
        "codevalanche.analytics.account-device-choices",
        "codevalanche.analytics.installation",
        "codevalanche.analytics.first-success",
        "codevalanche-studio:update-notice-dismissed",
        "codevalanche-studio:update-rollback-notice-dismissed",
        "codevalanche-studio:update-boot-failure-reported",
        "codevalanche.desktop.release-history.last-seen",
        "codevalanche-studio:pinned-projects:v1",
        "codevalanche-studio:project-icons:v1",
        // 9 Nov 2026: each project's other folders from the New project window.
        "codevalanche-studio:project-folders:v1",
        // 10 Nov 2026: projects archived from Project settings (Projects › Archived).
        "codevalanche-studio:archived-projects:v1",
        // MENIURI-24n: the chats "Archive project" archived, so "Bring back" returns them.
        "codevalanche-studio:archived-project-chats:v1",
        // 11 Nov 2026: the groups folded in a project's left bar (Waiting, Working, Queued, Done).
        "codevalanche-studio:sidebar-folded-groups:v1",
        // 13-14 Nov 2026: a project's task list view and its TASKS | DECISIONS tab.
        "codevalanche-studio:sidebar-task-view:v1",
        "codevalanche-studio:sidebar-tab:v1",
        // The order chosen in each left-bar list.
        "codevalanche-studio:sidebar-task-sort:v1",
        // The cut run whose "last work stopped" line the person closed.
        "codevalanche-studio:recovery-notice-dismissed",
        // 16 Nov 2026: the width the left bar was dragged to.
        "codevalanche-studio:sidebar-width:v1",
        "codevalanche-studio:visual-appearance:v1",
        "codevalanche-studio:project-tabs:v1",
        "codevalanche-studio:new-bar:v1",
        "codevalanche-studio:pane-layouts:v2",
        // 1.1.36: List / Tiles per board page (Projects, Missions, Tasks).
        "codevalanche-studio:board-views:v1",
        // F01, 22 Dec 2026: each project's panel (destination, filter, reading position).
        "codevalanche-studio:project-panel:v1",
        // f72, 21 Nov 2026: how much the screen reader is told (status, answers, everything).
        "codevalanche-studio:screen-reader-level:v1",
        // 25 Nov 2026 (drum-30 step 4): where the reader was in each conversation.
        "codevalanche-studio:reading-positions:v1",
        // 8 Nov 2026: opt-in error reports (choice, queue, today's marks, last sent).
        "codevalanche.error-reports.consent",
        "codevalanche.error-reports.queue",
        "codevalanche.error-reports.sent",
        "codevalanche.error-reports.last",
    ];
    if STATIC.iter().any(|name| key == units(name)) || pane_key(key) {
        return true;
    }
    for (prefix, count) in [
        ("codevalanche-studio:app-native-permission:v1:", 3),
        ("codevalanche-studio:workspace-native-permission:v1:", 5),
    ] {
        let prefix = units(prefix);
        if let Some(tail) = key.strip_prefix(prefix.as_slice()) {
            let parts: Vec<&[u16]> = tail.split(|c| *c == b':' as u16).collect();
            if parts.len() == count
                && parts.iter().all(|part| !part.is_empty())
                && ["codex", "claude-code", "zcode"]
                    .iter()
                    .any(|name| parts[count - 1] == units(name))
            {
                return true;
            }
        }
    }
    false
}
fn pane_key(key: &[u16]) -> bool {
    let prefix = units("codevalanche-studio:pane-layout:v2:");
    let Some(tail) = key.strip_prefix(prefix.as_slice()) else {
        return false;
    };
    let parts: Vec<&[u16]> = tail.split(|c| *c == b':' as u16).collect();
    parts.len() == 2
        && parts.iter().all(|part| {
            let len = codepoint_length(part);
            (1..=200).contains(&len) && !part.iter().any(|c| js_whitespace(*c))
        })
}
fn merge_preferences(existing: &J, patch: &J) -> J {
    let (J::Object(existing), J::Object(patch)) = (existing, patch) else {
        unreachable!()
    };
    let removed: HashSet<&JsString> = patch
        .iter()
        .filter_map(|(key, value)| matches!(value, J::Null).then_some(key))
        .collect();
    let mut next: Vec<_> = existing
        .iter()
        .filter(|(key, _)| !removed.contains(key))
        .cloned()
        .collect();
    let mut positions: HashMap<JsString, usize> = next
        .iter()
        .enumerate()
        .map(|(index, (key, _))| (key.clone(), index))
        .collect();
    let mut panes = next.iter().filter(|(key, _)| pane_key(key)).count();
    for (key, value) in patch {
        let J::String(text) = value else { continue };
        if text.len() > 32000 || !renderer_key(key) {
            continue;
        }
        if let Some(&index) = positions.get(key) {
            next[index].1 = value.clone();
            continue;
        }
        if pane_key(key) {
            if panes >= 200 {
                continue;
            }
            panes += 1;
        }
        positions.insert(key.clone(), next.len());
        next.push((key.clone(), value.clone()));
    }
    J::Object(next)
}

fn empty(tenant: &[u16], user: &[u16], now: &str) -> J {
    object(vec![
        ("schemaVersion", J::Number(1.0)),
        ("tenantId", J::String(tenant.to_vec())),
        ("userId", J::String(user.to_vec())),
        ("lastModelPreference", J::Null),
        (model_choice::FIELD, J::Null),
        ("collapsedProjectIds", J::Array(vec![])),
        ("sidebarCollapsed", J::Null),
        ("sidebarOrganizerState", J::Null),
        ("rendererPreferences", J::Object(vec![])),
        ("updatedAt", string(now)),
    ])
}
fn normalize(raw: &J) -> Result<Option<J>, String> {
    if !matches!(raw, J::Object(_)) {
        return Ok(None);
    }
    // Zod object parsing visits later fields even when an earlier field is
    // invalid. Keep that order so a later coercion exception is not swallowed.
    let mut validation = Validation::default();
    let mut malformed = !matches!(raw.get("schemaVersion"),Some(J::Number(n)) if *n==1.0);
    // Opaque choice options may nest deeply: dispose of a refused read iteratively.
    let mut next = js_json::JsValueGuard::new(object(vec![("schemaVersion", J::Number(1.0))]));
    for field in ["tenantId", "userId"] {
        if let Some(value) = validation.string(raw.get(field), &[], true, 1, 200) {
            set(&mut next, field, value);
        } else {
            malformed = true;
        }
    }
    for name in PATCH_FIELDS {
        let value = if name == model_choice::FIELD {
            match raw.get(name) {
                None => continue,
                Some(value) => Some(model_choice::normalize_stored(value, &mut validation)),
            }
        } else if name == "rendererPreferences" {
            match raw.get(name) {
                None => Some(J::Object(vec![])),
                Some(J::Object(entries)) => Some(J::Object(
                    entries
                        .iter()
                        .filter(|(key, value)| {
                            renderer_key(key)
                                && matches!(value,J::String(text) if text.len()<=32000)
                        })
                        .cloned()
                        .collect(),
                )),
                _ => None,
            }
        } else if let Some(value) = raw.get(name) {
            validation.field(name, value)
        } else {
            Some(match name {
                "collapsedProjectIds" => J::Array(vec![]),
                _ => J::Null,
            })
        };
        if let Some(value) = value {
            set(&mut next, name, value);
        } else {
            malformed = true;
        }
    }
    if let Some(J::String(updated)) = raw
        .get("updatedAt")
        .filter(|value| matches!(value, J::String(text) if datetime(text)))
    {
        set(&mut next, "updatedAt", J::String(updated.clone()));
    } else {
        malformed = true;
    }
    if validation.schema_exception {
        Err(SCHEMA_TYPE_ERROR.into())
    } else if malformed || !validation.issues.is_empty() {
        Ok(None)
    } else {
        Ok(Some(next.into_inner()))
    }
}
fn datetime(text: &[u16]) -> bool {
    let Ok(text) = String::from_utf16(text) else {
        return false;
    };
    let b = text.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || *b.last().unwrap() != b'Z'
    {
        return false;
    }
    fn number(b: &[u8]) -> Option<u32> {
        if b.iter().all(u8::is_ascii_digit) {
            std::str::from_utf8(b).ok()?.parse().ok()
        } else {
            None
        }
    }
    let Some(y) = number(&b[..4]) else {
        return false;
    };
    let Some(m) = number(&b[5..7]) else {
        return false;
    };
    let Some(d) = number(&b[8..10]) else {
        return false;
    };
    let Some(h) = number(&b[11..13]) else {
        return false;
    };
    let Some(min) = number(&b[14..16]) else {
        return false;
    };
    let Some(sec) = number(&b[17..19]) else {
        return false;
    };
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    d >= 1
        && d <= days
        && h <= 23
        && min <= 59
        && sec <= 59
        && (b.len() == 20
            || (b.len() >= 22
                && b[19] == b'.'
                && b[20..b.len() - 1].iter().all(u8::is_ascii_digit)))
}

#[cfg(test)]
mod tests;
