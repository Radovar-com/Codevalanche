//! Synchronous target admission. Resolution produces owned selector data;
//! browser dispatch remains with the CDP authority.
use codevalanche_browser_cdp::{Error, Utf16String};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const VISIBLE_AUTHORITY_REFUSAL: &str = "trusted_visible_browser_input_refused: capability, consent, local workspace, current session, reference target and visible browser are required";
pub const VISIBLE_BOUNDS_REFUSAL: &str = "trusted_visible_browser_input_refused: target bounds must stay fully inside the visible page viewport";

#[derive(Clone, Copy, Debug)]
pub struct TargetContext<'a> {
    pub session_key: &'a str,
    /// The flat identity issued with the current observation.
    pub snapshot: Option<&'a Value>,
    /// Reference selectors are JSON string literals, preserving UTF-16 units.
    pub references: &'a HashMap<String, String>,
    pub session_generation: u64,
    pub document_generation: u64,
    pub human_epoch: u64,
    pub navigation_in_flight: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TargetSelector {
    Scalar(String),
    /// A validated ASCII JSON string literal; never executable source.
    JsonLiteral(String),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedTarget {
    pub selector: TargetSelector,
    pub is_reference: bool,
}

pub fn resolve_target(
    input: &Value,
    prefix: &str,
    context: &TargetContext<'_>,
) -> Result<ResolvedTarget, Error> {
    resolve_optional_target(input, prefix, Some(context))
}
pub fn resolve_optional_target(
    input: &Value,
    prefix: &str,
    context: Option<&TargetContext<'_>>,
) -> Result<ResolvedTarget, Error> {
    let context = context.ok_or_else(|| Error::new("BrowserUnknownSession"))?;
    if context.navigation_in_flight {
        return Err(Error::new("BrowserNavigationInFlight"));
    }
    if !matches!(prefix, "" | "target") {
        return Err(Error::new("BrowserTargetUnavailable"));
    }
    let reference = field(input, prefix, "ref");
    if reference.is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err(Error::new("BrowserTargetUnavailable"));
    }
    let reference = trimmed(reference.and_then(Value::as_str).unwrap_or(""));
    if !reference.is_empty() {
        let requested_snapshot = field(input, prefix, "snapshotId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Error::new("BrowserTargetUnavailable"))?;
        if !reference_pattern(&reference) {
            return Err(Error::new("BrowserTargetUnavailable"));
        }
        let identity = context
            .snapshot
            .ok_or_else(|| Error::new("BrowserTargetUnavailable"))?;
        if identity["sessionKey"].as_str() != Some(context.session_key) {
            return Err(Error::new("BrowserTargetUnavailable"));
        }
        if !generation(&identity["sessionGeneration"], context.session_generation) {
            return Err(Error::new("BrowserStaleReference"));
        }
        if !generation(&identity["humanControlEpoch"], context.human_epoch) {
            return Err(Error::new("BrowserInterruptedByHuman"));
        }
        if !generation(&identity["documentGeneration"], context.document_generation) {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        if identity["snapshotId"].as_str() != Some(requested_snapshot) {
            return Err(Error::new("BrowserStaleReference"));
        }
        let literal = context
            .references
            .get(&reference)
            .ok_or_else(|| Error::new("BrowserStaleReference"))?;
        let selector =
            Utf16String::from_json(literal).ok_or_else(|| Error::new("BrowserInvalidSelector"))?;
        // A reference names the exact issued selector. Raw-selector trimming
        // and structural bounds do not rewrite or constrain this stored data.
        let selector = if let Some(scalar) = selector.to_unicode() {
            TargetSelector::Scalar(scalar)
        } else {
            TargetSelector::JsonLiteral(ascii_literal(&selector))
        };
        return Ok(ResolvedTarget {
            selector,
            is_reference: true,
        });
    }
    let selector = field(input, prefix, "selector");
    if selector.is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err(Error::new("BrowserInvalidSelector"));
    }
    let selector = trimmed(selector.and_then(Value::as_str).unwrap_or(""));
    assert_selector_dispatchable(&selector)?;
    Ok(ResolvedTarget {
        selector: TargetSelector::Scalar(selector),
        is_reference: false,
    })
}
fn field<'a>(input: &'a Value, prefix: &str, key: &str) -> Option<&'a Value> {
    input.get(match (prefix, key) {
        ("target", "ref") => "targetRef",
        ("target", "snapshotId") => "targetSnapshotId",
        ("target", "selector") => "targetSelector",
        (_, "ref") => "ref",
        (_, "snapshotId") => "snapshotId",
        _ => "selector",
    })
}
fn reference_pattern(reference: &str) -> bool {
    let bytes = reference.as_bytes();
    (2..=5).contains(&bytes.len())
        && bytes[0] == b'e'
        && (b'1'..=b'9').contains(&bytes[1])
        && bytes[2..].iter().all(u8::is_ascii_digit)
}
fn generation(value: &Value, expected: u64) -> bool {
    value.as_f64() == Some(expected as f64)
}
fn trimmed(value: &str) -> String {
    Utf16String::from_unicode(value)
        .trimmed()
        .to_unicode()
        .expect("trimming Unicode preserves scalar values")
}
fn ascii_literal(value: &Utf16String) -> String {
    let mut literal = String::from("\"");
    for unit in value.as_units() {
        literal.push_str(&format!("\\u{unit:04x}"));
    }
    literal.push('"');
    literal
}
pub fn assert_selector_dispatchable(selector: &str) -> Result<(), Error> {
    if selector.is_empty() {
        return Err(Error::new("BrowserTargetUnavailable"));
    }
    let units = Utf16String::from_unicode(selector);
    if units.len() > 1024
        || units
            .as_units()
            .iter()
            .any(|u| matches!(*u, 0..=8 | 11 | 12 | 14..=31 | 127))
    {
        return Err(Error::new("BrowserInvalidSelector"));
    }
    Ok(())
}
pub fn failure_kind(error: &Error) -> &'static str {
    match error.code.as_str() {
        "BrowserUnknownSession" => "unknown_session",
        "BrowserNavigationInFlight" => "navigation_in_flight",
        "BrowserStaleReference" | "BrowserNavigationChanged" => "stale_reference",
        "BrowserInvalidSelector" => "invalid_selector",
        "BrowserInterruptedByHuman" => "interrupted_by_human",
        _ => "unknown_target",
    }
}

