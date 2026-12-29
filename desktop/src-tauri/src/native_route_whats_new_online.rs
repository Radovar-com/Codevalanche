//! `GET /api/codevalanche-desktop/whats-new-online` (25 Nov 2026): the newest
//! "What's new" text, read from codevalanche.com so a wording fix needs no new
//! build. The page asks only while the person has the What's new window open;
//! when anything here fails it keeps the text the installer carries.
//!
//! What leaves the computer is the smallest request the platform can make:
//! one plain `GET` of a fixed static file (no query, no path built from local
//! data), no cookie, no account token, no installation id, no app version,
//! over the governed HTTPS door (public addresses only, no redirect, a
//! deadline, a byte bound). The answer is rebuilt from a closed shape: short
//! plain-text strings for the 18 UI languages only. Nothing in it becomes HTML
//! or a link; the page renders it as text.
use crate::fn7_auth::custody::{AccountService, ServiceDoor, ServiceRequest};
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use serde_json::Value;
#[cfg(test)]
use serde_json::{json, Map};
use crate::proxy::http_ingress::domains::{info_object, wire, InfoNode};
use wire::{Field, Flag};
use std::{collections::HashMap, sync::Arc};

pub const PATH: &str = "/api/codevalanche-desktop/whats-new-online";
/// The same switch as the other routes whose domain runs in Rust.
pub const FLAG: &str = super::rust_domains::FLAG;
/// The one address ever asked. A static file on the product site.
pub const SOURCE_URL: &str = "https://codevalanche.com/desktop/whats-new.json";
pub const SCHEMA: &str = "codevalanche.desktop.whats-new@1";
const TIMEOUT_MS: u64 = 5_000;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_NOTES: usize = 20;
const MAX_SECTIONS: usize = 8;
const TITLE: usize = 80;
const BODY: usize = 400;
const DETAIL: usize = 600;
const HEADLINE: usize = 120;
const SUMMARY: usize = 240;

wire::record! { Section {
    required title: String => "title",
    required body: String => "body",
    optional detail: String => "detail",
}}
wire::record! { CopyText {
    required headline: String => "headline",
    required summary: String => "summary",
    required sections: Vec<Section> => "sections",
}}
struct Translations(Vec<(String, CopyText)>);
impl Field for Translations {
    fn write(self) -> Value {
        Value::Object(self.0.into_iter().filter_map(|(tag, copy)| wire::member(&tag, copy.write())).collect())
    }

    #[cfg(test)]
    fn schema() -> Value {
        let properties: Map<_, _> = LOCALES.iter().map(|tag| ((*tag).to_owned(), CopyText::schema())).collect();
        json!({"type":"object","properties":properties,"required":["en"],"additionalProperties":false})
    }
}
wire::record! { Note {
    required version: String => "version",
    required copy: Translations => "copy",
}}
wire::record! { Notes {
    required ok: Flag<true> => "ok",
    required notes: Vec<Note> => "notes",
}}
wire::record! { Unavailable { required ok: Flag<false> => "ok", }}

/// The UI languages (`lib/localization/texts/languages.json`).
pub const LOCALES: &[&str] = include!("../../../lib/localization/generated/ui_locales.rs");

/// Plain text: no control characters, no markup brackets, bounded length.
fn plain(value: Option<&Value>, max_chars: usize) -> Option<String> {
    let text = value?.as_str()?.trim();
    let count = text.chars().count();
    let clean = text.chars().all(|c| !c.is_control() && c != '<' && c != '>' && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'));
    (count > 0 && count <= max_chars && clean).then(|| text.to_owned())
}

/// `1.1.76` or `1.1.75.3`.
fn version(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    let parts: Vec<&str> = text.split('.').collect();
    let ok = (3..=4).contains(&parts.len())
        && parts.iter().all(|part| (1..=5).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()));
    ok.then(|| text.to_owned())
}

