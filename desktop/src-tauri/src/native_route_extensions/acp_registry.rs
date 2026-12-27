//! L5c: `GET|POST /api/codevalanche-desktop/providers/acp/registry` in the
//! shell (`app/api/codevalanche-desktop/providers/acp/registry/route.ts`).
//!
//! The ACP registry is a catalog cache only (`codevalancheDesktopAcpRegistry.ts`,
//! `codevalancheAcpRegistryCache.ts`, `codevalancheAcpRegistry.ts`): GET
//! answers the cached catalog without any network action, POST refreshes it
//! from the registry CDN through the governed transport (`artifact_download`,
//! no redirects, 10 s, 4 MiB) and publishes it to `acp-registry-cache.json` in
//! the profile, the same file Node reads and writes. No executable, identity,
//! account or credential is touched here.
//!
//! The answer is byte-compatible with Node's: the registry document is
//! validated by the zod schema's rules and re-emitted in its output order
//! (declared keys first, then passthrough keys in JavaScript object order),
//! and every body is serialized with `JSON.stringify`'s number and string
//! rules, so `revision` (sha256 of the document's JSON) is the same value.
//!
//! `runtime.npx` / `runtime.uvx` say whether the person's own package
//! managers can install an npx / uvx registry agent. The desktop ships no
//! Node: npx needs the person's `npm` (its `npm-cli.js`) and their `node` on
//! PATH; uvx needs their `uv`.
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use codevalanche_ai_connections::{storage, HttpRequest, HttpTransport};
use http::Method;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

/// The ACP registry is the agent runtime's catalog: the row follows FN-3's
/// flag (held in this build, so Node keeps answering until FN-3 is enabled).
pub const FLAG: &str = crate::native_route_extensions::agents::FLAG;
pub const PATH: &str = "/api/codevalanche-desktop/providers/acp/registry";
const LEGACY_PATH: &str = "/api/creator-desktop/providers/acp/registry";
pub const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const CACHE_FILE: &str = "acp-registry-cache.json";
const CACHE_MAX_BYTES: usize = 5 * 1024 * 1024;
const DOCUMENT_MAX_BYTES: usize = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS: u64 = 10_000;
/// Node reads no body; one the Studio never sends is still accepted up to this.
const MAX_BODY: usize = 64 * 1024;
/// Deeper documents cannot be re-serialized by Node either (its stringify
/// overflows and the refresh keeps the previous catalog).
const MAX_DEPTH: usize = 512;
const READERS_MAX: usize = 16;

// ---------------------------------------------------------------------------
// JSON with JavaScript object order and `JSON.stringify` output.

#[derive(Clone, Debug, PartialEq)]
pub enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<J>),
    Obj(Vec<(String, J)>),
}

