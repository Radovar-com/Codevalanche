use super::*;
use codevalanche_voice::transcription::{self, Transport};
use sha2::{Digest, Sha256};
fn fingerprint(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))[..16].into()
}
fn file_identity(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(format!(
        "{}:{}",
        meta.len(),
        (modified.as_secs_f64() * 1000.0).round() as u64
    ))
}
fn first(message: &str) -> String {
    message
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect()
}
fn announce(host: &ProcessHost, owned: Arc<Owned>, choice: Value) -> Running {
    *owned.engine.lock().unwrap_or_else(|e| e.into_inner()) = choice.clone();
    owned.published.store(true, Ordering::Release);
    let mut running = owned.info.clone();
    running.engine = choice;
    if let Some(log) = &host.config.engine_options.on_event {
        log(
            &json!({"event":"codevalanche_voice_engine_path","engine":running.engine,"pid":running.pid}),
        );
    }
    running
}
fn remember(
    host: &ProcessHost,
    machine: &str,
    runtime: &str,
    engine: &str,
    device: Option<u32>,
    reason: Option<&str>,
    misses: u64,
) {
    let mut value = json!({"schema":"codevalanche.voice-engine-path@1","machine":machine,"runtime":runtime,"engine":engine,"device":device,"reason":reason,"recordedAt":chrono::DateTime::from_timestamp_millis((host.config.clock)()).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    if misses > 0 {
        value["misses"] = json!(misses);
    }
    let _ = fs::ensure(&host.config.profile_root).and_then(|_| {
        let mut bytes = codevalanche_projects::fs::json_stringify(&value, true).into_bytes();
        bytes.push(b'\n');
        fs::write(
            &host.config.profile_root,
            "codevalanche-speech-engine.json",
            &bytes,
        )
    });
}
/// A GPU that ran out of time was busy, not unfit: the machine was loaded, or
/// its memory was full of someone else's work. Such a miss keeps this run on
/// the processor and says nothing about the next one (23 Dec 2026).
/// Read from the reason, so records written before `misses` count too.
fn ran_out_of_time(reason: &str) -> bool {
    [
        "did not become ready within",
        "the GPU proof request did not complete",
        "the GPU decodes slower than the processor would",
    ]
    .iter()
    .any(|known| reason.contains(known))
}
/// Two misses in a row stop costing a wait at every start; the GPU is then
/// asked again once a day.
const MISSES_BEFORE_A_DAY_OFF: u64 = 2;
const GPU_DAY_OFF_MS: i64 = 24 * 60 * 60 * 1000;
fn misses(record: &Value) -> u64 {
    if record["engine"] == "cpu" && record["reason"].as_str().is_some_and(ran_out_of_time) {
        record["misses"].as_u64().unwrap_or(1).max(1)
    } else {
        0
    }
}
fn gpu_due(record: &Value, now: i64) -> bool {
    let missed = misses(record);
    if missed == 0 {
        return false;
    }
    let age = record["recordedAt"]
        .as_str()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .map(|at| now - at.timestamp_millis());
    missed < MISSES_BEFORE_A_DAY_OFF || age.is_none_or(|age| !(0..GPU_DAY_OFF_MS).contains(&age))
}
#[derive(Clone)]
struct Device {
    index: u32,
    name: String,
    integrated: bool,
}
fn report(text: &str) -> (Vec<Device>, Option<u32>, String) {
    let re = regex::Regex::new(r"(?m)^ggml_vulkan: (\d+) = (.+?) \| uma: ([01])\b").unwrap();
    let suffix = regex::Regex::new(r"\s+\([^()]*\)$").unwrap();
    let devices = re
        .captures_iter(text)
        .filter_map(|c| {
            Some(Device {
                index: c[1].parse().ok()?,
                name: suffix.replace(&c[2], "").trim().into(),
                integrated: &c[3] == "1",
            })
        })
        .collect::<Vec<_>>();
    let used = regex::Regex::new(r"using Vulkan(\d+) backend")
        .unwrap()
        .captures(text)
        .and_then(|c| c[1].parse().ok());
    let failed = regex::Regex::new(r"failed to initialize Vulkan\d+ backend")
        .unwrap()
        .is_match(text);
    let reason = if failed {
        "the Vulkan backend did not initialise"
    } else if text.contains("load_backend: failed to load") && devices.is_empty() {
        "the Vulkan backend could not be loaded (no Vulkan driver on this machine)"
    } else if devices.is_empty() {
        "no Vulkan device on this machine"
    } else {
        "the engine took no Vulkan device"
    };
    (devices, if failed { None } else { used }, reason.into())
}
fn proof(base: &str, timeout: u64, cancel: &AtomicBool) -> Result<()> {
    let rate = 16000usize;
    let mut wav = Vec::with_capacity(44 + rate * 2);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&((36 + rate * 2) as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&(rate as u32).to_le_bytes());
    wav.extend_from_slice(&((rate * 2) as u32).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&((rate * 2) as u32).to_le_bytes());
    for i in 0..rate {
        wav.extend_from_slice(&((2000.0*(2.0*std::f64::consts::PI*220.0*i as f64/rate as f64).sin()).round()as i16).to_le_bytes());
    }
    let target = Target {
        base_url: base.into(),
        model: "whisper".into(),
        api_key: None,
        label: "Local speech engine proof".into(),
        timeout_ms: Some(timeout),
    };
    let mut request = transcription::prepare(
        &target,
        &transcription::Request {
            wav,
            language_tag: Some("en".into()),
            vocabulary_hint: None,
            decoding: Some(transcription::Decoding {
                response_format: Some("json".into()),
                audio_ctx: None,
                temperature_increment: Some(0.0),
            }),
        },
    );
    request.follow_redirects = false;
    let response = transport::NativeTransport
        .post(&request, cancel)
        .map_err(|_| {
            refusal(
                "engine-start-failed",
                "the GPU proof request did not complete",
            )
        })?;
    if !(200..300).contains(&response.status) {
        return Err(refusal(
            "engine-start-failed",
            format!("the engine answered HTTP {}", response.status),
        ));
    }
    let value: Value = serde_json::from_slice(&response.body)?;
    if !value["text"].is_string() {
        return Err(refusal(
            "engine-start-failed",
            "the engine's answer carried no text",
        ));
    }
    Ok(())
}
pub(super) fn start(
    host: &ProcessHost,
    exe: &Path,
    model: &Path,
    id: &str,
    cancel: &AtomicBool,
) -> Result<Running> {
    let backend = host
        .config
        .engine_options
        .gpu_backend
        .clone()
        .unwrap_or_else(|| exe.parent().unwrap().join("whisper-gpu-vulkan.dll"));
    let Some(backend_identity) = file_identity(&backend) else {
        let owned = host.spawn(
            exe,
            model,
            id,
            cancel,
            &[],
            &host.config.engine_options.base_environment,
        )?;
        return Ok(announce(
            host,
            owned,
            json!({"kind":"cpu","reason":"this speech runtime has no GPU backend","remembered":false}),
        ));
    };
    let machine = fingerprint(&host.config.engine_options.machine_id);
    let pinned = host
        .config
        .whisper_package
        .as_ref()
        .and_then(|p| std::fs::read(&p.manifest).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| {
            let name = exe.file_name()?.to_str()?;
            let exe = v["files"][name].as_str()?;
            let backend = v["files"]["whisper-gpu-vulkan.dll"].as_str()?;
            if exe.len() == 64 && backend.len() == 64 {
                Some(fingerprint(&format!("sha256|{exe}|{backend}")))
            } else {
                None
            }
        });
    let runtime = pinned.unwrap_or_else(|| {
        fingerprint(&format!(
            "{}|{backend_identity}",
            file_identity(exe).unwrap_or("?".into())
        ))
    });
    let raw = fs::json(&host.config.profile_root, "codevalanche-speech-engine.json")
        .ok()
        .flatten();
    let record = raw.filter(|r| {
        r["schema"] == "codevalanche.voice-engine-path@1"
            && r["machine"] == machine
            && r["runtime"] == runtime
            && matches!(r["engine"].as_str(), Some("gpu" | "cpu"))
    });
    let mut cpu_environment = host.config.engine_options.base_environment.clone();
    cpu_environment.retain(|name, _| !name.eq_ignore_ascii_case("GGML_BACKEND_PATH"));
    let missed_before = record.as_ref().map_or(0, misses);
    // The device that answered before is still the one to ask after a miss.
    let known_device = record
        .as_ref()
        .and_then(|r| r["device"].as_u64())
        .and_then(|n| u32::try_from(n).ok());
    let start_cpu = |reason: &str, remembered: bool| -> Result<Running> {
        host.last_gpu
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if !remembered {
            let missed = ran_out_of_time(reason);
            remember(
                host,
                &machine,
                &runtime,
                "cpu",
                known_device.filter(|_| missed),
                Some(reason),
                if missed { missed_before + 1 } else { 0 },
            );
        }
        let owned = host.spawn(
            exe,
            model,
            id,
            cancel,
            &["--no-gpu".into()],
            &cpu_environment,
        )?;
        Ok(announce(
            host,
            owned,
            json!({"kind":"cpu","reason":reason,"remembered":remembered}),
        ))
    };
    let crashed = host
        .last_gpu
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|(m, r, p)| {
            m == &machine && r == &runtime && !p.stopped.load(Ordering::Acquire) && !p.alive()
        });
    if crashed {
        return start_cpu("the GPU engine exited on its own while in use", false);
    }
    if let Some(r) = record
        .as_ref()
        .filter(|r| r["engine"] == "cpu" && !gpu_due(r, (host.config.clock)()))
    {
        return start_cpu(
            r["reason"]
                .as_str()
                .unwrap_or("this machine's GPU was refused before"),
            true,
        );
    }
    let mut environment = cpu_environment.clone();
    environment.insert(
        "GGML_BACKEND_PATH".into(),
        backend.to_string_lossy().into_owned(),
    );
    let mut device = known_device.unwrap_or(0);
    // A start somebody called off proves nothing about the GPU either way.
    let called_off = || cancel.load(Ordering::Acquire) || host.retired.load(Ordering::Acquire);
    let mut refusal_reason = "no usable Vulkan device".to_string();
    for attempt in 0..2 {
        let owned = match host.spawn(
            exe,
            model,
            id,
            cancel,
            &["--device".into(), device.to_string()],
            &environment,
        ) {
            Ok(o) => o,
            Err(e) if called_off() || e.message == super::START_CANCELED => return Err(e),
            Err(e) => {
                refusal_reason = format!("the GPU engine did not start: {}", first(&e.message));
                break;
            }
        };
        let (devices, used, reason) = report(&owned.output());
        let Some(used) = used else {
            let _ = owned.stop();
            refusal_reason = reason;
            if device != 0 && attempt == 0 {
                device = 0;
                continue;
            }
            break;
        };
        let taken = devices
            .iter()
            .find(|d| d.index == used)
            .cloned()
            .unwrap_or(Device {
                index: used,
                name: format!("Vulkan{used}"),
                integrated: false,
            });
        if taken.integrated && attempt == 0 {
            if let Some(discrete) = devices.iter().find(|d| !d.integrated) {
                let _ = owned.stop();
                device = discrete.index;
                continue;
            }
        }
        let started = Instant::now();
        if let Err(e) = proof(&owned.info.base_url, 60000, cancel) {
            let stopped = owned.stopped.load(Ordering::Acquire);
            let _ = owned.stop();
            if stopped || called_off() {
                return Err(refusal("engine-start-failed", super::START_CANCELED));
            }
            refusal_reason = format!("the GPU failed its first decode: {}", first(&e.message));
            break;
        }
        let first_ms = started.elapsed().as_secs_f64() * 1000.0;
        if !owned.alive() {
            let _ = owned.stop();
            refusal_reason = "the GPU engine exited during its first decode".into();
            break;
        }
        if first_ms > 2500.0 {
            let again = Instant::now();
            let verified = proof(&owned.info.base_url, 5000, cancel);
            let again_ms = again.elapsed().as_secs_f64() * 1000.0;
            if owned.stopped.load(Ordering::Acquire) || called_off() {
                let _ = owned.stop();
                return Err(refusal("engine-start-failed", super::START_CANCELED));
            }
            if verified.is_err() || again_ms > 2500.0 || !owned.alive() {
                let _ = owned.stop();
                refusal_reason = if verified.is_err() {
                    format!(
                        "the GPU decodes slower than the processor would (first decode {} ms)",
                        first_ms.round()
                    )
                } else {
                    format!(
                        "the GPU decodes slower than the processor would ({} ms a clip)",
                        again_ms.round()
                    )
                };
                break;
            }
        }
        if record.as_ref().is_none_or(|r| {
            r["engine"] != "gpu" || r["device"].as_u64() != Some(taken.index as u64)
        }) {
            remember(host, &machine, &runtime, "gpu", Some(taken.index), None, 0)
        }
        *host.last_gpu.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((machine.clone(), runtime.clone(), owned.clone()));
        return Ok(announce(
            host,
            owned,
            json!({"kind":"gpu","device":taken.index,"deviceName":taken.name,"integrated":taken.integrated,"firstDecodeMs":number(first_ms)}),
        ));
    }
    start_cpu(&refusal_reason, false)
}
