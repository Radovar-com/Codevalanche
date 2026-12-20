use super::*;
fn formatted(v: &Value, base: f64, whole: bool) -> Option<String> {
    let value = v.as_f64().filter(|n| n.is_finite() && *n > 0.)?;
    let units = ["B", "kB", "MB", "GB", "TB", "PB"];
    let mut amount = value;
    let mut unit = 0;
    while amount >= base && unit < 5 {
        amount /= base;
        unit += 1
    }
    let places = |n: f64, u: usize| if u == 0 || (whole && n >= 10.) { 0 } else { 1 };
    let mut digits = places(amount, unit);
    let rounded = if digits == 0 {
        amount.round()
    } else {
        (amount * 10.).round() / 10.
    };
    if rounded >= base && unit < 5 {
        amount /= base;
        unit += 1;
        digits = places(amount, unit)
    }
    let label = if digits == 0 {
        format!("{amount:.0}")
    } else {
        let s = format!("{amount:.1}");
        s.strip_suffix(".0").unwrap_or(&s).into()
    };
    Some(format!("{label} {}", units[unit]))
}
fn text(v: &Value) -> Option<String> {
    v.as_str().filter(|s| *s != "unknown").map(str::to_owned)
}
fn nlabel(v: &Value) -> Option<String> {
    v.as_number().map(ToString::to_string)
}
pub fn build(tag: &str, runtime: &Value, fp: &Value, judgements: &Value) -> Value {
    let table = display_catalog();
    let model = table["sections"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["models"].as_array().unwrap())
        .find(|m| m["tag"] == tag || m["modelId"] == tag);
    let Some(model) = model else {
        return json!({"modelId":tag,"verdict":"unknown","blockedReason":null,"facts":[],"hardwareVerdict":"unverified","hardwareReason":format!("Codevalanche does not recognise {tag}, so it cannot check this PC against it.")});
    };
    let id = model["modelId"].as_str().unwrap();
    let hardware=judgements.get(id).cloned().unwrap_or_else(||json!({"verdict":"unverified","reason":format!("Codevalanche's Rust hardware authority did not return an admission receipt for {}.",model["label"].as_str().unwrap()),"requiredBytes":"unknown"}));
    let diagnostic = if runtime["tag"] == model["tag"] && runtime["modelReady"] == true {
        runtime["diagnostics"].clone()
    } else {
        Value::Null
    };
    let gpus = fp["gpus"].as_array();
    let primary = gpus.and_then(|g| {
        g.iter()
            .filter(|g| g["vramBytes"].is_number())
            .max_by(|a, b| {
                a["vramBytes"]
                    .as_f64()
                    .partial_cmp(&b["vramBytes"].as_f64())
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .or_else(|| g.first())
    });
    let arch = if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        std::env::consts::ARCH
    };
    let backend = if diagnostic["actualGpu"] == false {
        Some("CPU".into())
    } else {
        diagnostic["actualGpu"].as_str().map(str::to_owned)
    };
    let devices = diagnostic["devices"]
        .as_array()
        .filter(|a| !a.is_empty())
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        });
    let total = formatted(&diagnostic["vramAfterLoad"]["total"], 1024., true);
    let device_memory = total.map(|total| {
        if diagnostic["vramAfterLoad"]["used"].is_number() {
            format!(
                "{} used of {total}",
                formatted(&diagnostic["vramAfterLoad"]["used"], 1024., true)
                    .unwrap_or_else(|| "0 B".into())
            )
        } else {
            total
        }
    });
    let layers = nlabel(&diagnostic["gpuLayers"]).map(|gpu| {
        nlabel(&diagnostic["totalLayers"])
            .map(|total| format!("{gpu} of {total}"))
            .unwrap_or(gpu)
    });
    let context = nlabel(&diagnostic["contextSize"]).map(|n| format!("{n} tokens"));
    let required = formatted(&hardware["requiredBytes"], 1024., false).map(|s| format!("≈ {s}"));
    let facts=[("architecture","CPU architecture",Some(arch.into()),"observed"),("modelArchitecture","Model architecture",text(&model["architecture"]),"observed"),("systemMemory","System memory",formatted(&fp["totalRamBytes"],1024.,true),"observed"),("logicalCpus","Logical CPUs",fp["logicalCpuCount"].as_f64().filter(|n|*n>0.).and_then(|_|nlabel(&fp["logicalCpuCount"])),"observed"),("artifactSize","Model file size",formatted(&model["gguf"]["sizeBytes"],1000.,true),"observed"),("systemGpu","Graphics card",primary.and_then(|p|text(&p["name"])),"observed"),("systemGpuMemory","Graphics memory",formatted(&fp["maxVramBytes"],1024.,false),"observed"),("systemGpuDriver","Graphics driver",primary.and_then(|p|text(&p["driverVersion"])),"observed"),("backend","Backend",backend,"observed"),("devices","GPU device",devices,"observed"),("deviceMemory","Device memory",device_memory,"observed"),("layersOffloaded","Layers offloaded",layers,"observed"),("contextSize","Loaded context",context,"observed"),("memoryHeadroom","Estimated memory needed",required,"estimate")].into_iter().map(|(id,label,value,kind)|json!({"id":id,"label":label,"value":value.filter(|s|!crate::trim_ecma(s).is_empty()),"kind":kind})).collect::<Vec<_>>();
    let runnable = model["architecture"].as_str().is_none_or(|a| {
        crate::local_ai::engine_architectures::engine_runs(a)
    });
    json!({"modelId":id,"verdict":if runnable{"runnable"}else{"blocked"},"blockedReason":if runnable{Value::Null}else{json!(format!("Codevalanche's built-in local engine (llama.cpp {}) can't run {} yet. It unlocks automatically in a future Codevalanche update — no external app is needed.",crate::local_ai::engine_architectures::ENGINE_BUILD,model["label"].as_str().unwrap()))},"facts":facts,"hardwareVerdict":hardware["verdict"],"hardwareReason":hardware["reason"]})
}
