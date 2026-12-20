//! `IosPreviewRequestSchema` (a strict zod object) and `validateIosAction`.
use super::{
    profiles::{self, Theme},
    IosError,
};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
    Screenshot,
    Tap,
    Type,
    Rotate,
    Model,
    Theme,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Action {
    pub kind: ActionKind,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub text: Option<String>,
    pub observation_id: Option<String>,
    pub model: Option<String>,
    pub theme: Option<Theme>,
}
pub type Request = Action;

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// zod's `.max(n)` counts code points, `validateIosAction`'s check counts UTF-16 units.
fn code_points(text: &str) -> usize {
    text.chars().count()
}

/// The strict schema: exactly these keys, `x`/`y` finite numbers, bounded strings.
pub fn parse(input: &Value) -> Option<Action> {
    let object = input.as_object()?;
    const KEYS: [&str; 7] = ["action", "x", "y", "text", "observationId", "model", "theme"];
    if object.keys().any(|key| !KEYS.contains(&key.as_str())) {
        return None;
    }
    let kind = match object.get("action")?.as_str()? {
        "screenshot" => ActionKind::Screenshot,
        "tap" => ActionKind::Tap,
        "type" => ActionKind::Type,
        "rotate" => ActionKind::Rotate,
        "model" => ActionKind::Model,
        "theme" => ActionKind::Theme,
        _ => return None,
    };
    let number = |key: &str| -> Result<Option<f64>, ()> {
        match object.get(key) {
            None => Ok(None),
            Some(Value::Number(n)) => n.as_f64().filter(|v| v.is_finite()).map(Some).ok_or(()),
            Some(_) => Err(()),
        }
    };
    let string = |key: &str, max: usize| -> Result<Option<String>, ()> {
        match object.get(key) {
            None => Ok(None),
            Some(Value::String(text)) if code_points(text) <= max => Ok(Some(text.clone())),
            Some(_) => Err(()),
        }
    };
    let theme = match object.get("theme") {
        None => None,
        Some(Value::String(text)) if text == "light" => Some(Theme::Light),
        Some(Value::String(text)) if text == "dark" => Some(Theme::Dark),
        Some(_) => return None,
    };
    Some(Action {
        kind,
        x: number("x").ok()?,
        y: number("y").ok()?,
        text: string("text", 8000).ok()?,
        observation_id: string("observationId", 80).ok()?,
        model: string("model", 40).ok()?,
        theme,
    })
}

/// `validateIosAction`: `observation` is the action's own id when the controller
/// still holds it, else none.
pub fn validate(action: &Action, size: (u32, u32), observation: Option<&str>) -> Result<(), IosError> {
    let input = matches!(action.kind, ActionKind::Tap | ActionKind::Type);
    if input && (observation.is_none() || action.observation_id.as_deref() != observation) {
        return Err(IosError::new("ios_observation_stale"));
    }
    if action.kind == ActionKind::Tap {
        let inside = |value: Option<f64>, limit: u32| value.is_some_and(|v| v.is_finite() && v >= 0.0 && v < f64::from(limit));
        if !inside(action.x, size.0) || !inside(action.y, size.1) {
            return Err(IosError::new("ios_coordinates_invalid"));
        }
    }
    if action.kind == ActionKind::Type && action.text.as_deref().is_none_or(|text| utf16_len(text) > 8000) {
        return Err(IosError::new("ios_text_invalid"));
    }
    if action.kind == ActionKind::Model {
        profiles::profile(action.model.as_deref().unwrap_or(""))?;
    }
    if action.kind == ActionKind::Theme && action.theme.is_none() {
        return Err(IosError::new("ios_theme_invalid"));
    }
    Ok(())
}
