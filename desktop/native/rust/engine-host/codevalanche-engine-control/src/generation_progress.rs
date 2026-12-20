//! A bounded, prompt-free view of measured progress for active managed runs.
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(120);
const MAX_SAMPLES: usize = 128;
const TIMING_KEYS: [&str; 4] = ["prompt_n", "prompt_ms", "predicted_n", "predicted_ms"];

/// Keep only numeric measurements. Build the public JSON on demand, after
/// releasing the progress lock, using the same mapping as terminal usage.
#[derive(Clone, Copy)]
struct Measurements([Option<f64>; TIMING_KEYS.len()]);

impl Measurements {
    fn capture(timings: &Value) -> Option<Self> {
        let fields = TIMING_KEYS.map(|key| {
            timings.get(key).and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0)
        });
        fields.iter().any(Option::is_some).then_some(Self(fields))
    }

    fn document(self) -> Value {
        let mut timings = serde_json::Map::new();
        for (key, value) in TIMING_KEYS.into_iter().zip(self.0) {
            if let Some(value) = value {
                timings.insert(key.to_owned(), Value::from(value));
            }
        }
        let Some(mut extension) = crate::runtime::codevalanche_usage_extension(Some(&Value::Object(timings))) else {
            return json!({});
        };
        for key in ["promptMs", "predictedMs"] {
            if let Some(ms) = extension[key].as_f64().filter(|n| *n < u64::MAX as f64) {
                extension[key] = json!(ms.round() as u64);
            }
        }
        let mut document = json!({});
        document["codevalanche"] = extension;
        document
    }
}

type Samples = BTreeMap<String, (Instant, Measurements)>;
static SAMPLES: OnceLock<Mutex<Samples>> = OnceLock::new();
fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}
pub(crate) fn clear(run_id: Option<&str>) {
    if let (Some(id), Some(samples)) = (run_id, SAMPLES.get()) {
        samples.lock().expect("progress mutex").remove(id);
    }
}

pub(crate) fn update(run_id: Option<&str>, timings: Option<&Value>) {
    let Some(id) = run_id.filter(|id| valid_id(id)) else {
        return;
    };
    let Some(measured) = timings.and_then(Measurements::capture) else {
        return;
    };
    let mut samples = SAMPLES
        .get_or_init(Default::default)
        .lock()
        .expect("progress mutex");
    record(&mut samples, id, measured, Instant::now());
}

fn record(samples: &mut Samples, id: &str, measured: Measurements, now: Instant) {
    if let Some(sample) = samples.get_mut(id) {
        *sample = (now, measured);
        return;
    }
    // Reads check TTL independently. Sweep only on insertion, not per token.
    samples.retain(|_, (time, _)| now.saturating_duration_since(*time) < TTL);
    if samples.len() >= MAX_SAMPLES {
        if let Some(oldest) = samples
            .iter()
            .min_by_key(|(_, (time, _))| *time)
            .map(|(key, _)| key.clone())
        {
            samples.remove(&oldest);
        }
    }
    samples.insert(id.to_owned(), (now, measured));
}

pub(crate) fn read(query: Option<&str>) -> Value {
    let id = query
        .and_then(|s| s.strip_prefix("runId="))
        .filter(|id| valid_id(id));
    let Some(id) = id else {
        return json!({});
    };
    let measured = SAMPLES
        .get_or_init(Default::default)
        .lock()
        .expect("progress mutex")
        .get(id)
        .filter(|(time, _)| time.elapsed() < TTL)
        .map(|(_, value)| *value);
    measured.map(Measurements::document).unwrap_or_else(|| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn updates_replace_numbers_only_and_leave_invalid_samples_alone() {
        let id = "b".repeat(64);
        let query = format!("runId={id}");
        let update_run = |v: Value| update(Some(&id), Some(&v));
        update_run(json!({"prompt_n":4, "prompt_ms":4.5, "predicted_ms":1.49,
            "predicted_n":-1, "content":"private"}));
        let first = json!({"codevalanche":{"promptTokens":4.0, "promptMs":5, "predictedMs":1}});
        assert_eq!(read(Some(&query)), first);
        update_run(json!({"prompt_ms":"5", "predicted_n":-1, "text":"private"}));
        assert_eq!(read(Some(&query)), first);
        update_run(json!({"predicted_n":0}));
        assert_eq!(read(Some(&query)), json!({"codevalanche":{"predictedTokens":0.0}}));
        clear(Some(&id));
        assert_eq!(read(Some(&query)), json!({}));
    }

    #[test]
    fn updates_reuse_identity_and_preserve_expiry_and_oldest_eviction() {
        let mut samples = Samples::new();
        let start = Instant::now();
        let m = Measurements::capture(&json!({"prompt_ms":0})).unwrap();
        for i in 0..MAX_SAMPLES {
            record(&mut samples, &format!("{i:064x}"), m, start + Duration::from_millis(i as u64));
        }
        let id = "0".repeat(64);
        let key = samples.get_key_value(&id).unwrap().0.as_ptr();
        record(&mut samples, &id, m, start + Duration::from_secs(1));
        assert_eq!(key, samples.get_key_value(&id).unwrap().0.as_ptr());
        record(&mut samples, &"f".repeat(64), m, start + Duration::from_secs(2));
        assert_eq!(samples.len(), MAX_SAMPLES);
        assert!(!samples.contains_key(&format!("{:064x}", 1)));
        assert!(samples.contains_key(&id));
        record(&mut samples, &"e".repeat(64), m, start + Duration::from_secs(2) + TTL);
        assert_eq!(samples.len(), 1);
    }

    #[test]
    fn only_measured_numbers_and_bounded_run_identity_leave_registry() {
        let id = "a".repeat(64);
        update(
            Some(&id),
            Some(
                &json!({"prompt_n":12,"prompt_ms":5,"predicted_n":7,"predicted_ms":100,"text":"must not survive"}),
            ),
        );
        let value = read(Some(&format!("runId={id}")));
        assert_eq!(value["codevalanche"]["predictedTokens"], 7.0);
        assert!(!value.to_string().contains("must not survive"));
        assert_eq!(read(Some("runId=raw-private-run")), json!({}));
    }
}
