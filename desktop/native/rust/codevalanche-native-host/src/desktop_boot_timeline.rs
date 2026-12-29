//! Complete boot-timeline read and summary domain. The HTTP adapter supplies
//! only V8's platform date normalization and the shared process lifecycle latch.
use crate::studio_app_ui_state::js_json::{self, JsValue as J, JsValueGuard};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const ORDER: &[&str] = &[
    "main.start",
    "splash.shown",
    "node.version-gate",
    "sidecar.spawn",
    "payload.prewarm",
    "sidecar.readiness-wait",
    "sidecar.health",
    "proxy.ready",
    "mobile.ready",
    "window.created",
    "main.first-paint",
    "splash.hidden",
    "studio.did-finish-load",
    "session.restored",
    "selection.authorized",
    "studio.interactive",
];
const EVENTS: &[&str] = &[
    "main.start",
    "node.version-gate",
    "sidecar.spawn",
    "payload.prewarm",
    "sidecar.readiness-wait",
    "sidecar.health",
    "proxy.ready",
    "splash.network",
    "window.created",
    "studio.did-finish-load",
    "mobile.ready",
    "main.fatal",
    "session.restored",
    "selection.authorized",
    "studio.interactive",
    "splash.shown",
    "splash.hidden",
    "main.first-paint",
    "electron.ready",
    "graphics.pending",
    "sidecar.validation",
    "sidecar.containment",
    "auth.ready",
    "studio.ready-to-show",
    "studio.first-contentful-paint",
    "main.crash",
];

#[path = "desktop_information.rs"]
mod wire;
use wire::{Field, Flag};
type InfoNode = Value;
fn info_string(text: String) -> Value { Value::String(text) }
fn info_object(fields: Vec<(String, Value)>) -> Value {
    Value::Object(fields.into_iter().collect())
}

const MAX_EVENTS: usize = 100;
const DEDICATED_BYTES: usize = 64 * 1024;
const RECOVERED_BYTES: usize = 128 * 1024;

impl Field for f64 {
    fn write(self) -> Value { json!(self) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"number"}) }
}

impl Field for serde_json::Number {
    fn write(self) -> Value { Value::Number(self) }
    #[cfg(test)]
    fn schema() -> Value { f64::schema() }
}

wire::record! { #[derive(Clone)] Edge {
    required event: String => "event",
    required label: String => "label",
    required elapsed: f64 => "elapsedMs",
    required critical: bool => "critical",
}}
wire::record! { #[derive(Clone)] Phase {
    required event: String => "event",
    required label: String => "label",
    required elapsed: f64 => "elapsedMs",
    required duration: f64 => "durationMs",
    required outcome: Option<String> => "outcome",
    required waited: Option<f64> => "waitedMs",
    required probes: Option<f64> => "probes",
    required utc: String => "utc",
    required edges: Vec<Edge> => "dependsOn",
    required cost: f64 => "ownCostMs",
    required concurrent: Vec<String> => "concurrentWith",
    required critical: bool => "onCriticalPath",
    required early: bool => "reportedBeforePrerequisite",
}}
wire::record! { Summary {
    required started: Option<String> => "startedAt",
    required total: serde_json::Number => "totalMs",
    required phases: Vec<Phase> => "phases",
    required slowest: Option<Phase> => "slowestPhase",
    required degraded: bool => "degraded",
    required path: Vec<String> => "criticalPath",
    required critical_ms: serde_json::Number => "criticalPathMs",
    required slowest_critical: Option<Phase> => "slowestCriticalPhase",
    required parallel: Option<serde_json::Number> => "parallelMs",
}}
wire::tags! { Availability { Available => "available", Unavailable => "unavailable" } }
wire::record! { Timeline {
    required ok: Flag<true> => "ok",
    required status: Availability => "status",
    required summary: Summary => "summary",
}}

pub fn timeline(events: &[Value]) -> (u16, Value) {
    let summary = summarize(&events[events.len().saturating_sub(MAX_EVENTS)..]);
    let status = if summary.phases.is_empty() { Availability::Unavailable } else { Availability::Available };
    (wire::status(200), Timeline { ok: Flag, status, summary }.write())
}

