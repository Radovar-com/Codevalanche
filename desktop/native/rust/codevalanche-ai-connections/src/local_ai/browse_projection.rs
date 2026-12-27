//! Pure Hub record projection, kept separate from network/cache ownership.
use super::*;
pub fn picks() -> Vec<Value> {
    match crate::json_compat::from_str(include_str!("staff.generated.json"))
        .expect("generated staff declarations")
    {
        Value::Array(values) => values,
        _ => panic!("generated staff declarations must be an array"),
    }
}
pub fn repo_valid(repo: &str) -> bool {
    let parts = repo.split('/').collect::<Vec<_>>();
    parts.len() == 2
        && parts.iter().zip([96, 128]).all(|(p, max)| {
            !p.is_empty()
                && p.len() <= max
                && p.as_bytes()[0].is_ascii_alphanumeric()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
}
pub fn normalize_search(payload: &Value) -> Value {
    json!(payload
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| row(v))
        .collect::<Vec<_>>())
}
pub fn row(v: &Value) -> Option<Value> {
    let id = v["id"].as_str().filter(|s| repo_valid(s))?;
    let (publisher, name) = id.split_once('/')?;
    Some(
        json!({"repoId":id,"publisher":publisher,"name":name,"downloads":number_or_zero(&v["downloads"]),"likes":number_or_zero(&v["likes"]),"updatedAt":v["lastModified"].as_str().or_else(||v["createdAt"].as_str()),"staffPick":picks().iter().any(|p|p["repoId"]==id),"blurb":null}),
    )
}
fn number_or_zero(v: &Value) -> Value {
    if v.is_number() {
        v.clone()
    } else {
        json!(0)
    }
}
fn boundary(b: u8) -> bool {
    b"-_.".contains(&b)
}
fn token_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    if bytes
        .get(i..i + 3)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"UD-"))
    {
        i += 3
    }
    let begin = i;
    if bytes.get(i).is_some_and(|b| b.eq_ignore_ascii_case(&b'I')) {
        i += 1
    }
    if bytes.get(i).is_some_and(|b| b.eq_ignore_ascii_case(&b'Q')) {
        i += 1;
        let digits = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1
        }
        if i == digits {
            return None;
        }
        while bytes.get(i) == Some(&b'_') && bytes.get(i + 1).is_some_and(u8::is_ascii_alphanumeric)
        {
            i += 1;
            while bytes.get(i).is_some_and(u8::is_ascii_alphanumeric) {
                i += 1
            }
        }
        return Some(i);
    }
    for token in [b"MXFP4_MOE".as_slice(), b"MXFP4", b"NVFP4", b"BF16", b"F16", b"F32"] {
        if bytes
            .get(begin..begin + token.len())
            .is_some_and(|b| b.eq_ignore_ascii_case(token))
        {
            return Some(begin + token.len());
        }
    }
    None
}
pub(super) fn marker(stem: &str) -> Option<String> {
    let bytes = stem.as_bytes();
    for start in 0..bytes.len() {
        if start != 0 && !boundary(bytes[start - 1]) {
            continue;
        }
        if let Some(end) = token_end(bytes, start) {
            if end == bytes.len() || boundary(bytes[end]) {
                return Some(stem[start..end].to_ascii_uppercase());
            }
        }
    }
    None
}
fn parameters(name: &str) -> Option<String> {
    let b = name.as_bytes();
    for start in 0..b.len() {
        if start != 0 && !boundary(b[start - 1]) {
            continue;
        }
        let mut i = start;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1
        }
        if i == start {
            continue;
        }
        if b.get(i) == Some(&b'.') && b.get(i + 1).is_some_and(u8::is_ascii_digit) {
            i += 1;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1
            }
        }
        if b.get(i)
            .is_some_and(|b| b.eq_ignore_ascii_case(&b'B') || b.eq_ignore_ascii_case(&b'M'))
        {
            i += 1;
            if i == b.len() || boundary(b[i]) {
                return Some(name[start..i].to_ascii_uppercase());
            }
        }
    }
    None
}
/// A folder-per-quant repository names each folder after its quant
/// (`UD-Q4_K_M/`, `BF16/`): that name, when it is a valid quant label.
fn quant_folder(folder: &str) -> Option<String> {
    super::valid_quant(folder).then(|| folder.to_ascii_uppercase())
}
fn mmproj(name: &str) -> bool {
    codevalanche_engine_control::catalog::is_vision_adapter_file(name)
}
fn sha(v: &Value) -> Option<String> {
    let raw = if !v["lfs"]["sha256"].is_null() {
        &v["lfs"]["sha256"]
    } else {
        &v["lfs"]["oid"]
    };
    let raw = raw.as_str()?;
    let hex = crate::trim_ecma(raw.strip_prefix("sha256:").unwrap_or(raw)).to_ascii_lowercase();
    (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hex)
}
fn size(v: &Value) -> Option<u64> {
    let value = if v["lfs"]["size"].is_number() {
        &v["lfs"]["size"]
    } else {
        &v["size"]
    };
    value
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0. && n.fract() == 0. && *n <= 9_007_199_254_740_991.)
        .map(|n| n as u64)
}
fn observed(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.)
}
fn positive(v: &Value) -> Option<f64> {
    observed(v).filter(|n| *n > 0. && n.fract() == 0. && *n <= 9_007_199_254_740_991.)
}
fn fit(bytes: u64, fp: &Value) -> &'static str {
    let gib = 1024f64.powi(3);
    let size = bytes as f64;
    let overhead = (size * 0.1).ceil().max(1.25 * gib);
    let required = size + overhead;
    let total = positive(&fp["totalRamBytes"]);
    let ram = observed(&fp["availableRamBytes"])
        .map(|free| (free.min(total.unwrap_or(free)) * 0.75).floor())
        .or_else(|| total.map(|n| n * 0.75));
    let max = positive(&fp["maxVramBytes"]).filter(|n| *n >= 2. * gib);
    let vram = if fp["gpuProbeStatus"] == "observed" && fp["hasUnreadableVram"] != true {
        max.map(|n| {
            (observed(&fp["availableVramBytes"])
                .map(|free| free.min(n))
                // Nobody measured it: plan with a reserve for the desktop.
                .unwrap_or((n - 2. * gib).max(n / 2.))
                * 0.9)
                .floor()
        })
    } else {
        None
    };
    if ram.is_some_and(|r| r < overhead) {
        return "willNotFit";
    }
    if let Some(v) = vram.filter(|n| *n > 0.) {
        if required <= v {
            return "fullGPUOffload";
        }
        if let Some(r) = ram {
            if required > r + v {
                return "willNotFit";
            }
            return "partialGPUOffload";
        }
    } else if let Some(r) = ram {
        if required > r {
            return "willNotFit";
        }
        return "fitWithoutGPU";
    }
    "unknown"
}