/// Validate a server-derived proof before storing it on a native session.
/// The supplied object cannot select a capability or a different run scope.
pub fn validate_visible_authority(
    value: &Value,
    environment: &HashMap<String, String>,
    workspace_id: &str,
    run_key: Option<&str>,
) -> Result<Option<Value>, Error> {
    if value.is_null() {
        return Ok(None);
    }
    let token = value["capabilityToken"].as_str().unwrap_or("");
    let expected = environment
        .get("CODEVALANCHE_DESKTOP_COMPUTER_USE_CAPABILITY")
        .map(String::as_str)
        .unwrap_or("");
    let platform = trimmed(
        environment
            .get("CODEVALANCHE_DESKTOP_PLATFORM")
            .map(String::as_str)
            .unwrap_or(""),
    );
    let workspace = trimmed(workspace_id);
    let run = trimmed(run_key.unwrap_or(""));
    if !value.is_object()
        || !generation(&value["version"], 1)
        || !hex_token(token)
        || !hex_token(expected)
        || !same_token(token, expected)
        || platform.is_empty()
        || workspace.is_empty()
        || run.is_empty()
        || value["workspaceId"].as_str() != Some(workspace.as_str())
        || value["runKey"].as_str() != Some(run.as_str())
        || value["capability"] != "codevalanche_desktop_visible_browser_input"
        || value["consent"] != "run_preview"
        || value["locality"] != "local"
    {
        return Err(Error::new(VISIBLE_AUTHORITY_REFUSAL));
    }
    Ok(Some(
        json!({"version":1,"capability":"codevalanche_desktop_visible_browser_input","capabilityToken":token,"consent":"run_preview","locality":"local","workspaceId":workspace,"runKey":run}),
    ))
}
pub fn assert_visible_input(
    required: bool,
    requested: Option<&Value>,
    stored: Option<&Value>,
    workspace: &str,
    run: Option<&str>,
    origin: &str,
    browser_visible: bool,
) -> Result<(), Error> {
    if !required {
        return Ok(());
    }
    let (Some(requested), Some(stored)) = (requested, stored) else {
        return Err(Error::new(VISIBLE_AUTHORITY_REFUSAL));
    };
    let token = requested["capabilityToken"].as_str().unwrap_or("");
    let stored_token = stored["capabilityToken"].as_str().unwrap_or("");
    if requested["workspaceId"].as_str() != Some(workspace)
        || requested["workspaceId"] != stored["workspaceId"]
        || requested["runKey"].as_str() != Some(run.unwrap_or(""))
        || requested["runKey"] != stored["runKey"]
        || !hex_token(token)
        || !same_token(token, stored_token)
        || requested["capability"] != "codevalanche_desktop_visible_browser_input"
        || requested["consent"] != "run_preview"
        || requested["locality"] != "local"
        || !matches!(origin, "reference" | "focused")
        || !browser_visible
    {
        return Err(Error::new(VISIBLE_AUTHORITY_REFUSAL));
    }
    Ok(())
}
fn hex_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|v| v.is_ascii_hexdigit())
}
fn same_token(left: &str, right: &str) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.bytes()
        .zip(right.bytes())
        .fold(0u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}
/// Pure viewport rule shared with visible dispatch; no scrolling or OS probe.
pub fn assert_visible_point(
    bounds: Option<&Value>,
    viewport: Option<&Value>,
) -> Result<(f64, f64), Error> {
    let (Some(bounds), Some(viewport)) = (bounds, viewport) else {
        return Err(Error::new(VISIBLE_BOUNDS_REFUSAL));
    };
    let numbers = [
        bounds["x"].as_f64(),
        bounds["y"].as_f64(),
        bounds["width"].as_f64(),
        bounds["height"].as_f64(),
        viewport["width"].as_f64(),
        viewport["height"].as_f64(),
    ];
    if numbers
        .iter()
        .any(|value| value.is_none_or(|n| !n.is_finite()))
    {
        return Err(Error::new(VISIBLE_BOUNDS_REFUSAL));
    }
    let [x, y, width, height, viewport_width, viewport_height] = numbers.map(Option::unwrap);
    if width <= 0.0
        || height <= 0.0
        || x < 0.0
        || y < 0.0
        || x + width > viewport_width
        || y + height > viewport_height
    {
        return Err(Error::new(VISIBLE_BOUNDS_REFUSAL));
    }
    Ok(((x + width / 2.0).round(), (y + height / 2.0).round()))
}
