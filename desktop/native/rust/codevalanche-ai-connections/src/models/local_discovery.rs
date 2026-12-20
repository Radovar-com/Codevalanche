use crate::{Cancellation, Context, HttpRequest};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Read,
    sync::mpsc,
    time::{Duration, Instant},
};
fn positive(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0)
        .map(|n| n as u64)
}
fn space(c: char) -> bool {
    let mut bytes = [0; 4];
    crate::trim_ecma(c.encode_utf8(&mut bytes)).is_empty()
}
fn display_name(name: &str) -> String {
    let chars = name.chars().collect::<Vec<_>>();
    let separator = |c| matches!(c, '-' | '_' | '.') || space(c);
    let mut stripped = String::new();
    let mut index = 0;
    while index < chars.len() {
        if separator(chars[index])
            && index + 5 <= chars.len()
            && chars[index + 1..index + 5]
                .iter()
                .collect::<String>()
                .eq_ignore_ascii_case("gguf")
            && (index + 5 == chars.len() || separator(chars[index + 5]))
        {
            index += 5;
        } else {
            stripped.push(chars[index]);
            index += 1;
        }
    }
    let chars = stripped.chars().collect::<Vec<_>>();
    let mut collapsed = String::new();
    let mut index = 0;
    while index < chars.len() {
        if space(chars[index]) {
            let start = index;
            while index < chars.len() && space(chars[index]) {
                index += 1;
            }
            if index - start >= 2 {
                collapsed.push(' ');
            } else {
                collapsed.push(chars[start]);
            }
        } else {
            collapsed.push(chars[index]);
            index += 1;
        }
    }
    let result = crate::trim_ecma(&collapsed);
    if result.is_empty() {
        name.to_string()
    } else {
        result.to_string()
    }
}
pub fn parse_models(provider: &str, payload: &Value) -> Vec<Value> {
    let managed = provider == "creator-local";
    let (list_key, id_key) = if managed || provider == "ollama" {
        ("models", "name")
    } else {
        ("data", "id")
    };
    let lifecycle = &payload["lifecycle"];
    let mut models = payload[list_key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = crate::trim_ecma(row[id_key].as_str()?);
            if id.is_empty() {
                return None;
            }
            let raw_label = row["label"]
                .as_str()
                .map(crate::trim_ecma)
                .filter(|label| !label.is_empty())
                .unwrap_or(id);
            let label = if managed {
                display_name(raw_label)
            } else {
                raw_label.to_string()
            };
            let mut model = json!({
                "id":format!("{provider}:{id}"),"rawId":id,"label":label,"providerId":provider,
                "requiresApiKey":false,"isLocalOfflineCapable":true,"isStaticPlaceholder":false
            });
            if managed
                && lifecycle["status"] == "ready"
                && lifecycle["modelReady"] == true
                && lifecycle["tag"] == id
            {
                if let Some(tokens) = positive(&lifecycle["contextWindowTokens"]) {
                    model["loadedContextWindowTokens"] = json!(tokens);
                }
            }
            Some(model)
        })
        .collect::<Vec<_>>();
    models.sort_by(|left, right| {
        crate::locale::compare(
            left["label"].as_str().unwrap_or(""),
            right["label"].as_str().unwrap_or(""),
        )
    });
    models
}
pub fn apply_contexts(models: &mut [Value], native: &Value) {
    let mut contexts = BTreeMap::new();
    for row in native["data"].as_array().into_iter().flatten() {
        let Some(id) = row["id"]
            .as_str()
            .map(crate::trim_ecma)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let loaded = if row.get("state").is_none() || row["state"] == "loaded" {
            positive(&row["loaded_context_length"])
        } else {
            None
        };
        let maximum = positive(&row["max_context_length"]);
        if loaded.is_some() || maximum.is_some() {
            contexts.insert(id, (loaded, maximum));
        }
    }
    for model in models
        .iter_mut()
        .filter(|model| model["providerId"] == "lmstudio" && model["isStaticPlaceholder"] != true)
    {
        if let Some((loaded, maximum)) = model["rawId"].as_str().and_then(|id| contexts.get(id)) {
            if let Some(tokens) = loaded {
                model["loadedContextWindowTokens"] = json!(tokens);
            }
            if let Some(tokens) = maximum {
                model["maxContextWindowTokens"] = json!(tokens);
            }
        }
    }
}
/// The optional native context listing never holds the model list beyond1s.
pub(super) struct ContextProbe {
    receiver: mpsc::Receiver<Option<Value>>,
    cancel: Cancellation,
    deadline: Instant,
}
impl ContextProbe {
    pub fn start(ctx: &Context, base: &str) -> Self {
        let deadline = Instant::now() + Duration::from_millis(1000);
        let cancel = Cancellation::new();
        let cancellation = cancel.clone();
        let transport = ctx.transport.clone();
        let url = format!(
            "{}/api/v0/models",
            base.trim_end_matches('/')
                .strip_suffix("/v1")
                .unwrap_or(base.trim_end_matches('/'))
        );
        let (sender, receiver) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let answer = transport
                .stream_cancellable(
                    HttpRequest {
                        method: "GET".into(),
                        url,
                        headers: BTreeMap::from([("accept".into(), "application/json".into())]),
                        body: Vec::new(),
                        timeout_ms: 1000,
                        max_bytes: 8 * 1024 * 1024,
                        purpose: "loopback_runtime",
                    },
                    cancellation,
                )
                .ok()
                .and_then(|response| {
                    if !(200..300).contains(&response.status) {
                        return None;
                    }
                    let mut bytes = Vec::new();
                    response
                        .reader
                        .take(8 * 1024 * 1024 + 1)
                        .read_to_end(&mut bytes)
                        .ok()?;
                    if bytes.len() > 8 * 1024 * 1024 {
                        return None;
                    }
                    crate::json_compat::from_slice(&bytes).ok()
                });
            let _ = sender.send(answer);
        });
        Self {
            receiver,
            cancel,
            deadline,
        }
    }
    pub fn read(self) -> Option<Value> {
        self.receiver
            .recv_timeout(self.deadline.saturating_duration_since(Instant::now()))
            .ok()
            .flatten()
    }
}
impl Drop for ContextProbe {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}
