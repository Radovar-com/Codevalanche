//! Native transfer job cards and their attempt-local progress/retry state.
use super::*;
use std::{
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
fn base36(mut n: u64) -> String {
    let mut out = vec![];
    loop {
        out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize] as char);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.into_iter().rev().collect()
}
pub fn queued(entry: &CatalogEntry, action: &str, prior: Option<&Value>, now: i64) -> Value {
    let at = crate::qualification::timestamp(now);
    let mut value=prior.cloned().unwrap_or_else(||json!({"id":format!("local_ai_{}_{}",entry.id,base36(now.max(0)as u64)),"action":action,"modelId":entry.model_id,"modelTag":entry.tag,"label":entry.label,"percent":null,"completedBytes":null,"totalBytes":null,"resumable":true,"startedAt":at}));
    if value["status"] == "succeeded" {
        for key in ["percent", "completedBytes", "totalBytes"] {
            value[key] = Value::Null
        }
    }
    value["action"] = json!(action);
    value["status"] = json!("queued");
    value["message"] = json!(if value["completedBytes"].as_u64().is_some_and(|n| n > 0) {
        "Resuming"
    } else {
        "Queued"
    });
    for key in ["error", "speedBytesPerSec", "etaSeconds", "finishedAt"] {
        value[key] = Value::Null
    }
    value["updatedAt"] = json!(at);
    value
}
pub fn progress(
    value: &mut Value,
    done: u64,
    total: u64,
    now: i64,
    sample: &mut Option<(i64, u64)>,
) {
    if !["running", "queued"].contains(&value["status"].as_str().unwrap_or("")) {
        return;
    }
    let observed = if total > 0 {
        Some(((done as f64 / total as f64 * 100.).round()).clamp(0., 99.) as u64)
    } else {
        None
    };
    if let Some(percent) = observed {
        value["percent"] = json!(value["percent"].as_u64().unwrap_or(0).max(percent))
    }
    let mut speed = value["speedBytesPerSec"].as_f64();
    if let Some((at, bytes)) = *sample {
        let seconds = (now - at) as f64 / 1000.;
        if done > bytes && seconds >= 0.5 {
            let instant = (done - bytes) as f64 / seconds;
            let measured = speed.map(|s| s * 0.6 + instant * 0.4).unwrap_or(instant);
            value["etaSeconds"] = if total > done && measured > 0. {
                json!(((total - done) as f64 / measured).round() as u64)
            } else {
                Value::Null
            };
            speed = Some(measured);
            *sample = Some((now, done));
        }
    } else {
        *sample = Some((now, done));
    }
    value["speedBytesPerSec"] = speed
        .map(|n| json!(n.round() as u64))
        .unwrap_or(Value::Null);
    value["status"] = json!("running");
    value["message"] = json!("downloading");
    value["completedBytes"] = json!(value["completedBytes"]
        .as_u64()
        .unwrap_or(0)
        .max(if total > 0 { done.min(total) } else { done }));
    if total > 0 {
        value["totalBytes"] = json!(total)
    }
    value["updatedAt"] = json!(crate::qualification::timestamp(now));
}
pub fn transient(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if [
        "disk_full",
        "(os error 112)",
        "(os error 39)",
        "storagefull",
        "not enough space on the disk",
        "disk space",
        "no space",
        "no free space",
        "consent",
        "refus",
        "denied",
        "checksum",
        "digest",
        "mismatch",
        "unknown model",
    ]
    .iter()
    .any(|s| lower.contains(s))
        || message.contains("ENOSPC")
    {
        return false;
    }
    let words = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .collect::<Vec<_>>();
    if words.iter().any(|w| {
        [
            "network",
            "socket",
            "enotfound",
            "eai_again",
            "etimedout",
            "offline",
            "disconnected",
            "timeout",
            "timedout",
        ]
        .contains(w)
            || w.starts_with("econn")
            || w.starts_with("und_err_") && w.len() > 8
    }) {
        return true;
    }
    let boundary_phrase = |phrase: &str| {
        lower.match_indices(phrase).any(|(i, _)| {
            let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
            (i == 0 || !word(lower.as_bytes()[i - 1]))
                && (i + phrase.len() == lower.len() || !word(lower.as_bytes()[i + phrase.len()]))
        })
    };
    ["fetch failed", "socket hang up", "time out", "timed out"]
        .iter()
        .any(|p| boundary_phrase(p))
}
/// The connection died while the file was arriving (Wi-Fi dropped, the PC slept, the origin closed): resumable.
/// Told by the transfer's own code: the words are the system's, in its language ("forcibly closed", 10054).
fn connection_lost(error: &str) -> bool {
    error.starts_with("truncated_transfer: ")
        || error.starts_with("transport_failed: mid-transfer read: ")
            && !["browse_architecture_unsupported", "response_body_too_large"].iter().any(|refusal| error.contains(refusal))
}
fn completed(value: &Value) -> u64 {
    value["completedBytes"].as_u64().unwrap_or(0)
}
fn finish(value: &mut Value, status: &str, message: &str, error: Value, now: i64) {
    value["status"] = json!(status);
    value["message"] = json!(message);
    value["error"] = error;
    value["updatedAt"] = json!(crate::qualification::timestamp(now));
    if status != "paused" {
        value["finishedAt"] = value["updatedAt"].clone()
    }
    if status == "succeeded" {
        value["percent"] = json!(100)
    }
    if status == "canceled" {
        for key in ["percent", "completedBytes", "totalBytes"] {
            value[key] = Value::Null
        }
    }
    if ["paused", "canceled"].contains(&status) {
        value["speedBytesPerSec"] = Value::Null;
        value["etaSeconds"] = Value::Null
    }
}
pub fn mark_control(value: &mut Value, cancel: bool, now: i64) {
    finish(
        value,
        if cancel { "canceled" } else { "paused" },
        if cancel { "Canceled" } else { "Paused" },
        Value::Null,
        now,
    )
}
pub fn run(
    value: Arc<Mutex<Value>>,
    control: Arc<transfer::TransferControl>,
    entry: CatalogEntry,
    store: PathBuf,
    extras: Option<Value>,
    source: Arc<dyn transfer::DownloadSource>,
    delays: Vec<Duration>,
    start_ms: i64,
) {
    let started = Instant::now();
    let now = || start_ms + started.elapsed().as_millis().min(i64::MAX as u128) as i64;
    let mut attempt = 0;
    loop {
        let before = completed(&value.lock().unwrap_or_else(|e| e.into_inner()));
        if control.cancel.load(Ordering::Acquire) || control.pause.load(Ordering::Acquire) {
            return;
        }
        let mut sample = None;
        {
            let mut v = value.lock().unwrap_or_else(|e| e.into_inner());
            v["status"] = json!("running");
            v["message"] = json!("Starting download");
            v["updatedAt"] = json!(crate::qualification::timestamp(now()));
        }
        let (validated_entry, validated_extras) = if let Some(provenance) = &extras {
            let catalog = match load_catalog() {
                Ok(c) => c,
                Err(_) => {
                    finish(
                        &mut value.lock().unwrap_or_else(|e| e.into_inner()),
                        "failed",
                        "Download failed",
                        json!("local_models_corrupt"),
                        now(),
                    );
                    return;
                }
            };
            let artifact = json!({"artifact":{"id":entry.id,"url":entry.download_url,"file":entry.file,"quant":entry.quant,"sha256":entry.sha256,"sizeBytes":entry.size_bytes,"label":entry.label,"repo":entry.repo,"architectureRunnable":entry.architecture_runnable,"revision":provenance["sourceRevision"],"license":provenance["license"],"emitsReasoningChannel":provenance["emitsReasoningChannel"],"parts":entry.extra_parts.iter().map(|part| json!({"file":part.file,"url":part.download_url,"sha256":part.sha256,"sizeBytes":part.size_bytes})).collect::<Vec<_>>()}});
            match codevalanche_engine_control::discovery::parse_pull_artifact(
                &catalog, &store, &entry.tag, &crate::json_compat::to_host(&artifact),
            ) {
                Ok(Some((entry, extras))) => (entry, Some(extras)),
                Ok(None) => {
                    finish(
                        &mut value.lock().unwrap_or_else(|e| e.into_inner()),
                        "failed",
                        "Download failed",
                        json!("artifact_missing"),
                        now(),
                    );
                    return;
                }
                Err((status, code)) => {
                    finish(
                        &mut value.lock().unwrap_or_else(|e| e.into_inner()),
                        "failed",
                        "Download failed",
                        json!(format!(
                            "Local model download failed with HTTP {status}: {code}"
                        )),
                        now(),
                    );
                    return;
                }
            }
        } else {
            (entry.clone(), None)
        };
        let outcome = transfer::run_transfer_with_source(
            &transfer::TransferRequest {
                entry: &validated_entry,
                model_store_root: &store,
                control: control.clone(),
                receipt_extras: validated_extras,
            },
            |done, total| {
                if let Ok(mut v) = value.lock() {
                    progress(&mut v, done, total, now(), &mut sample)
                }
            },
            source.clone(),
        );
        let mut v = value.lock().unwrap_or_else(|e| e.into_inner());
        if !["running", "queued"].contains(&v["status"].as_str().unwrap_or("")) {
            return;
        }
        let retry = match outcome {
            transfer::TransferOutcome::Published { .. } => {
                finish(&mut v, "succeeded", "Installed", Value::Null, now());
                false
            }
            transfer::TransferOutcome::Paused => {
                mark_control(&mut v, false, now());
                false
            }
            transfer::TransferOutcome::Canceled => {
                mark_control(&mut v, true, now());
                false
            }
            transfer::TransferOutcome::Refused { code, detail, .. } => {
                let error = format!("{code}: {detail}");
                // Three tries for a connection that brings nothing, not for a whole 20 GB file: every attempt that
                // added bytes starts the count again. `completedBytes` never goes down, so this cannot loop forever.
                if completed(&v) > before {
                    attempt = 0;
                }
                let retry = (transient(&error) || connection_lost(&error)) && attempt < delays.len();
                finish(&mut v, "failed", "Download failed", json!(error), now());
                retry
            }
        };
        if !retry {
            return;
        }
        let delay = delays[attempt];
        attempt += 1;
        v["status"] = json!("queued");
        v["message"] = json!(format!(
            "Connection lost — retrying in {}s (attempt {attempt} of {})",
            (delay.as_secs_f64()).round() as u64,
            delays.len()
        ));
        for key in ["error", "finishedAt", "speedBytesPerSec", "etaSeconds"] {
            v[key] = Value::Null
        }
        drop(v);
        let until = Instant::now() + delay;
        while Instant::now() < until {
            if control.pause.load(Ordering::Acquire) || control.cancel.load(Ordering::Acquire) {
                return;
            }
            std::thread::sleep(
                until
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(25)),
            );
        }
    }
}
