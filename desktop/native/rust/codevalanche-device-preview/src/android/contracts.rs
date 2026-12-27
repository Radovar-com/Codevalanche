//! `codevalancheAndroidContracts.ts`.
use crate::{js, ordered::Json};
use serde_json::Value;

pub const ERROR_CODES: &[&str] = &[
    "sdk_missing", "acceleration", "space", "consent", "licence", "catalogue", "download", "checksum", "archive", "java",
    "busy", "boot", "crashed", "transport", "token", "ports", "permission", "input", "apk", "unavailable",
];

/// What Node throws: an `AndroidDeviceError` (its code is one of [`ERROR_CODES`]) or any other
/// failure (an abort, a socket error). The route and the start sequence treat the second kind
/// alike: `unavailable` on the wire, `boot` in the state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Android(&'static str),
    Other,
}

impl Failure {
    pub fn new(code: &'static str) -> Self {
        debug_assert!(ERROR_CODES.contains(&code), "{code}");
        Failure::Android(code)
    }
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Failure::Android(code) => Some(code),
            Failure::Other => None,
        }
    }
}
pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Debug, PartialEq)]
pub struct Image {
    pub id: String,
    pub api: f64,
    pub abi: String,
}
impl Image {
    pub fn json(&self) -> Json {
        Json::object().with("id", self.id.as_str()).with("api", number(self.api)).with("abi", self.abi.as_str())
    }
}
/// A JavaScript number as JSON prints it.
pub fn number(value: f64) -> Json {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        Json::Value(Value::from(value as i64))
    } else {
        Json::Value(Value::from(value))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sdk {
    pub root: String,
    pub emulator: String,
    pub adb: String,
    pub avd_manager_jar: Option<String>,
    pub images: Vec<Image>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub workspace_id: String,
    pub conversation_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub data_base64: String,
    pub sequence: u64,
}
impl Frame {
    pub fn json(&self) -> Json {
        use crate::preview_wire::Field;
        crate::preview_replies::StreamFrame {
            width: self.width.into(),
            height: self.height.into(),
            data_base64: &self.data_base64,
            sequence: self.sequence,
        }.write()
    }
}

/// `AndroidDeviceStatus`, with its keys in the order Node built them.
#[derive(Clone, Debug, PartialEq)]
pub struct Status(pub Json);

impl Status {
    pub fn idle() -> Self {
        Self(Json::object().with("phase", "idle"))
    }
    pub fn starting(sdk_root: &str) -> Self {
        Self(Json::object().with("phase", "starting").with("step", "device").with("sdkRoot", sdk_root))
    }
    pub fn running(sdk_root: &str, image_id: &str, device: &str) -> Self {
        Self(Json::object().with("phase", "running").with("sdkRoot", sdk_root).with("imageId", image_id).with("device", device))
    }
    pub fn error(code: &str) -> Self {
        Self(Json::object().with("phase", "error").with("error", code))
    }
    pub fn installing(step: &str, downloaded: u64, total: u64) -> Self {
        Self(Json::object().with("phase", "installing").with("step", step).with("downloaded", downloaded).with("total", total))
    }
    pub fn phase(&self) -> &str {
        match self.0.get("phase") {
            Some(Json::Value(Value::String(text))) => text,
            _ => "",
        }
    }
    pub fn error_code(&self) -> Option<&str> {
        match self.0.get("error") {
            Some(Json::Value(Value::String(text))) => Some(text),
            _ => None,
        }
    }
}

pub const ACTIONS: &[&str] = &["screenshot", "tap", "swipe", "type", "key", "rotate", "install", "launch", "logs"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Action {
    pub action: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub x2: Option<f64>,
    pub y2: Option<f64>,
    pub duration: Option<f64>,
    pub text: Option<String>,
    pub key: Option<String>,
    pub apk: Option<String>,
    pub component: Option<String>,
    pub url: Option<String>,
}

fn input() -> Failure {
    Failure::new("input")
}

fn is_component(text: &str) -> bool {
    // ^[a-zA-Z][\w.]*\/[a-zA-Z_.][\w.]*$
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '.';
    let Some((package, class)) = text.split_once('/') else { return false };
    let mut head = package.chars();
    let mut tail = class.chars();
    head.next().is_some_and(|c| c.is_ascii_alphabetic())
        && head.all(word)
        && tail.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '.')
        && tail.all(word)
}

/// `/\s/` of JavaScript.
fn js_space(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `validateAndroidAction`.
pub fn validate_action(value: &Value) -> Result<Action> {
    let object = value.as_object().ok_or_else(input)?;
    const FIELDS: [&str; 11] = ["action", "x", "y", "x2", "y2", "duration", "text", "key", "apk", "component", "url"];
    let action = object.get("action").and_then(Value::as_str).unwrap_or("");
    if object.keys().any(|key| !FIELDS.contains(&key.as_str())) || !ACTIONS.contains(&action) {
        return Err(input());
    }
    let mut out = Action { action: action.to_owned(), ..Action::default() };
    let integer = |key: &str| -> Result<Option<f64>> {
        match object.get(key) {
            None => Ok(None),
            Some(Value::Number(n)) => {
                let v = n.as_f64().ok_or_else(input)?;
                if v.fract() == 0.0 && (0.0..=100_000.0).contains(&v) { Ok(Some(v)) } else { Err(input()) }
            }
            Some(_) => Err(input()),
        }
    };
    out.x = integer("x")?;
    out.y = integer("y")?;
    out.x2 = integer("x2")?;
    out.y2 = integer("y2")?;
    out.duration = integer("duration")?;
    if action == "tap" && (out.x.is_none() || out.y.is_none()) {
        return Err(input());
    }
    if action == "swipe" && (out.x.is_none() || out.y.is_none() || out.x2.is_none() || out.y2.is_none()) {
        return Err(input());
    }
    let string = |key: &str| -> Result<Option<String>> {
        match object.get(key) {
            None => Ok(None),
            Some(Value::String(text)) if !text.contains('\0') && js::utf16_len(text) <= 4096 => Ok(Some(text.clone())),
            Some(_) => Err(input()),
        }
    };
    out.text = string("text")?;
    out.key = string("key")?;
    out.apk = string("apk")?;
    out.component = string("component")?;
    out.url = string("url")?;
    if action == "type" && out.text.is_none() {
        return Err(input());
    }
    const KEYS: [&str; 9] = ["Home", "GoBack", "Enter", "Backspace", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
    if action == "key" && !KEYS.contains(&out.key.as_deref().unwrap_or("")) {
        return Err(Failure::new("input"));
    }
    if action == "install" {
        let apk = out.apk.as_deref();
        if !apk.is_some_and(|apk| apk.ends_with(".apk") && !apk.starts_with('-') && !apk.contains('\n')) {
            return Err(Failure::new("apk"));
        }
    }
    let url_empty = out.url.as_deref().is_none_or(str::is_empty);
    if action == "launch" && url_empty && !is_component(out.component.as_deref().unwrap_or("")) {
        return Err(input());
    }
    if let Some(text) = out.url.as_deref().filter(|text| !text.is_empty()) {
        let parsed = url::Url::parse(text).map_err(|_| input())?;
        let bad = |c: char| js_space(c) || "'\"`$;|&<>\\".contains(c);
        if !matches!(parsed.scheme(), "http" | "https") || !parsed.username().is_empty() || parsed.password().is_some() || text.chars().any(bad) {
            return Err(input());
        }
    }
    Ok(out)
}
