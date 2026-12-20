//! Where the text-model seam's events and per-call usage go in the product:
//! the log lines (`ai.textModels`, `ai.usage`) are appended to the app's
//! `logs/sidecar.log`, the per-call usage to the one local database
//! (`text_usage`, shown by the usage views). Neither ever fails a call, and
//! neither carries a prompt, an answer or a credential: the events hold the
//! model, provider, counts, latency and the error's typed fields, and every
//! line passes the logger's own field redaction first.
use codevalanche_ai_connections::json_compat::{from_host, to_host};
use codevalanche_ai_connections::text_models::{redact_like_the_log, EventRecord, TextEvents, TextUsageSink, UsageEntry};
use codevalanche_store::{Store, StoreOptions, TextUsage};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// `logs/sidecar.log` of the profile: one JSON object per line, as the logger writes them.
pub(super) struct SidecarLog {
    path: PathBuf,
    write: Mutex<()>,
}
impl SidecarLog {
    pub(super) fn new(profile: &Path) -> Self {
        Self { path: profile.join("logs").join("sidecar.log"), write: Mutex::new(()) }
    }
    fn line(event: &EventRecord, at_ms: i64) -> String {
        let mut line = json!({"level": event.level, "time": at_ms, "scope": event.scope});
        if let Value::Object(fields) = to_host(&redact_like_the_log(&event.fields)) {
            for (name, value) in fields {
                line[name] = value;
            }
        }
        line["msg"] = json!(event.message);
        format!("{line}\n")
    }
}
impl TextEvents for SidecarLog {
    fn record(&self, event: EventRecord) {
        let _serial = self.write.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(folder) = self.path.parent() {
            let _ = std::fs::create_dir_all(folder);
        }
        if let Ok(mut file) = codevalanche_fs_journal::atomic::open_append(&self.path) {
            let _ = file.write_all(Self::line(&event, now_ms()).as_bytes());
        }
    }
}

/// The per-call usage, into the local database.
pub(super) struct StoreUsage(pub(super) Arc<Store>);
impl TextUsageSink for StoreUsage {
    fn record(&self, usage: UsageEntry) {
        let _ = self.0.record_text_usage(TextUsage {
            recorded_at_ms: now_ms(),
            provider: usage.provider,
            model_id: usage.model_id,
            outcome: if usage.success { "success" } else { "failure" }.to_owned(),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            total_tokens: usage.total_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_creation_tokens: usage.cache_creation_tokens,
            reasoning_tokens: usage.reasoning_tokens,
            usage_source: usage.source,
            latency_ms: usage.latency_ms,
            billing_mode: Some(usage.billing_mode.to_owned()),
            request_id: usage.request_id,
        });
    }
}

/// The profile's database, opened once per process (the store holds an OS file
/// lock, so every part of the shell that needs it must share this handle).
pub(super) fn profile_store(profile: &Path) -> Option<Arc<Store>> {
    static STORES: Mutex<Vec<(PathBuf, Arc<Store>)>> = Mutex::new(Vec::new());
    let path = profile.join("store").join("app.sqlite");
    let mut stores = STORES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((_, store)) = stores.iter().find(|(known, _)| known == &path) {
        return Some(store.clone());
    }
    std::fs::create_dir_all(path.parent()?).ok()?;
    let (store, _report) = Store::open(&path, StoreOptions::default()).ok()?;
    let store = Arc::new(store);
    stores.push((path, store.clone()));
    Some(store)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_json_with_counts_hidden_and_the_message_last() {
        let event = EventRecord {
            level: "info",
            scope: "ai.usage",
            message: "AI usage attested.",
            fields: from_host(&json!({"aiUsageProvider": "zai", "aiUsageTokensIn": 11, "aiUsageLatencyMs": 3})),
        };
        let line = SidecarLog::line(&event, 7);
        let parsed: Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed, json!({"level": "info", "time": 7, "scope": "ai.usage", "aiUsageProvider": "zai", "aiUsageTokensIn": "[redacted]", "aiUsageLatencyMs": 3, "msg": "AI usage attested."}));
        assert!(line.ends_with('\n'));
    }

    #[test]
    fn usage_reaches_the_database_and_the_log_file_is_appended() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        let store = profile_store(&profile).unwrap();
        // The same handle again: the store is opened once.
        assert!(Arc::ptr_eq(&store, &profile_store(&profile).unwrap()));
        StoreUsage(store.clone()).record(UsageEntry {
            provider: "zai".into(),
            model_id: "zai:glm-5.2".into(),
            success: true,
            input_tokens: Some(11),
            output_tokens: Some(3),
            total_tokens: Some(14),
            cache_read_tokens: None,
            cache_creation_tokens: None,
            reasoning_tokens: None,
            source: Some("provider".into()),
            latency_ms: 5,
            billing_mode: "metered_api",
            request_id: None,
        });
        let totals = store.text_usage_totals(0, i64::MAX).unwrap();
        assert_eq!((totals[0].provider.as_str(), totals[0].calls, totals[0].input_tokens), ("zai", 1, 11));
        let log = SidecarLog::new(&profile);
        log.record(EventRecord { level: "info", scope: "ai.textModels", message: "Text model invocation started.", fields: from_host(&json!({"provider": "zai"})) });
        log.record(EventRecord { level: "info", scope: "ai.textModels", message: "Text model invocation started.", fields: from_host(&json!({"provider": "zai"})) });
        assert_eq!(std::fs::read_to_string(profile.join("logs").join("sidecar.log")).unwrap().lines().count(), 2);
    }
}