/// Estimates realistic generation speed (`tok/s`) and tier (`blazing | fast | usable | slow`)
/// from model active size (accounting for sparse MoE architectures), fit verdict,
/// and the user's observed GPU memory bandwidth class.
fn estimate_speed(
    bytes: u64,
    model_name: &str,
    arch: Option<&str>,
    fit_verdict: &str,
    fp: &Value,
) -> (Option<u64>, &'static str) {
    if fit_verdict == "willNotFit" || fit_verdict == "unknown" || bytes == 0 {
        return (None, "unknown");
    }
    let gib = 1024f64.powi(3);
    let size_gb = (bytes as f64 / gib).max(0.5);
    let lower_name = model_name.to_ascii_lowercase();
    let lower_arch = arch.unwrap_or("").to_ascii_lowercase();
    let is_moe = lower_arch == "qwen4exp"
        || lower_arch == "qwen4exp_ple"
        || lower_arch.contains("moe")
        || lower_name.contains("-a2b")
        || lower_name.contains("-a3b")
        || lower_name.contains("-a4b")
        || lower_name.contains("moe")
        || lower_name.contains("mixtral");
    // Ultra-sparse MoE models (`qwen4exp`, A2B/A3B/A4B) read only ~2-3B active
    // parameters per token (~2.2 GB at Q4_K_M, ignoring the sparse PLE lookup table).
    let is_ultra_sparse_moe = lower_arch == "qwen4exp"
        || lower_arch == "qwen4exp_ple"
        || lower_name.contains("-a2b")
        || lower_name.contains("-a3b")
        || lower_name.contains("-a4b");
    let active_gb = if is_ultra_sparse_moe {
        (size_gb * 0.075).clamp(1.4, 3.4)
    } else if is_moe {
        (size_gb * 0.16).clamp(1.6, 6.0)
    } else {
        size_gb
    };

    let max_vram_gb = positive(&fp["maxVramBytes"]).map(|b| b / gib).unwrap_or(0.0);
    let gpu_name = fp["fingerprintId"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_legacy = gpu_name.contains("gtx 10")
        || gpu_name.contains("gtx 9")
        || gpu_name.contains("rx 580")
        || gpu_name.contains("rx 570");
    let gpu_bw: f64 = if is_legacy {
        160.0
    } else if max_vram_gb >= 22.0 {
        680.0
    } else if max_vram_gb >= 14.0 {
        390.0
    } else if max_vram_gb >= 10.0 {
        280.0
    } else if max_vram_gb >= 6.0 {
        210.0
    } else {
        120.0
    };
    let cpu_bw: f64 = 48.0;

    let effective_bw = match fit_verdict {
        "fullGPUOffload" => gpu_bw,
        "partialGPUOffload" => {
            let usable_vram = (max_vram_gb * 0.60).max(2.0);
            let gpu_frac = (usable_vram / size_gb).clamp(0.15, 0.85);
            1.0 / ((gpu_frac / gpu_bw) + ((1.0 - gpu_frac) / cpu_bw))
        }
        "fitWithoutGPU" => cpu_bw,
        _ => return (None, "unknown"),
    };

    let raw = (effective_bw / active_gb).round();
    let tps = (raw.clamp(2.0, 240.0)) as u64;
    let tier = if tps >= 50 {
        "blazing"
    } else if tps >= 20 {
        "fast"
    } else if tps >= 10 {
        "usable"
    } else {
        "slow"
    };
    (Some(tps), tier)
}

#[cfg(test)]
#[path = "browse_fit_shared_tests.rs"]
mod fit_shared_tests;

#[cfg(test)]
mod fit_hardware_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fit_classifies_full_gpu_partial_gpu_cpu_and_will_not_fit() {
        let gib = 1024u64 * 1024 * 1024;
        let fp = json!({
            "totalRamBytes": 64 * gib,
            "availableRamBytes": 48 * gib,
            "maxVramBytes": 16 * gib,
            "availableVramBytes": 15 * gib,
            "gpuProbeStatus": "observed",
            "hasUnreadableVram": false,
            "fingerprintId": "AMD Radeon RX 7800 XT:17179869184"
        });
        assert_eq!(fit(8 * gib, &fp), "fullGPUOffload");
        assert_eq!(fit(30 * gib, &fp), "partialGPUOffload");
        assert_eq!(fit(80 * gib, &fp), "willNotFit");

        // Speed estimates scale smoothly from GTX 1080 -> RX 7800 XT -> RTX 5090
        let (qwen_7800, tier_7800) = estimate_speed(30 * gib, "Qwen4-35B-A3B", Some("qwen4exp"), "partialGPUOffload", &fp);
        assert!(qwen_7800.is_some_and(|t| (15..=45).contains(&t)), "RX 7800 XT Qwen4 MoE should predict ~20-35 tok/s, got {qwen_7800:?}");
        assert!(matches!(tier_7800, "fast" | "usable"));

        let fp_5090 = json!({
            "totalRamBytes": 64 * gib,
            "availableRamBytes": 48 * gib,
            "maxVramBytes": 32 * gib,
            "availableVramBytes": 30 * gib,
            "gpuProbeStatus": "observed",
            "hasUnreadableVram": false,
            "fingerprintId": "NVIDIA GeForce RTX 5090:34359738368"
        });
        let (qwen_5090, tier_5090) = estimate_speed(22 * gib, "Qwen4-35B-A3B", Some("qwen4exp"), "fullGPUOffload", &fp_5090);
        assert!(qwen_5090.unwrap() > qwen_7800.unwrap() * 2, "RTX 5090 must predict dramatically faster tok/s than RX 7800 XT");
        assert_eq!(tier_5090, "blazing");

        let fp_1080 = json!({
            "totalRamBytes": 16 * gib,
            "availableRamBytes": 12 * gib,
            "maxVramBytes": 8 * gib,
            "availableVramBytes": 7 * gib,
            "gpuProbeStatus": "observed",
            "hasUnreadableVram": false,
            "fingerprintId": "NVIDIA GeForce GTX 1080:8589934592"
        });
        let (dense_32b_1080, tier_1080) = estimate_speed(19 * gib, "Qwen2.5-32B", Some("qwen2"), "partialGPUOffload", &fp_1080);
        assert!(dense_32b_1080.is_some_and(|t| t < 10), "32B dense on GTX 1080 should warn slow (<10 tok/s), got {dense_32b_1080:?}");
        assert_eq!(tier_1080, "slow");

        let cpu_only = json!({
            "totalRamBytes": 32 * gib,
            "availableRamBytes": 24 * gib,
            "maxVramBytes": null,
            "gpuProbeStatus": "unavailable",
            "hasUnreadableVram": false
        });
        assert_eq!(fit(8 * gib, &cpu_only), "fitWithoutGPU");
    }

    #[test]
    fn fit_follows_the_measured_free_video_memory_and_keeps_a_reserve_when_unknown() {
        let gib = 1024u64 * 1024 * 1024;
        let with_free = |free: Value| json!({
            "totalRamBytes": 64 * gib,
            "availableRamBytes": 48 * gib,
            "maxVramBytes": 16 * gib,
            "availableVramBytes": free,
            "gpuProbeStatus": "observed",
        });
        assert_eq!(fit(10 * gib, &with_free(json!(15 * gib))), "fullGPUOffload");
        assert_eq!(fit(10 * gib, &with_free(json!(gib))), "partialGPUOffload");
        assert_eq!(fit(10 * gib, &with_free(Value::Null)), "fullGPUOffload");
        assert_eq!(fit(12 * gib, &with_free(Value::Null)), "partialGPUOffload");
    }
}
fn word_thinking(template: &str) -> bool {
    template.match_indices("thinking").any(|(i, _)| {
        let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        (i == 0 || !word(template.as_bytes()[i - 1]))
            && (i + 8 == template.len() || !word(template.as_bytes()[i + 8]))
    })
}
pub fn capabilities(v: &Value, has_mmproj: bool) -> Value {
    let tags = v["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>();
    let template = v["gguf"]["chat_template"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut result = vec![];
    if has_mmproj || tags.iter().any(|t| t == "image-text-to-text") {
        result.push("vision")
    }
    let function_call = template.match_indices("function").any(|(i, _)| {
        let s = &template[i + 8..];
        s.starts_with("call") || s.get(1..).is_some_and(|s| s.starts_with("call"))
    });
    if template.contains("tool") || function_call || tags.iter().any(|t| t.contains("tool")) {
        result.push("tools")
    }
    if template.contains("<think>")
        || template.contains("reasoning_content")
        || word_thinking(&template)
        || tags.iter().any(|t| t == "reasoning")
    {
        result.push("reasoning")
    }
    if ["feature-extraction", "sentence-similarity"]
        .iter()
        .any(|s| v["pipeline_tag"] == *s || tags.iter().any(|t| t == s))
    {
        result.push("embedding")
    }
    json!(result)
}
pub fn record_capabilities(v: &Value) -> Value {
    capabilities(
        v,
        v["siblings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|s| s["rfilename"].as_str().is_some_and(mmproj)),
    )
}
pub fn normalize_detail(v: &Value, fp: &Value) -> Value {
    let mut detail = detail_for(None, v, fp);
    super::assign_variants(&mut detail, |_| None);
    detail
}
pub(super) fn detail_for(ctx: Option<&Context>, v: &Value, fp: &Value) -> Value {
    let Some(mut detail) = row(v) else {
        return Value::Null;
    };
    let mut quants = vec![];
    let mut adapters = vec![];
    let mut shards = 0;
    // Bug 11: split parts gathered per (folder, prefix, count) into one option.
    let mut sets: std::collections::BTreeMap<(String, String, u32), Vec<(u32, &str, &Value)>> =
        Default::default();
    for file in v["siblings"].as_array().into_iter().flatten() {
        let Some(name) = file["rfilename"].as_str() else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        // The root and ONE folder level (the folder-per-quant layout).
        let Some((folder, base)) = super::repo_file(name) else {
            continue;
        };
        if !lower.ends_with(".gguf") {
            continue;
        }
        if mmproj(base) {
            if folder.is_none() {
                if let Some(size) = size(file) {
                    adapters.push(json!({"file":name,"sizeBytes":size,"sha256":sha(file)}))
                }
            }
            continue;
        }
        // A multi-token-prediction head is a companion of a model, not one to run.
        if crate::local_ai::engine_architectures::companion(base) {
            continue;
        }
        if let Some((prefix, index, count)) = super::split_part(base) {
            sets.entry((folder.unwrap_or("").to_string(), prefix.to_string(), count))
                .or_default()
                .push((index, name, file));
            continue;
        }
        let Some(size) = size(file) else { continue };
        let stem = &base[..base.len() - 5];
        quants.push(json!({"file":name,"quant":folder.and_then(quant_folder).or_else(||marker(stem)).unwrap_or_else(||stem.into()),"sizeBytes":size,"sha256":sha(file),"fit":fit(size,fp),"recommended":false}));
    }
    for ((folder, prefix, count), mut members) in sets {
        members.sort_by_key(|member| member.0);
        let parts = members
            .iter()
            .enumerate()
            .map(|(at, (index, name, file))| {
                (*index == at as u32 + 1).then_some(())?;
                Some(json!({"file":name,"sizeBytes":size(file)?,"sha256":sha(file)?}))
            })
            .collect::<Option<Vec<_>>>()
            .filter(|parts| parts.len() == count as usize);
        let Some(parts) = parts else {
            shards += members.len();
            continue;
        };
        let total = parts.iter().filter_map(|part| part["sizeBytes"].as_u64()).sum::<u64>();
        let quant = quant_folder(&folder)
            .or_else(|| marker(&prefix))
            .unwrap_or_else(|| prefix.clone());
        quants.push(json!({"file":parts[0]["file"],"quant":quant,"sizeBytes":total,"sha256":parts[0]["sha256"],"parts":parts,"fit":fit(total,fp),"recommended":false}));
    }
    let arch = v["gguf"]["architecture"].as_str();
    let allowed = arch.is_none_or(|a| ctx.map_or_else(
        || crate::local_ai::engine_architectures::engine_runs(a),
        |c| crate::local_ai::runtime_packs::channel::supports(c,a)));
    if arch.is_some_and(crate::local_ai::engine_architectures::auxiliary) { quants.clear(); }
    // Match pickCodevalancheDiscoverVisionAdapter. Only one adapter is downloaded.
    let verified = adapters.iter().filter(|a| a["sha256"].is_string());
    let vision = verified.clone().find(|a| {
        a["file"].as_str().is_some_and(|file| file.split(['-', '_', '.'])
            .any(|token| token.eq_ignore_ascii_case("f16")))
    }).or_else(|| verified.into_iter().next())
        .and_then(|a| a["sizeBytes"].as_u64()).unwrap_or(0);
    let name = detail["name"].as_str().unwrap_or("").to_string();
    for q in &mut quants {
        let bytes = q["sizeBytes"].as_u64().unwrap_or(0);
        let total = bytes.saturating_add(vision);
        q["downloadBytes"] = json!(total);
        q["fit"] = json!(fit(total, fp));
        if !allowed || arch.is_none() || q["fit"] == "willNotFit" {continue;}
        let verdict = q["fit"].as_str().unwrap_or("unknown");
        let (est_tps, tier) = estimate_speed(bytes, &name, arch, verdict, fp);
        q["estimatedTokPerSec"] = json!(est_tps);
        q["speedTier"] = json!(tier);
    }
    quants.sort_by_key(|q| q["sizeBytes"].as_u64());
    if allowed && arch.is_some() && !quants.is_empty() {
        let fits = |q: &Value| q["fit"].as_str().is_some_and(|f| f != "willNotFit");
        let chosen = quants
            .iter()
            .position(|q| {
                fits(q)
                    && q["quant"]
                        .as_str()
                        .is_some_and(|q| q.eq_ignore_ascii_case("q4_k_m"))
            })
            .or_else(|| quants.iter().rposition(|q| q["fit"] == "fullGPUOffload"))
            .or_else(|| {
                quants.iter().position(|q| {
                    q["quant"]
                        .as_str()
                        .is_some_and(|q| q.eq_ignore_ascii_case("q4_k_m"))
                })
            })
            .unwrap_or((quants.len() - 1) / 2);
        if fits(&quants[chosen]) && quants[chosen]["sha256"].is_string() {quants[chosen]["recommended"] = json!(true)}
    }
    let revision = v["sha"].as_str().filter(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    let label = parameters(&name);
    let blurb = picks()
        .into_iter()
        .find(|p| p["repoId"] == detail["repoId"])
        .map(|p| p["blurb"].clone())
        .unwrap_or(Value::Null);
    let context = v["gguf"]["context_length"]
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.)
        .map(|n| json!(n as i64));
    detail["updatedAt"] = json!(v["lastModified"].as_str());
    detail["revision"] = json!(revision);
    detail["licenseId"] = json!(v["cardData"]["license"].as_str());
    detail["licenseLink"] = json!(v["cardData"]["license_link"].as_str());
    detail["architecture"] = json!(arch);
    detail["architectureRunnable"] = json!(allowed);
    detail["contextLength"] = context.unwrap_or(Value::Null);
    detail["parametersLabel"] = json!(label);
    detail["capabilities"] = capabilities(v, !adapters.is_empty());
    detail["quants"] = json!(quants);
    detail["mmprojFiles"] = json!(adapters);
    detail["shardedFileCount"] = json!(shards);
    detail["readmeMarkdown"] = Value::Null;
    detail["blurb"] = blurb;
    detail
}