pub fn handle(request: &Value) -> Value {
    match request["operation"].as_str() {
        Some("read") => read(request["userDataRoot"].as_str()),
        Some("summarize") => {
            let events = request["events"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            timeline(events).1
        }
        Some("interactive") => json!({"ok":true,"outcome":request["outcome"]}),
        _ => json!({"ok":false,"error":"unsupported_operation"}),
    }
}

fn read(root: Option<&str>) -> Value {
    let Some(root) = root.map(Path::new).filter(|p| p.is_absolute()) else {
        return json!({"dedicated":[],"recovered":[]});
    };
    let logs = root.join("logs");
    let dedicated = generations(&logs.join("boot-timeline.jsonl"), root, DEDICATED_BYTES)
        .map(|s| parse(&s, false))
        .unwrap_or_default();
    let recovered = generations(&logs.join("main.log"), root, RECOVERED_BYTES)
        .map(|s| parse(&s, true))
        .unwrap_or_default();
    json!({"dedicated":dedicated,"recovered":recovered})
}

#[cfg(unix)]
fn identity(metadata: &Metadata, file: Option<&File>) -> Option<(u64, u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let _ = file;
    Some((metadata.dev(), metadata.ino(), metadata.nlink()))
}
#[cfg(windows)]
fn identity(_metadata: &Metadata, file: Option<&File>) -> Option<(u64, u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Info {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut std::ffi::c_void) -> i32;
    }
    let file = file?;
    let mut info: Info = unsafe { std::mem::zeroed() };
    // The borrowed file owns a live handle and info is a writable native layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), (&mut info as *mut Info).cast()) } == 0 {
        return None;
    }
    Some((
        info.volume as u64,
        ((info.index_high as u64) << 32) | info.index_low as u64,
        info.links as u64,
    ))
}
#[cfg(windows)]
pub(crate) fn admitted_evidence_handle(path: &Path) -> Option<File> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || file_identity(&file)?.2 != 1 {
        return None;
    }
    Some(file)
}
#[cfg(windows)]
pub(crate) fn file_identity(file: &File) -> Option<(u64, u64, u64)> {
    identity(&file.metadata().ok()?, Some(file))
}
#[cfg(not(any(unix, windows)))]
fn identity(_metadata: &Metadata, _file: Option<&File>) -> Option<(u64, u64, u64)> {
    None
}