impl J {
    fn get(&self, key: &str) -> Option<&J> {
        match self {
            J::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn str(&self) -> Option<&str> {
        match self {
            J::Str(s) => Some(s),
            _ => None,
        }
    }
}

/// An ECMAScript array index (`"0"`, `"17"`, below 2^32 - 1): such keys come
/// first, ascending, in a JavaScript object.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u32::MAX as u64).map(|n| n as u32)
}

/// Keys in `JSON.parse` order: array indices ascending, then insertion order.
fn js_ordered(entries: Vec<(String, J)>) -> Vec<(String, J)> {
    let (mut indices, named): (Vec<_>, Vec<_>) = entries.into_iter().partition(|(k, _)| array_index(k).is_some());
    indices.sort_by_key(|(k, _)| array_index(k));
    indices.into_iter().chain(named).collect()
}

struct Parser<'a> {
    text: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.at < self.text.len() && matches!(self.text[self.at], b' ' | b'\t' | b'\n' | b'\r') {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> bool {
        self.ws();
        if self.text.get(self.at) == Some(&byte) {
            self.at += 1;
            true
        } else {
            false
        }
    }
    fn literal(&mut self, word: &str) -> Option<()> {
        self.text[self.at..].starts_with(word.as_bytes()).then(|| self.at += word.len())
    }
    fn string(&mut self) -> Option<String> {
        if self.text.get(self.at) != Some(&b'"') {
            return None;
        }
        self.at += 1;
        let mut units: Vec<u16> = Vec::new();
        loop {
            let byte = *self.text.get(self.at)?;
            match byte {
                b'"' => {
                    self.at += 1;
                    // A lone surrogate has no UTF-8 form: refused as invalid.
                    return String::from_utf16(&units).ok();
                }
                b'\\' => {
                    let escape = *self.text.get(self.at + 1)?;
                    self.at += 2;
                    let unit = match escape {
                        b'"' => 0x22,
                        b'\\' => 0x5c,
                        b'/' => 0x2f,
                        b'b' => 0x08,
                        b'f' => 0x0c,
                        b'n' => 0x0a,
                        b'r' => 0x0d,
                        b't' => 0x09,
                        b'u' => {
                            let hex = std::str::from_utf8(self.text.get(self.at..self.at + 4)?).ok()?;
                            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                                return None;
                            }
                            self.at += 4;
                            u16::from_str_radix(hex, 16).ok()?
                        }
                        _ => return None,
                    };
                    units.push(unit);
                }
                0x00..=0x1f => return None,
                _ => {
                    let rest = std::str::from_utf8(&self.text[self.at..]).ok().or_else(|| {
                        // Take only the next character's bytes.
                        let width = match byte {
                            0x00..=0x7f => 1,
                            0xc0..=0xdf => 2,
                            0xe0..=0xef => 3,
                            _ => 4,
                        };
                        std::str::from_utf8(self.text.get(self.at..self.at + width)?).ok()
                    })?;
                    let character = rest.chars().next()?;
                    let mut buffer = [0u16; 2];
                    units.extend_from_slice(character.encode_utf16(&mut buffer));
                    self.at += character.len_utf8();
                }
            }
        }
    }
    fn number(&mut self) -> Option<f64> {
        let start = self.at;
        let digits = |p: &mut Self| {
            let begin = p.at;
            while p.text.get(p.at).is_some_and(u8::is_ascii_digit) {
                p.at += 1;
            }
            p.at > begin
        };
        if self.text.get(self.at) == Some(&b'-') {
            self.at += 1;
        }
        if self.text.get(self.at) == Some(&b'0') {
            self.at += 1;
        } else if !digits(self) {
            return None;
        }
        if self.text.get(self.at) == Some(&b'.') {
            self.at += 1;
            if !digits(self) {
                return None;
            }
        }
        if matches!(self.text.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.text.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if !digits(self) {
                return None;
            }
        }
        let value: f64 = std::str::from_utf8(&self.text[start..self.at]).ok()?.parse().ok()?;
        value.is_finite().then_some(value)
    }
    fn value(&mut self, depth: usize) -> Option<J> {
        if depth > MAX_DEPTH {
            return None;
        }
        self.ws();
        match *self.text.get(self.at)? {
            b'n' => self.literal("null").map(|_| J::Null),
            b't' => self.literal("true").map(|_| J::Bool(true)),
            b'f' => self.literal("false").map(|_| J::Bool(false)),
            b'"' => self.string().map(J::Str),
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                if self.eat(b']') {
                    return Some(J::Arr(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    if self.eat(b']') {
                        return Some(J::Arr(items));
                    }
                    if !self.eat(b',') {
                        return None;
                    }
                }
            }
            b'{' => {
                self.at += 1;
                let mut entries: Vec<(String, J)> = Vec::new();
                if self.eat(b'}') {
                    return Some(J::Obj(entries));
                }
                loop {
                    self.ws();
                    let key = self.string()?;
                    if !self.eat(b':') {
                        return None;
                    }
                    let value = self.value(depth + 1)?;
                    // A repeated key keeps its first position and its last value.
                    match entries.iter_mut().find(|(k, _)| *k == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                    if self.eat(b'}') {
                        return Some(J::Obj(js_ordered(entries)));
                    }
                    if !self.eat(b',') {
                        return None;
                    }
                }
            }
            _ => self.number().map(J::Num),
        }
    }
}

/// `JSON.parse`, `None` on anything it would reject.
pub fn parse(text: &str) -> Option<J> {
    let mut parser = Parser { text: text.as_bytes(), at: 0 };
    let value = parser.value(0)?;
    parser.ws();
    (parser.at == parser.text.len()).then_some(value)
}

/// `Number.prototype.toString()` for a finite double.
pub fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = digits.len() as i64;
    let n = exponent.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    format!("{sign}{body}")
}

fn js_string(out: &mut String, value: &str) {
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `JSON.stringify(value)` (`indent: None`) or `JSON.stringify(value, null, 2)`.
pub fn stringify(value: &J, indent: Option<usize>) -> String {
    fn write(out: &mut String, value: &J, indent: Option<usize>, level: usize) {
        let newline = |out: &mut String, level: usize| {
            if let Some(width) = indent {
                out.push('\n');
                out.push_str(&" ".repeat(width * level));
            }
        };
        match value {
            J::Null => out.push_str("null"),
            J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            J::Num(n) => out.push_str(&js_number(*n)),
            J::Str(s) => js_string(out, s),
            J::Arr(items) if items.is_empty() => out.push_str("[]"),
            J::Obj(entries) if entries.is_empty() => out.push_str("{}"),
            J::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    write(out, item, indent, level + 1);
                }
                newline(out, level);
                out.push(']');
            }
            J::Obj(entries) => {
                out.push('{');
                for (i, (key, item)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    js_string(out, key);
                    out.push(':');
                    if indent.is_some() {
                        out.push(' ');
                    }
                    write(out, item, indent, level + 1);
                }
                newline(out, level);
                out.push('}');
            }
        }
    }
    let mut out = String::new();
    write(&mut out, value, indent, 0);
    out
}

