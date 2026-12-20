use super::*;

pub(super) fn preview_input(body: &[u8]) -> Option<(Value, crate::RawFields)> {
    let text = String::from_utf8_lossy(body);
    let raw = crate::parse_fields(text.trim_start_matches('\u{feff}'))?;
    let keys = [
        "action",
        "workspaceId",
        "artifactWorkspaceId",
        "runKey",
        "sessionKey",
        "requestId",
        "url",
        "origin",
        "prepareOnly",
        "runBoundLifetime",
        "consentTimeoutMs",
        "expectedLaunchId",
        "viewport",
        "trustedVisibleInputAuthority",
        "trustedVisibleInputRequired",
        "popupPolicy",
        "downloadAuthorization",
        "selector",
        "ref",
        "snapshotId",
        "targetSelector",
        "targetRef",
        "targetSnapshotId",
        "text",
        "clear",
        "submit",
        "key",
        "deltaX",
        "deltaY",
        "direction",
        "waitUntil",
        "timeoutMs",
        "waitForSelector",
        "waitForText",
        "waitForTimeoutMs",
        "waitMs",
        "forceReload",
        "includeScreenshot",
        "maxTextLength",
        "fullPage",
        "allRuns",
    ];
    let mut value = project_fields(&raw, &keys);
    for (key, fields) in [
        ("viewport", vec!["width", "height"]),
        ("popupPolicy", vec!["mode", "decidedBy", "reason"]),
        (
            "downloadAuthorization",
            vec!["granted", "grantedBy", "reason"],
        ),
        (
            "trustedVisibleInputAuthority",
            vec![
                "version",
                "capability",
                "capabilityToken",
                "consent",
                "locality",
                "workspaceId",
                "runKey",
            ],
        ),
    ] {
        if let Some(nested) = raw.get(key).and_then(|raw| crate::parse_fields(raw.get())) {
            value[key] = project_fields(&nested, &fields);
        }
    }
    Some((value, raw))
}
pub(super) fn project_fields(raw: &crate::RawFields, keys: &[&str]) -> Value {
    let mut result = serde_json::Map::new();
    for key in keys {
        let Some(raw) = raw.get(*key) else { continue };
        let value = match serde_json::from_str(raw.get()) {
            Ok(value) => value,
            Err(_) => match raw.get().as_bytes().first() {
                Some(b'{') => json!({}),
                Some(b'[') => json!([]),
                Some(b'"') if matches!(*key, "url" | "origin") => Value::String(
                    Utf16String::from_json(raw.get())
                        .expect("validated JSON string")
                        .to_url_input(),
                ),
                Some(b'"')
                    if matches!(
                        *key,
                        "width"
                            | "height"
                            | "timeoutMs"
                            | "waitMs"
                            | "waitForTimeoutMs"
                            | "maxTextLength"
                    ) =>
                {
                    Value::String("NaN".into())
                }
                Some(b'"') if *key == "action" => Value::String("__invalid_action__".into()),
                _ => Value::Null,
            },
        };
        result.insert((*key).into(), value);
    }
    Value::Object(result)
}
pub(super) fn resolve_input_target(
    input: &Value,
    raw: &crate::RawFields,
    prefix: &str,
    context: &targets::TargetContext<'_>,
) -> Result<targets::ResolvedTarget, Error> {
    let mut view = input.clone();
    let (selector, reference, snapshot) = if prefix == "target" {
        ("targetSelector", "targetRef", "targetSnapshotId")
    } else {
        ("selector", "ref", "snapshotId")
    };
    for (key, invalid) in [
        (reference, "!"),
        (snapshot, "__unmatchable_snapshot__"),
        (selector, "__raw_selector__"),
    ] {
        if crate::field_utf(raw, key).is_some_and(|value| value.to_unicode().is_none()) {
            view[key] = Value::String(invalid.into());
        }
    }
    let mut target = targets::resolve_target(&view, prefix, context)?;
    if !target.is_reference {
        if let Some(selector) =
            crate::field_utf(raw, selector).filter(|value| value.to_unicode().is_none())
        {
            let selector = selector.trimmed();
            // This scalar view is used only by the shared structural gate. Each
            // original code unit keeps its length and C0 value; dispatch uses the
            // untouched JSON literal below, never this validation view.
            let gate = selector
                .as_units()
                .iter()
                .map(|unit| {
                    if *unit < 128 {
                        char::from_u32(*unit as u32).unwrap()
                    } else {
                        'x'
                    }
                })
                .collect::<String>();
            targets::assert_selector_dispatchable(&gate)?;
            target.selector = targets::TargetSelector::JsonLiteral(selector.json_text());
        }
    }
    Ok(target)
}
pub(super) fn check_visible(
    session: &mut Session,
    scope: &OperationScope,
    input: &Value,
    is_reference: bool,
    required: bool,
    cancel: &BrowserCancellation,
) -> Result<(), Error> {
    targets::assert_visible_input(
        required,
        input.get("trustedVisibleInputAuthority"),
        session.visible_authority.as_ref(),
        &scope.artifact,
        input["runKey"].as_str(),
        if is_reference {
            "reference"
        } else {
            "selector"
        },
        session.headed,
    )?;
    if required {
        session.browser.focus_visible(&cancel.cdp)?;
    }
    Ok(())
}
pub(super) fn selector_literal(target: &targets::ResolvedTarget) -> Result<String, Error> {
    match &target.selector {
        targets::TargetSelector::Scalar(selector) => Ok(serde_json::to_string(selector)?),
        targets::TargetSelector::JsonLiteral(literal) => Ok(literal.clone()),
    }
}
pub(super) fn target_point(
    session: &mut Session,
    target: &targets::ResolvedTarget,
    visible: bool,
    cancel: &BrowserCancellation,
) -> Result<(f64, f64), Error> {
    if target.is_reference {
        return session.browser.resolve_reference_json_point(
            &selector_literal(target)?,
            !visible,
            &cancel.cdp,
        );
    }
    match &target.selector {
        targets::TargetSelector::Scalar(selector) if visible => session
            .browser
            .resolve_visible_target_point(selector, &cancel.cdp),
        targets::TargetSelector::Scalar(selector) => {
            session.browser.resolve_target_point(selector, &cancel.cdp)
        }
        targets::TargetSelector::JsonLiteral(literal) => {
            session
                .browser
                .resolve_target_json_point(literal, !visible, &cancel.cdp)
        }
    }
}
pub(super) fn owned_download(directory: &Path, path: &Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return false;
    }
    for ancestor in path.ancestors() {
        let Ok(metadata) = fs::symlink_metadata(ancestor) else {
            return false;
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return false;
            }
        }
        if metadata.file_type().is_symlink() {
            return false;
        }
    }
    let (Ok(root), Ok(file)) = (fs::canonicalize(directory), fs::canonicalize(path)) else {
        return false;
    };
    if !file.starts_with(root) {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    metadata.is_file()
        && !metadata.file_type().is_symlink()
        && codevalanche_contained_fs::hard_link::link_count(path).is_ok_and(|count| count == 1)
}
pub(super) fn local_preview(url: &url::Url) -> bool {
    url.scheme() == "http"
        && matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
}
pub(super) fn on_origin(url: &str, origin: &str) -> bool {
    url::Url::parse(url).is_ok_and(|url| url.origin().ascii_serialization() == origin)
}
pub(super) fn assert_origin(session: &Session) -> Result<(), Error> {
    if on_origin(session.browser.current_url(), &session.origin) {
        Ok(())
    } else {
        Err(Error::new(
            "Preview browser navigation left the active workspace preview origin.",
        ))
    }
}
pub(super) fn comparable_url(value: &str) -> String {
    url::Url::parse(value)
        .map(|mut url| {
            url.set_fragment(None);
            url.to_string()
        })
        .unwrap_or_else(|_| value.into())
}
pub(super) fn numeric(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(v) => Some(u8::from(*v) as f64),
        Value::Number(v) => v.as_f64(),
        Value::String(v) => {
            let v = v.trim_matches(|c: char| {
                c.is_ascii_whitespace()
                    || matches!(
                        c,
                        '\u{00a0}' | '\u{1680}' | '\u{2000}'
                            ..='\u{200a}'
                                | '\u{2028}'
                                | '\u{2029}'
                                | '\u{202f}'
                                | '\u{205f}'
                                | '\u{3000}'
                                | '\u{feff}'
                    )
            });
            if v.is_empty() {
                Some(0.0)
            } else if let Some(v) = v.strip_prefix("0x").or_else(|| v.strip_prefix("0X")) {
                u64::from_str_radix(v, 16).ok().map(|v| v as f64)
            } else if let Some(v) = v.strip_prefix("0b").or_else(|| v.strip_prefix("0B")) {
                u64::from_str_radix(v, 2).ok().map(|v| v as f64)
            } else if let Some(v) = v.strip_prefix("0o").or_else(|| v.strip_prefix("0O")) {
                u64::from_str_radix(v, 8).ok().map(|v| v as f64)
            } else {
                v.parse().ok()
            }
        }
        _ => None,
    }
}
pub(super) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(Value::Number(v)) => v.as_f64().is_some_and(|v| v != 0.0 && !v.is_nan()),
        Some(Value::String(v)) => !v.is_empty(),
        _ => true,
    }
}
pub(super) fn viewport_requested(input: &Value) -> bool {
    input
        .get("viewport")
        .is_some_and(|v| truthy(v.get("width")) || truthy(v.get("height")))
}
pub(super) fn number(value: Option<&Value>, fallback: f64, min: f64, max: f64) -> f64 {
    value
        .and_then(numeric)
        .filter(|v| v.is_finite())
        .map(|v| (v + 0.5).floor().clamp(min, max))
        .unwrap_or(fallback)
}
pub(super) fn viewport(value: Option<&Value>) -> (u32, u32) {
    (
        number(value.and_then(|v| v.get("width")), 1365.0, 320.0, 2400.0) as u32,
        number(value.and_then(|v| v.get("height")), 900.0, 320.0, 1800.0) as u32,
    )
}
pub(super) fn wheel(value: Option<&Value>) -> f64 {
    number(value, 0.0, -2000.0, 2000.0)
}
pub(super) fn failure(error: Error, phase: &str) -> BrowserAnswer {
    if error
        .code
        .starts_with("trusted_visible_browser_input_refused:")
        || matches!(
            error.code.as_str(),
            "Preview browser wheel input requires a non-zero bounded delta."
                | "Preview browser navigation left the active workspace preview origin."
        )
    {
        return BrowserAnswer::json(500, json!({"ok":false,"error":error.code}));
    }
    let code = if error.code.starts_with("Browser") {
        error.code.as_str()
    } else if error.code == "browser_timeout" {
        if phase == "navigation" {
            "BrowserNavigationTimeout"
        } else {
            "BrowserActionTimeout"
        }
    } else if error.code == "browser_target_not_visible" {
        "BrowserTargetUnavailable"
    } else if error.code.contains("disconnected") {
        "BrowserTargetCrashed"
    } else {
        "BrowserUnknownFailure"
    };
    BrowserAnswer::json(500, json!({"ok":false,"error":code,"code":code}))
}