fn tail(path: &Path, root: &Path, max: usize) -> Option<String> {
    let admitted = fs::symlink_metadata(path).ok()?;
    if !admitted.is_file() {
        return None;
    }
    #[cfg(windows)]
    let admitted_handle = admitted_evidence_handle(path)?;
    if !fs::canonicalize(path)
        .ok()?
        .starts_with(fs::canonicalize(root).ok()?)
    {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let actual = file.metadata().ok()?;
    if !actual.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        if identity(&admitted, None)? != identity(&actual, Some(&file))? {
            return None;
        }
    }
    #[cfg(windows)]
    if file_identity(&admitted_handle)? != file_identity(&file)? {
        return None;
    }
    if identity(&actual, Some(&file))?.2 != 1 {
        return None;
    }
    let bytes = actual.len().min(max as u64) as usize;
    let start = actual.len().saturating_sub(bytes as u64);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = vec![0; bytes];
    let mut offset = 0;
    while offset < bytes {
        let n = file.read(&mut buffer[offset..]).ok()?;
        if n == 0 {
            break;
        }
        offset += n;
    }
    let text = String::from_utf8_lossy(&buffer[..offset]).into_owned();
    Some(if start > 0 {
        text.find('\n')
            .map(|i| text[i + 1..].to_owned())
            .unwrap_or_default()
    } else {
        text
    })
}
fn generations(path: &Path, root: &Path, max: usize) -> Option<String> {
    let mut found = false;
    let mut values = Vec::new();
    for suffix in [".2", ".1", ""] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        if let Some(text) = tail(Path::new(&name), root, max) {
            found = true;
            if !text.is_empty() {
                values.push(text);
            }
        }
    }
    if !found {
        return None;
    }
    let text = values.join("\n");
    if text.len() <= max {
        return Some(text);
    }
    let text = String::from_utf8_lossy(&text.as_bytes()[text.len() - max..]);
    Some(
        text.find('\n')
            .map(|i| text[i + 1..].to_owned())
            .unwrap_or_default(),
    )
}
fn js_string(value: Option<&J>) -> Option<String> {
    match value? {
        J::String(s) => String::from_utf16(s).ok(),
        _ => None,
    }
}
fn js_number(value: Option<&J>) -> Option<f64> {
    match value? {
        J::Number(n) if n.is_finite() && *n >= 0.0 => Some(*n),
        _ => None,
    }
}
fn parse(text: &str, main: bool) -> Vec<Value> {
    text.lines().filter_map(|line|{
        let line=if main {let marker="] [codevalanche-desktop] boot.";let from=line.find(marker)?+marker.len();&line[line[from..].find('{')?+from..]}else{line};
        let record=JsValueGuard::new(js_json::parse(line).ok()?);
        if js_string(record.get("schema"))?.as_str()!="codevalanche.desktop.boot-timeline@1" {return None;}
        let name=js_string(record.get("event"))?;if !EVENTS.contains(&name.as_str()){return None;}
        let utc=match record.get("utc")? {J::String(s)=>s,_=>return None};
        let elapsed=js_number(record.get("elapsedMs"))?;
        let mut result=json!({"event":name,"utcUnits":utc,"elapsedMs":elapsed,"schema":"codevalanche.desktop.boot-timeline@1"});
        for (field,allowed) in [
            ("outcome",&["ok","failed","degraded","denied","error","unavailable","skipped"][..]),
            ("mode",&["accelerated","safe","safe_mode","accounts","local"][..]),
            ("code",&["validation_failed","spawn_failed","containment_failed","health_timeout","unavailable","renderer_probe_failed","uncaught_exception","startup_failed","graphics_record_failed"][..]),
            ("reason",&["startup"][..]),("transport",&["lan","remote"][..])]
        {if let Some(s)=js_string(record.get(field)){if allowed.contains(&s.as_str()){result[field]=json!(s);}}}
        for key in ["attempts","navigationElapsedMs","waitedMs","probes","durationMs"]{if let Some(n)=js_number(record.get(key)){result[key]=json!(n);}}
        for key in ["required","guest"]{if let Some(J::Bool(b))=record.get(key){result[key]=json!(b);}}
        Some(result)
    }).collect()
}
fn label(name: &str) -> &str {
    match name {
        "main.start" => "Shell started",
        "node.version-gate" => "Node version check",
        "sidecar.spawn" => "Sidecar spawn",
        "payload.prewarm" => "Payload prewarm",
        "sidecar.readiness-wait" => "Waiting for the sidecar",
        "sidecar.health" => "Sidecar health",
        "proxy.ready" => "Local proxy ready",
        "mobile.ready" => "Phone bridge",
        "window.created" => "Window created",
        "splash.shown" => "Splash shown",
        "main.first-paint" => "Window first paint",
        "splash.hidden" => "Splash hidden",
        "studio.did-finish-load" => "Studio loaded",
        "session.restored" => "Session restored",
        "selection.authorized" => "Model selection runnable",
        "studio.interactive" => "Studio interactive",
        "splash.network" => "Splash network",
        "window.microphone_grant" => "Microphone grant",
        "main.fatal" => "Fatal startup error",
        _ => name,
    }
}
fn dependencies(name: &str) -> &'static [&'static str] {
    match name {
        "splash.shown" | "node.version-gate" | "window.created" | "window.microphone_grant" => {
            &["main.start"]
        }
        "splash.hidden" => &["main.first-paint"],
        "sidecar.spawn" => &["node.version-gate"],
        "payload.prewarm" => &["main.start", "sidecar.readiness-wait"],
        "sidecar.readiness-wait" => &["sidecar.spawn"],
        "sidecar.health" => &["sidecar.readiness-wait", "payload.prewarm"],
        "proxy.ready" => &["sidecar.health"],
        "mobile.ready" => &["proxy.ready"],
        "main.first-paint" => &["window.created"],
        "studio.did-finish-load" => &["main.first-paint", "proxy.ready"],
        "session.restored" => &["studio.did-finish-load"],
        "selection.authorized" => &["studio.did-finish-load", "session.restored"],
        "studio.interactive" => &["session.restored", "selection.authorized"],
        _ => &[],
    }
}
fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
// `number` admits only finite readings, so the zero is never used.
fn milliseconds(reading: f64) -> serde_json::Number {
    serde_json::Number::from_f64(reading).unwrap_or_else(|| 0.into())
}
fn text(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}
fn summarize(events: &[Value]) -> Summary {
    let empty = || Summary {
        started: None, total: 0.into(), phases: vec![], slowest: None, degraded: false,
        path: vec![], critical_ms: 0.into(), slowest_critical: None, parallel: Some(0.into()),
    };
    let Some(start) = events.iter().rposition(|e| e["event"] == "main.start") else {
        return empty();
    };
    let mut ordered: Vec<_> = events[start..]
        .iter()
        .filter(|e| number(&e["elapsedMs"]).is_some())
        .collect();
    let rank = |e: &Value| {
        ORDER
            .iter()
            .position(|n| Some(*n) == e["event"].as_str())
            .map(|n| n as isize)
            .unwrap_or(-1)
    };
    ordered.sort_by(|a, b| {
        number(&a["elapsedMs"])
            .unwrap()
            .total_cmp(&number(&b["elapsedMs"]).unwrap())
            .then_with(|| rank(a).cmp(&rank(b)))
    });
    if ordered.is_empty() {
        return empty();
    }
    let mut arrived = HashMap::new();
    for e in &ordered {
        if let Some(name) = text(&e["event"]) {
            arrived
                .entry(name)
                .or_insert(number(&e["elapsedMs"]).unwrap());
        }
    }
    let mut previous = 0.0;
    let mut degraded = false;
    let mut starts = Vec::new();
    let mut phases = Vec::new();
    for e in ordered {
        let name = text(&e["event"]).unwrap_or("unknown");
        let elapsed = number(&e["elapsedMs"]).unwrap();
        let outcome = text(&e["outcome"]);
        if outcome.is_some_and(|s| s != "ok") {
            degraded = true;
        }
        let observed: Vec<_> = dependencies(name)
            .iter()
            .filter_map(|n| arrived.get(n).map(|ms| (*n, *ms)))
            .collect();
        let mut binding: Option<(&str, f64)> = None;
        for edge in &observed {
            if binding.is_none_or(|b| edge.1 > b.1) {
                binding = Some(*edge);
            }
        }
        let edges = observed.iter().map(|(n, ms)| Edge {
            event: (*n).to_owned(), label: label(n).to_owned(), elapsed: *ms,
            critical: binding.is_some_and(|b| b.0 == *n),
        }).collect();
        starts.push(binding.map(|b| elapsed.min(b.1)).unwrap_or(0.0));
        phases.push(Phase {
            event: name.to_owned(), label: label(name).to_owned(), elapsed,
            duration: (elapsed - previous).max(0.0), outcome: outcome.map(str::to_owned),
            waited: number(&e["waitedMs"]), probes: number(&e["probes"]),
            utc: text(&e["utc"]).unwrap_or("").to_owned(), edges,
            cost: binding.map(|b| (elapsed - b.1).max(0.0)).unwrap_or(elapsed),
            concurrent: vec![], critical: false, early: binding.is_some_and(|b| elapsed < b.1),
        });
        previous = elapsed;
    }
    let mut by_event = HashMap::new();
    for (i, p) in phases.iter().enumerate() {
        by_event.insert(p.event.clone(), i);
    }
    let mut cursor = ["studio.interactive", "studio.did-finish-load", "main.fatal"]
        .iter()
        .find(|n| by_event.contains_key(**n))
        .map(|s| s.to_string())
        .or_else(|| phases.last().map(|p| p.event.clone()));
    let mut critical = Vec::new();
    let mut visited = HashSet::new();
    while let Some(name) = cursor {
        if !visited.insert(name.clone()) {
            break;
        }
        critical.insert(0, name.clone());
        cursor = by_event
            .get(&name)
            .and_then(|i| phases[*i].edges.iter().find(|e| e.critical))
            .map(|edge| edge.event.clone());
    }
    fn ancestors(
        name: &str,
        phases: &[Phase],
        by: &HashMap<String, usize>,
        guard: &mut HashSet<String>,
    ) -> HashSet<String> {
        let mut result = HashSet::new();
        if !guard.insert(name.to_owned()) {
            return result;
        }
        if let Some(i) = by.get(name) {
            for edge in &phases[*i].edges {
                let n = edge.event.as_str();
                if guard.contains(n) {
                    continue;
                }
                result.insert(n.to_owned());
                result.extend(ancestors(n, phases, by, guard));
            }
        }
        guard.remove(name);
        result
    }
    let ancestry: Vec<_> = phases
        .iter()
        .map(|p| {
            ancestors(
                p.event.as_str(),
                &phases,
                &by_event,
                &mut HashSet::new(),
            )
        })
        .collect();
    for i in 0..phases.len() {
        let name = phases[i].event.clone();
        let concurrent: Vec<_> = phases
            .iter()
            .enumerate()
            .filter(|(j, p)| {
                let other = p.event.as_str();
                other != name
                    && !ancestry[i].contains(other)
                    && !ancestry[*j].contains(&name)
                    && starts[*j] < phases[i].elapsed
                    && starts[i] < p.elapsed
            })
            .map(|(_, p)| p.event.clone())
            .collect();
        phases[i].concurrent = concurrent;
        phases[i].critical = critical.contains(&name);
    }
    let mut slowest = None;
    let mut critical_slowest = None;
    let mut parallel = 0.0;
    for p in &phases {
        if p.event == "main.start" {
            continue;
        }
        if slowest
            .is_none_or(|s: &Phase| p.duration > s.duration)
        {
            slowest = Some(p);
        }
        if p.critical {
            if critical_slowest
                .is_none_or(|s: &Phase| p.cost > s.cost)
            {
                critical_slowest = Some(p);
            }
        } else {
            parallel += p.cost;
        }
    }
    let started = phases
        .iter()
        .find(|p| p.event == "main.start")
        .map(|p| &p.utc).filter(|s| !s.is_empty())
        .or_else(|| (!phases[0].utc.is_empty()).then_some(&phases[0].utc));
    let critical_ms = critical.last().and_then(|n| by_event.get(n)).map(|i| phases[*i].elapsed).unwrap_or(0.0);
    Summary {
        started: started.cloned(), total: milliseconds(previous),
        slowest: slowest.cloned(), degraded, path: critical,
        critical_ms: milliseconds(critical_ms),
        slowest_critical: critical_slowest.cloned(), phases,
        // A sum of otherwise finite durations can overflow. JSON writes null.
        parallel: serde_json::Number::from_f64(parallel),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn information_boot_get() {
        let shape = Timeline::schema();
        let events = json!([
            {"event":"main.start","elapsedMs":0,"utc":"2026-01-01T00:00:00.000Z"},
            {"event":"window.created","elapsedMs":5.5,"outcome":"slow","waitedMs":1,"probes":2}
        ]);
        let emit = || timeline(events.as_array().unwrap());
        let data = emit().1;
        assert_eq!(data["summary"]["criticalPath"], json!(["main.start","window.created"]));
        assert_eq!(data["summary"]["degraded"], true);
        let empty = wire::verify_message("empty", 200, shape.clone(), 12, || timeline(&[]));
        let full = wire::verify_message("phases", 200, shape.clone(), 76, emit);
        assert_eq!(empty + full, 266);
        let mut old = vec![json!({"event":"main.start","elapsedMs":0})];
        old.resize(MAX_EVENTS + 1, json!({"event":"main.fatal","elapsedMs":1}));
        assert_eq!(timeline(&old).1["status"], "unavailable");
        println!("\nCV_INFO_BODY {}", json!({"id":"bootRead","response":shape,"mutations":empty+full,"limits":{
            "events":MAX_EVENTS,"dedicatedBytes":DEDICATED_BYTES,"recoveredBytes":RECOVERED_BYTES
        }}));
    }
    #[test]
    fn empty_profile_has_the_complete_unavailable_contract() {
        let answer = handle(&json!({"operation":"summarize","events":[]}));
        assert_eq!(answer["status"], "unavailable");
        assert_eq!(answer["summary"]["criticalPath"], json!([]));
        assert_eq!(answer["summary"]["parallelMs"], 0);
    }
    #[test]
    fn interactive_preserves_the_shared_lifecycle_outcome() {
        assert_eq!(
            handle(&json!({"operation":"interactive","outcome":"already-marked"})),
            json!({"ok":true,"outcome":"already-marked"})
        );
    }
    #[test]
    fn summary_uses_the_declared_dependency_instead_of_the_previous_branch() {
        let events = json!([
            {"event":"main.start","elapsedMs":0,"utc":"2026-10-27T00:00:00.000Z"},
            {"event":"window.created","elapsedMs":50,"utc":"2026-10-27T00:00:00.000Z"},
            {"event":"main.first-paint","elapsedMs":100,"utc":"2026-10-27T00:00:00.000Z"},
            {"event":"proxy.ready","elapsedMs":300,"utc":"2026-10-27T00:00:00.000Z"},
            {"event":"studio.did-finish-load","elapsedMs":450,"utc":"2026-10-27T00:00:00.000Z"},
            {"event":"mobile.ready","elapsedMs":900,"utc":"2026-10-27T00:00:00.000Z"}
        ]);
        let answer = handle(&json!({"operation":"summarize","events":events}));
        assert_eq!(
            answer["summary"]["criticalPath"],
            json!(["proxy.ready", "studio.did-finish-load"])
        );
        assert_eq!(answer["summary"]["criticalPathMs"].as_f64(), Some(450.0));
        assert_eq!(
            answer["summary"]["phases"][4]["ownCostMs"].as_f64(),
            Some(150.0)
        );
    }
}