// ---------------------------------------------------------------------------
// `parseCodevalancheAcpRegistry`: the zod schema's rules and output order.

fn units(value: &str) -> usize {
    value.encode_utf16().count()
}

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,127}$").unwrap());
static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9][A-Za-z0-9.+_-]{0,127}$").unwrap());
static SHA256: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-fA-F0-9]{64}$").unwrap());
static NPM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*@[^@]+$").unwrap());
static UV: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:==|@)[^=@]+$").unwrap());

type Checked = Result<J, ()>;

/// `z.object({...}).passthrough()`: the declared keys that are present, in
/// declaration order, then every other key as it was.
fn object(value: &J, declared: &[(&str, &dyn Fn(&J) -> Checked, bool)]) -> Checked {
    let J::Obj(entries) = value else { return Err(()) };
    let mut out = Vec::new();
    for (key, check, optional) in declared {
        match value.get(key) {
            Some(item) => out.push((key.to_string(), check(item)?)),
            None if *optional => {}
            None => return Err(()),
        }
    }
    out.extend(entries.iter().filter(|(k, _)| !declared.iter().any(|(d, _, _)| d == k)).cloned());
    // A JavaScript object lists array-index keys first, whatever zod added first.
    Ok(J::Obj(js_ordered(out)))
}

fn text(value: &J) -> Checked {
    match value {
        J::Str(s) if units(s) <= 16_384 => Ok(value.clone()),
        _ => Err(()),
    }
}
fn nonempty_text(value: &J) -> Checked {
    text(value).and_then(|v| if v.str().is_some_and(|s| !s.is_empty()) { Ok(v) } else { Err(()) })
}
fn args(value: &J) -> Checked {
    match value {
        J::Arr(items) if items.len() <= 256 => Ok(J::Arr(items.iter().map(text).collect::<Result<_, _>>()?)),
        _ => Err(()),
    }
}
/// `z.record(z.string(), check)`.
fn record(value: &J, check: &dyn Fn(&J) -> Checked) -> Checked {
    match value {
        J::Obj(entries) => Ok(J::Obj(entries.iter().map(|(k, v)| Ok((k.clone(), check(v)?))).collect::<Result<_, ()>>()?)),
        _ => Err(()),
    }
}
fn env(value: &J) -> Checked {
    record(value, &text)
}
fn https(value: &J) -> Checked {
    let s = text(value)?;
    let url = url::Url::parse(s.str().unwrap_or_default()).map_err(|_| ())?;
    if url.scheme() == "https" && url.username().is_empty() && url.password().is_none() && url.fragment().is_none_or(str::is_empty) {
        Ok(s)
    } else {
        Err(())
    }
}
fn relative_command(value: &J) -> Checked {
    let s = text(value)?;
    let command = s.str().unwrap_or_default();
    let valid = !command.is_empty()
        && !command.starts_with(['/', '\\'])
        && !command.contains(':')
        && command.chars().all(|c| c as u32 >= 32)
        && !command.split(['/', '\\']).any(|segment| segment == "..");
    if valid {
        Ok(s)
    } else {
        Err(())
    }
}
fn matching(regex: &'static LazyLock<Regex>) -> impl Fn(&J) -> Checked {
    move |value| match value {
        J::Str(s) if regex.is_match(s) => Ok(value.clone()),
        _ => Err(()),
    }
}
fn bounded(min: usize, max: usize) -> impl Fn(&J) -> Checked {
    move |value| match value {
        J::Str(s) if (min..=max).contains(&units(s)) => Ok(value.clone()),
        _ => Err(()),
    }
}
fn binary(value: &J) -> Checked {
    object(value, &[("archive", &https, false), ("cmd", &relative_command, false), ("args", &args, true), ("env", &env, true), ("sha256", &matching(&SHA256), true)])
}
fn package(value: &J) -> Checked {
    object(value, &[("package", &nonempty_text, false), ("args", &args, true), ("env", &env, true)])
}
fn distribution(value: &J) -> Checked {
    object(value, &[("npx", &package, true), ("uvx", &package, true), ("binary", &|v| record(v, &binary), true)])
}
fn entry(value: &J) -> Checked {
    let out = object(
        value,
        &[
            ("id", &matching(&ID), false),
            ("name", &bounded(1, 256), false),
            ("version", &matching(&VERSION), false),
            ("distribution", &distribution, false),
            ("description", &bounded(0, 128 * 1024), true),
            ("license", &text, true),
            ("repository", &https, true),
            ("website", &https, true),
        ],
    )?;
    let version = out.get("version").and_then(J::str).unwrap_or_default();
    let distribution = out.get("distribution");
    if let Some(npm) = distribution.and_then(|d| d.get("npx")).and_then(|p| p.get("package")).and_then(J::str) {
        if !npm.is_empty() && (!NPM.is_match(npm) || !npm.ends_with(&format!("@{version}"))) {
            return Err(());
        }
    }
    if let Some(uv) = distribution.and_then(|d| d.get("uvx")).and_then(|p| p.get("package")).and_then(J::str) {
        if !uv.is_empty() && (!UV.is_match(uv) || !["==", "@"].iter().any(|separator| uv.ends_with(&format!("{separator}{version}")))) {
            return Err(());
        }
    }
    Ok(out)
}
fn agents(value: &J) -> Checked {
    match value {
        J::Arr(items) if items.len() <= 10_000 => Ok(J::Arr(items.iter().map(entry).collect::<Result<_, _>>()?)),
        _ => Err(()),
    }
}

