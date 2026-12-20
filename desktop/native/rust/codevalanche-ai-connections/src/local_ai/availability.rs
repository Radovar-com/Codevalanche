//! Coalesced source HEAD probes; a cold settings read waits at most the existing 1.2s budget.
use super::*;
use std::{
    sync::Condvar,
    time::{Duration, Instant},
};
#[derive(Default)]
struct State {
    at: i64,
    entries: Option<Value>,
    running: bool,
}
#[derive(Default)]
pub struct Availability {
    states: Mutex<BTreeMap<PathBuf, Arc<(Mutex<State>, Condvar)>>>,
}
impl Availability {
    pub fn read(&self, ctx: &Context, force: bool) -> (Option<Value>, bool) {
        let scope = self
            .states
            .lock()
            .unwrap()
            .entry(ctx.user_data.clone())
            .or_insert_with(|| Arc::new((Mutex::new(State::default()), Condvar::new())))
            .clone();
        let (lock, wake) = &*scope;
        let mut state = lock.lock().unwrap();
        if !force && state.entries.is_some() && ctx.now_ms.saturating_sub(state.at) < 300000 {
            return (state.entries.clone(), false);
        }
        if !state.running {
            state.running = true;
            let owner = Arc::clone(&scope);
            let transport = Arc::clone(&ctx.transport);
            let now = ctx.now_ms;
            std::thread::spawn(move || {
                let catalog = load_catalog().unwrap_or_default();
                let entries = std::thread::scope(|workers| {
                    let handles = catalog
                        .iter()
                        .filter(|m| !m.sha256.is_empty())
                        .map(|model| {
                            let transport = Arc::clone(&transport);
                            workers.spawn(move || probe(&transport, model, now))
                        })
                        .collect::<Vec<_>>();
                    handles
                        .into_iter()
                        .filter_map(|h| h.join().ok())
                        .collect::<Vec<_>>()
                });
                let (lock, wake) = &*owner;
                let mut state = lock.lock().unwrap();
                state.entries = Some(Value::Array(entries));
                state.running = false;
                state.at = now;
                wake.notify_all();
            });
        }
        if !force && state.entries.is_some() {
            return (state.entries.clone(), true);
        }
        let deadline = Instant::now() + Duration::from_millis(if force { 8500 } else { 1200 });
        while state.running {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let (next, _) = wake.wait_timeout(state, left).unwrap();
            state = next;
        }
        (state.entries.clone(), state.running)
    }
}
fn probe(transport: &Arc<dyn crate::HttpTransport>, model: &CatalogEntry, now: i64) -> Value {
    let mut url = url::Url::parse("https://huggingface.co").unwrap();
    let mut parts = model.repo.split('/').collect::<Vec<_>>();
    parts.extend(["resolve", "main", &model.file]);
    url.path_segments_mut().unwrap().extend(parts);
    let begun = Instant::now();
    let mut answer = None;
    for _ in 0..6 {
        let remaining = Duration::from_secs(8)
            .saturating_sub(begun.elapsed())
            .as_millis() as u64;
        if remaining == 0 {
            break;
        }
        let response = transport.execute(HttpRequest {
            method: "HEAD".into(),
            url: url.to_string(),
            headers: BTreeMap::new(),
            body: vec![],
            timeout_ms: remaining,
            max_bytes: 0,
            purpose: "artifact_download",
        });
        match response {
            Ok(response) if [301, 302, 303, 307, 308].contains(&response.status) => {
                let Some(location) = header(&response.headers, "location") else {
                    break;
                };
                let Ok(next) = url.join(location) else { break };
                if next.scheme() != "https"
                    || !next.username().is_empty()
                    || next.password().is_some()
                {
                    break;
                }
                url = next;
            }
            Ok(response) => {
                answer = Some(response);
                break;
            }
            Err(_) => break,
        }
    }
    let available = answer
        .as_ref()
        .is_some_and(|r| (200..300).contains(&r.status));
    let size = answer
        .as_ref()
        .and_then(|r| {
            header(&r.headers, "x-linked-size").or_else(|| header(&r.headers, "content-length"))
        })
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(model.size_bytes);
    let resumable = answer
        .as_ref()
        .and_then(|r| header(&r.headers, "accept-ranges"))
        .is_some_and(|s| s.to_ascii_lowercase().contains("bytes"));
    json!({"modelId":model.model_id,"available":available,"sizeBytes":size,"resumable":available&&resumable,"reason":if available{Value::Null}else{json!("local_models_unavailable")},"checkedAt":crate::qualification::timestamp(now)})
}
fn header<'a>(headers: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}
