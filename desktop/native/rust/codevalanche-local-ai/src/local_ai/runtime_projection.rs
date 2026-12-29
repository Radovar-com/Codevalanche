//! The status view states only the observations the native receipt establishes.
use super::*;
fn positive(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && n > 0. && n.fract() == 0. && n <= 9_007_199_254_740_991.)
}
fn digest(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn shape(v: &Value) -> Option<Value> {
    if !v.is_object() || !positive(&v["contextPerSlot"]) {
        return None;
    }
    Some(
        json!({"contextPerSlot":v["contextPerSlot"],"gpuLayers":if v["gpuLayers"].as_f64().is_some_and(|n|n.is_finite()&&n>=0.&&n.fract()==0.&&n<=9_007_199_254_740_991.){v["gpuLayers"].clone()}else{Value::Null},"kvCacheType":v["kvCacheType"].as_str().filter(|s|["f16","q8_0","q4_0"].contains(s)),"batchSize":if positive(&v["batchSize"]){v["batchSize"].clone()}else{Value::Null}}),
    )
}
/// The one fixed llama-server command (4 Nov 2026) publishes no separate plan,
/// version or observation source; its receipt is read with the launched
/// command as its plan. A stated plan, version or source must still agree.
fn receipt(v: &Value) -> Option<Value> {
    if !v.is_object()
        || v.get("version").is_some_and(|version| *version != 1)
        || !["planId", "artifactSha256", "runtimeDescriptorSha256"]
            .iter()
            .all(|k| digest(&v[*k]))
    {
        return None;
    }
    let accepted = shape(&v["accepted"])?;
    let planned = if v.get("planned").is_some() { shape(&v["planned"])? } else { accepted.clone() };
    let observed = shape(&v["observed"])?;
    if v["observed"].get("source").is_some_and(|source| source != "llama_startup_stderr")
        || observed["contextPerSlot"] != accepted["contextPerSlot"]
        || accepted["contextPerSlot"] != planned["contextPerSlot"]
        || ["gpuLayers", "kvCacheType", "batchSize"]
            .iter()
            .any(|k| !observed[*k].is_null() && observed[*k] != accepted[*k])
    {
        return None;
    }
    let mut accepted_raw = v["accepted"].clone();
    accepted_raw
        .as_object_mut()?
        .extend(accepted.as_object()?.clone());
    let mut observed_raw = v["observed"].clone();
    observed_raw
        .as_object_mut()?
        .extend(observed.as_object()?.clone());
    Some(
        json!({"version":1,"planId":v["planId"],"artifactSha256":v["artifactSha256"],"runtimeDescriptorSha256":v["runtimeDescriptorSha256"],"runtimeVersion":v["runtimeVersion"].as_str().filter(|s|s.encode_utf16().count()<=64),"templateSha256":if digest(&v["templateSha256"]){v["templateSha256"].clone()}else{Value::Null},"planned":planned,"accepted":accepted_raw,"observed":observed_raw,"contextProvenance":if v["contextProvenance"].is_object(){v["contextProvenance"].clone()}else{Value::Null},"spans":v["spans"].as_array().into_iter().flatten().filter(|v|v.is_object()).collect::<Vec<_>>()}),
    )
}
pub fn normalize(v: &Value) -> Value {
    let stopped = || json!({"status":"installed_stopped","tag":null,"modelLoaded":false,"modelReady":false,"activeRequests":0,"generation":0,"startedAt":null,"readyAt":null,"error":null,"recoveryReason":null,"diagnostics":null,"contextWindowTokens":null,"kvCacheType":null,"engineReachable":true,"statusRead":"answered"});
    if !v.is_object() {
        return stopped();
    }
    let status = v["status"]
        .as_str()
        .filter(|s| {
            [
                "starting",
                "ready",
                "busy",
                "stopping",
                "error",
                "recovery_required",
            ]
            .contains(s)
        })
        .unwrap_or("installed_stopped");
    let ready = v["modelReady"] == true;
    let loaded = ready && ["ready", "busy"].contains(&status);
    let receipt = if loaded {
        receipt(&v["executionReceipt"])
    } else {
        None
    };
    let has_receipt = v.get("executionReceipt").is_some_and(|v| !v.is_null());
    let context = receipt
        .as_ref()
        .map(|r| r["observed"]["contextPerSlot"].clone())
        .or_else(|| {
            (!has_receipt && loaded && positive(&v["contextWindowTokens"]))
                .then(|| v["contextWindowTokens"].clone())
        })
        .unwrap_or(Value::Null);
    let error = &v["error"];
    let mut out = json!({"executionReceipt":receipt,"status":status,"tag":v["tag"].as_str(),"modelLoaded":v["modelLoaded"]==true,"modelReady":ready,"contextWindowTokens":context,"kvCacheType":if loaded{v["kvCacheType"].as_str().filter(|s|!s.is_empty())}else{None},"activeRequests":if v["activeRequests"].is_number(){v["activeRequests"].clone()}else{json!(0)},"generation":if v["generation"].is_number(){v["generation"].clone()}else{json!(0)},"startedAt":v["startedAt"].as_str(),"readyAt":v["readyAt"].as_str(),"error":if error.is_object()&&error["code"].is_string()&&error["message"].is_string(){json!({"code":error["code"],"message":error["message"]})}else{Value::Null},"recoveryReason":v["recoveryReason"].as_str(),"diagnostics":if v["diagnostics"].is_object(){v["diagnostics"].clone()}else{Value::Null},"engineReachable":true,"statusRead":"answered"});
    if loaded {
        if positive(&v["modelGeneration"]) {
            out["modelGeneration"] = v["modelGeneration"].clone()
        }
        if v["planInputsCurrent"].is_boolean() {
            out["planInputsCurrent"] = v["planInputsCurrent"].clone()
        }
        if digest(&v["planVersion"]) {
            out["planVersion"] = v["planVersion"].clone()
        }
        if v["telemetry"].is_object() {
            out["telemetry"] = v["telemetry"].clone()
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The receipt engine-control served on the reference system (1.1.57).
    fn published() -> Value {
        json!({"accepted": {"contextPerSlot": 32768, "kvCacheType": "f16"},
            "artifactSha256": "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d",
            "observed": {"contextPerSlot": 32768, "thinkingSwitch": {"supported": true}},
            "planId": "16cfe21f91906e86058147d723ca289bc128d01f53024ff9805988f6d8126b52",
            "runtimeDescriptorSha256": "e63e9d8ee19e35e2420e55a689de76b87e49d0a8b2e8bc8c278b3d4024ef2248",
            "runtimeVersion": "b12977"})
    }
    fn ready(receipt: Value) -> Value {
        normalize(&json!({"status": "ready", "modelReady": true, "modelLoaded": true, "tag": "gemma4:26b-a4b",
            "contextWindowTokens": 32768, "executionReceipt": receipt}))
    }

    #[test]
    fn settings_reads_the_window_of_the_one_fixed_command_s_receipt() {
        let out = ready(published());
        assert_eq!(out["contextWindowTokens"], 32768);
        assert_eq!(out["executionReceipt"]["planned"]["contextPerSlot"], 32768, "the launched command is its plan");
        assert_eq!(out["executionReceipt"]["version"], 1);
        let mut stated = published();
        stated["planned"] = json!({"contextPerSlot": 16384});
        assert!(ready(stated)["executionReceipt"].is_null(), "a stated plan must agree");
        let mut guessed = published();
        guessed["observed"]["source"] = json!("guess");
        assert!(ready(guessed)["executionReceipt"].is_null());
    }

    #[test]
    fn telemetry_passes_through_on_ready_runtime() {
        let out = normalize(&json!({
            "status": "ready",
            "modelReady": true,
            "modelLoaded": true,
            "tag": "qwen4:35b-a3b",
            "contextWindowTokens": 65536,
            "kvCacheType": "q8_0",
            "telemetry": {
                "lastGenTokPerSec": 28.4,
                "kvCacheHitPercent": 99,
                "speedProfile": "balanced",
                "gpuProfile": "desktop-16g",
                "autoTuned": true
            }
        }));
        assert_eq!(out["telemetry"]["lastGenTokPerSec"], json!(28.4));
        assert_eq!(out["telemetry"]["kvCacheHitPercent"], json!(99));
        assert_eq!(out["telemetry"]["autoTuned"], json!(true));
    }

    /// The cache type and the window are facts of a loaded model: an engine still starting has neither.
    #[test]
    fn a_model_that_is_not_loaded_shows_no_window_and_no_cache_type() {
        let state = |status: &str, ready: bool| normalize(&json!({
            "status": status, "tag": "model-a", "modelReady": ready, "contextWindowTokens": 32768, "kvCacheType": "f16",
        }));
        let loaded = state("ready", true);
        assert_eq!((&loaded["contextWindowTokens"], &loaded["kvCacheType"]), (&json!(32768), &json!("f16")));
        for (status, ready) in [("starting", true), ("ready", false)] {
            let out = state(status, ready);
            assert!(out["contextWindowTokens"].is_null() && out["kvCacheType"].is_null(), "{out}");
        }
    }
}