/// `parseCodevalancheAcpRegistry`: the validated document, or `None`
/// (`acp_registry_invalid`).
pub fn parse_registry(value: &J) -> Option<J> {
    let version = |v: &J| if v.str() == Some("1.0.0") { Ok(v.clone()) } else { Err(()) };
    let document = object(value, &[("version", &version, false), ("agents", &agents, false)]).ok()?;
    let J::Arr(list) = document.get("agents")? else { return None };
    let ids: std::collections::HashSet<&str> = list.iter().filter_map(|a| a.get("id").and_then(J::str)).collect();
    (ids.len() == list.len()).then_some(document)
}

// ---------------------------------------------------------------------------
// The catalog reader (`createCodevalancheAcpRegistryReader`).

#[derive(Clone)]
struct Cache {
    fetched_at: f64,
    document: J,
}

impl Cache {
    fn to_json(&self) -> J {
        J::Obj(vec![
            ("schemaVersion".into(), J::Num(1.0)),
            ("source".into(), J::Str(REGISTRY_URL.into())),
            ("fetchedAt".into(), J::Num(self.fetched_at)),
            ("document".into(), self.document.clone()),
        ])
    }
}

/// The file and network sides of the reader.
pub trait RegistryIo: Send + Sync {
    fn read_cache(&self) -> Option<String>;
    fn write_cache(&self, text: &str) -> Result<(), ()>;
    /// The document's body, or `Err` for any transport or status failure.
    fn fetch(&self) -> Result<Vec<u8>, ()>;
    fn now_ms(&self) -> f64;
}