fn section(value: &Value) -> Option<Section> {
    let record = value.as_object()?;
    if !record.keys().all(|key| matches!(key.as_str(), "title" | "body" | "detail")) {
        return None;
    }
    Some(Section {
        title: plain(record.get("title"), TITLE)?,
        body: plain(record.get("body"), BODY)?,
        detail: if record.contains_key("detail") { Some(plain(record.get("detail"), DETAIL)?) } else { None },
    })
}

fn copy(value: &Value) -> Option<CopyText> {
    let record = value.as_object()?;
    if !record.keys().all(|key| matches!(key.as_str(), "headline" | "summary" | "sections")) {
        return None;
    }
    let sections = record.get("sections")?.as_array()?;
    if sections.is_empty() || sections.len() > MAX_SECTIONS {
        return None;
    }
    Some(CopyText {
        headline: plain(record.get("headline"), HEADLINE)?,
        summary: plain(record.get("summary"), SUMMARY)?,
        sections: sections.iter().map(section).collect::<Option<Vec<_>>>()?,
    })
}

fn note(value: &Value) -> Option<Note> {
    let record = value.as_object()?;
    if record.len() != 2 {
        return None;
    }
    let version = version(record.get("version"))?;
    let copies = record.get("copy")?.as_object()?;
    if !copies.contains_key("en") {
        return None;
    }
    let mut out = Vec::new();
    // A language this version does not offer yet is left out, never a reason to
    // refuse the notes: the site is written for the newest version.
    for (tag, value) in copies.iter().filter(|(tag, _)| LOCALES.contains(&tag.as_str())) {
        out.push((tag.clone(), copy(value)?));
    }
    Some(Note { version, copy: Translations(out) })
}

/// The site's file rebuilt from checked fields only, or `None` when any part
/// of it is off the shape (the whole file is refused, the bundled text stays).
pub fn checked_notes(body: &[u8]) -> Option<Vec<Value>> {
    Some(checked_file(body)?.into_iter().map(Note::write).collect())
}

fn checked_file(body: &[u8]) -> Option<Vec<Note>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let object = value.as_object()?;
    if object.len() != 2 || object.get("schema")?.as_str()? != SCHEMA {
        return None;
    }
    let notes = object.get("notes")?.as_array()?;
    if notes.len() > MAX_NOTES {
        return None;
    }
    notes.iter().map(note).collect()
}

pub struct WhatsNewOnlineRoute {
    pub service: Arc<dyn AccountService>,
    pub url: &'static str,
}

fn json_answer(notes: Option<Vec<Note>>) -> ExtensionResponse {
    let (status, body) = match notes {
        Some(notes) => (200, Notes { ok: Flag, notes }.write()),
        None => (503, Unavailable { ok: Flag }.write()),
    };
    ExtensionResponse {
        status: wire::status(status),
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: serde_json::to_vec(&body).expect("JSON value"),
    }
}

impl WhatsNewOnlineRoute {
    pub fn get(&self) -> ExtensionResponse {
        let request = ServiceRequest {
            method: "GET",
            url: self.url,
            // No credential of any kind: the door sends neither header when empty.
            bearer: "",
            apikey: "",
            content_type: None,
            body: &[],
            timeout_ms: TIMEOUT_MS,
            max_response_bytes: MAX_RESPONSE_BYTES,
        };
        let notes = match self.service.send(&request) {
            Ok(response) if response.status == 200 => checked_file(&response.body),
            _ => None,
        };
        json_answer(notes)
    }
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let service: Arc<dyn AccountService> = Arc::new(ServiceDoor::system()?);
    Some(Arc::new(WhatsNewOnlineRoute { service, url: SOURCE_URL }))
}

impl ExtensionHandler for WhatsNewOnlineRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        0
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match *request.method {
            http::Method::GET => Ok(self.get()),
            _ => Err("whats_new_online_method"),
        }
    }
}

#[cfg(test)]
#[path = "native_route_whats_new_online_tests.rs"]
mod tests;