pub struct Reader {
    io: Box<dyn RegistryIo>,
    state: Mutex<(Option<Cache>, u64)>,
    publication: Mutex<()>,
}

impl Reader {
    pub fn new(io: Box<dyn RegistryIo>) -> Self {
        let current = io.read_cache().and_then(|text| parse(&text)).and_then(|raw| {
            let fetched_at = match raw.get("fetchedAt") {
                Some(J::Num(n)) if *n >= 0.0 => *n,
                _ => return None,
            };
            if raw.get("schemaVersion") != Some(&J::Num(1.0)) || raw.get("source").and_then(J::str) != Some(REGISTRY_URL) {
                return None;
            }
            Some(Cache { fetched_at, document: parse_registry(raw.get("document")?)? })
        });
        Self { io, state: Mutex::new((current, 0)), publication: Mutex::new(()) }
    }

    fn snapshot(&self, live: bool) -> J {
        let current = self.state.lock().map(|s| s.0.clone()).unwrap_or(None);
        let source = ("source".to_string(), J::Str(REGISTRY_URL.into()));
        match current {
            Some(cache) => {
                let revision = format!("{:x}", Sha256::digest(stringify(&cache.document, None).as_bytes()));
                J::Obj(vec![
                    ("state".into(), J::Str(if live { "live" } else { "cached" }.into())),
                    ("entries".into(), cache.document.get("agents").cloned().unwrap_or(J::Arr(vec![]))),
                    source,
                    ("fetchedAt".into(), J::Num(cache.fetched_at)),
                    ("ageMs".into(), J::Num((self.io.now_ms() - cache.fetched_at).max(0.0))),
                    ("revision".into(), J::Str(revision)),
                ])
            }
            None => J::Obj(vec![
                ("state".into(), J::Str("unavailable".into())),
                ("entries".into(), J::Arr(vec![])),
                source,
                ("fetchedAt".into(), J::Null),
                ("ageMs".into(), J::Null),
                ("revision".into(), J::Null),
            ]),
        }
    }

    /// `read({ refresh, allowNetwork: refresh })`.
    pub fn read(&self, refresh: bool) -> J {
        if !refresh {
            return self.snapshot(false);
        }
        let request = {
            let Ok(mut state) = self.state.lock() else { return self.snapshot(false) };
            state.1 += 1;
            state.1
        };
        let document = self
            .io
            .fetch()
            .ok()
            .filter(|body| body.len() <= DOCUMENT_MAX_BYTES)
            .and_then(|body| String::from_utf8(body).ok())
            .and_then(|text| parse(&text))
            .and_then(|value| parse_registry(&value));
        let Some(document) = document else { return self.snapshot(false) };
        let candidate = Cache { fetched_at: self.io.now_ms(), document };
        {
            let _publication = self.publication.lock();
            let latest = self.state.lock().map(|s| s.1).unwrap_or(0);
            if request == latest {
                let text = format!("{}\n", stringify(&candidate.to_json(), Some(2)));
                if self.io.write_cache(&text).is_err() {
                    return self.snapshot(false);
                }
                if let Ok(mut state) = self.state.lock() {
                    state.0 = Some(candidate);
                }
            }
        }
        let live = self.state.lock().map(|s| s.1 == request).unwrap_or(false);
        self.snapshot(live)
    }
}

/// The profile's file and the governed outbound transport.
struct ProfileIo {
    file: PathBuf,
    transport: Arc<dyn HttpTransport>,
}

impl RegistryIo for ProfileIo {
    fn read_cache(&self) -> Option<String> {
        let bytes = storage::read_bytes(&self.file, CACHE_MAX_BYTES).ok()??;
        String::from_utf8(bytes).ok()
    }
    fn write_cache(&self, text: &str) -> Result<(), ()> {
        storage::write_bytes_atomic(&self.file, text.as_bytes()).map_err(|_| ())
    }
    fn fetch(&self) -> Result<Vec<u8>, ()> {
        let response = self
            .transport
            .execute(HttpRequest {
                method: "GET".into(),
                url: REGISTRY_URL.into(),
                headers: [("accept".to_string(), "application/json".to_string())].into(),
                body: Vec::new(),
                timeout_ms: FETCH_TIMEOUT_MS,
                max_bytes: DOCUMENT_MAX_BYTES + 1,
                purpose: "artifact_download",
            })
            .map_err(|_| ())?;
        // `redirect: "error"` and `response.ok`: any other status fails.
        if !(200..300).contains(&response.status) {
            return Err(());
        }
        Ok(response.body)
    }
    fn now_ms(&self) -> f64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0)
    }
}

// ---------------------------------------------------------------------------
// `resolveCodevalancheAcpPackageTools`, on the person's own installs.

pub use codevalanche_platform::launch::executable_on_path;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackageTools {
    pub node: Option<PathBuf>,
    pub npm_cli: Option<PathBuf>,
    pub uv: Option<PathBuf>,
}

pub fn package_tools(env: &HashMap<String, String>) -> PackageTools {
    let windows = cfg!(windows);
    let value = |name: &str| env.iter().find(|(k, _)| if windows { k.eq_ignore_ascii_case(name) } else { k.as_str() == name }).map(|(_, v)| v.as_str());
    let (path, path_ext) = (value("PATH"), value("PATHEXT"));
    let npm = executable_on_path("npm", path, path_ext, windows);
    let npm_cli = npm.as_ref().and_then(|npm| {
        let resolved = std::fs::canonicalize(npm).ok()?;
        let candidate = if resolved.to_string_lossy().ends_with("npm-cli.js") {
            resolved
        } else {
            npm.parent()?.join("node_modules").join("npm").join("bin").join("npm-cli.js")
        };
        candidate.exists().then_some(candidate)
    });
    PackageTools { node: executable_on_path("node", path, path_ext, windows), npm_cli, uv: executable_on_path("uv", path, path_ext, windows) }
}

/// `process.platform` / `process.arch`.
pub use codevalanche_platform::{node_arch as arch, node_platform as platform};

// ---------------------------------------------------------------------------
// The route.

type ReaderFactory = dyn Fn(&Path) -> Option<Arc<Reader>> + Send + Sync;

pub struct AcpRegistryRoute {
    profile: Option<String>,
    readers: Mutex<Vec<(PathBuf, Arc<Reader>)>>,
    factory: Box<ReaderFactory>,
    tools: Box<dyn Fn() -> PackageTools + Send + Sync>,
}

#[path = "acp_registry_catalog.rs"]
mod catalog_reply;

fn answer(status: u16, body: &J) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![("content-type".into(), "application/json".into()), ("cache-control".into(), "no-store".into())],
        body: stringify(body, None).into_bytes(),
    }
}

impl AcpRegistryRoute {
    pub fn new(profile: Option<String>, factory: Box<ReaderFactory>, tools: Box<dyn Fn() -> PackageTools + Send + Sync>) -> Self {
        Self { profile, readers: Mutex::new(Vec::new()), factory, tools }
    }

    /// The profile root as Node admits it: absolute, a real directory, resolved.
    fn root(&self) -> Option<PathBuf> {
        let configured = self.profile.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
        let path = Path::new(configured);
        let meta = std::fs::symlink_metadata(path).ok()?;
        (path.is_absolute() && meta.is_dir() && !meta.file_type().is_symlink()).then(|| std::fs::canonicalize(path).ok())?
    }

    fn reader(&self, root: &Path) -> Option<Arc<Reader>> {
        let mut readers = self.readers.lock().ok()?;
        if let Some((_, reader)) = readers.iter().find(|(r, _)| r == root) {
            return Some(reader.clone());
        }
        let reader = (self.factory)(root)?;
        readers.push((root.to_path_buf(), reader.clone()));
        while readers.len() > READERS_MAX {
            readers.remove(0);
        }
        Some(reader)
    }

    pub fn handle(&self, refresh: bool) -> ExtensionResponse {
        let Some(mut registry) = self.root().and_then(|root| self.reader(&root)).map(|reader| reader.read(refresh)) else {
            return catalog_reply::unavailable();
        };
        let tools = (self.tools)();
        if let Some(reply) = catalog_reply::snapshot(
            &mut registry, platform(), arch(),
            tools.npm_cli.is_some() && tools.node.is_some(), tools.uv.is_some(),
        ) {
            return reply;
        }
        answer(
            200,
            &J::Obj(vec![
                ("ok".into(), J::Bool(true)),
                ("registry".into(), registry),
                (
                    "runtime".into(),
                    J::Obj(vec![
                        ("platform".into(), J::Str(platform().into())),
                        ("arch".into(), J::Str(arch().into())),
                        // The person's npm runs on the person's node.
                        ("npx".into(), J::Bool(tools.npm_cli.is_some() && tools.node.is_some())),
                        ("uvx".into(), J::Bool(tools.uv.is_some())),
                    ]),
                ),
            ]),
        )
    }
}

impl ExtensionHandler for AcpRegistryRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read"), ("POST", "desktop.settings_write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH || path == LEGACY_PATH
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        if *method == Method::POST {
            MAX_BODY
        } else {
            0
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.handle(*request.method == Method::POST))
    }
}

/// The catalog reader the connections route installs from: the same profile
/// file as this route, resolved by the same rules.
pub fn profile_reader(profile: Option<String>, transport: Arc<dyn HttpTransport>) -> Box<dyn Fn() -> Option<Arc<Reader>> + Send + Sync> {
    let held: Mutex<Option<(PathBuf, Arc<Reader>)>> = Mutex::new(None);
    Box::new(move || {
        let configured = profile.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
        let path = Path::new(configured);
        let meta = std::fs::symlink_metadata(path).ok()?;
        let root = (path.is_absolute() && meta.is_dir() && !meta.file_type().is_symlink()).then(|| std::fs::canonicalize(path).ok())??;
        let mut held = held.lock().ok()?;
        if let Some((known, reader)) = held.as_ref() {
            if *known == root {
                return Some(reader.clone());
            }
        }
        let reader = Arc::new(Reader::new(Box::new(ProfileIo { file: root.join(CACHE_FILE), transport: transport.clone() })));
        *held = Some((root, reader.clone()));
        Some(reader)
    })
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let owned: std::collections::BTreeMap<String, String> = environment.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let transport: Arc<dyn HttpTransport> = Arc::new(codevalanche_ai_connections::transport::NativeTransport::from_environment(&owned).ok()?);
    let process_env: HashMap<String, String> = crate::bootstrap::inherited_environment().into_iter().collect();
    Some(Arc::new(AcpRegistryRoute::new(
        environment.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(|s| s.to_string()),
        Box::new(move |root| Some(Arc::new(Reader::new(Box::new(ProfileIo { file: root.join(CACHE_FILE), transport: transport.clone() }))))),
        Box::new(move || package_tools(&process_env)),
    )))
}

#[cfg(test)]
#[path = "acp_registry_tests.rs"]
mod tests;
