use super::*;
use base64::{
    engine::{
        general_purpose::{GeneralPurpose, GeneralPurposeConfig},
        DecodePaddingMode,
    },
    Engine,
};
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub(crate) fn strip_prefix(model: &str) -> &str {
    let model = model.trim();
    if model
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("gemini:"))
    {
        &model[7..]
    } else {
        model
    }
}
pub fn thinking_config(model: &str, effort: Option<&str>) -> Result<Value, GeminiError> {
    let Some(effort) = effort.filter(|e| !e.is_empty()) else {
        return Ok(Value::Null);
    };
    if !["low", "medium", "high", "extra_high"].contains(&effort) {
        return Err(GeminiError::new(
            "text_model_invocation_invalid",
            format!("gemini_reasoning_effort_unsupported:{effort}"),
        ));
    }
    let model = strip_prefix(model).trim().to_lowercase();
    if model.starts_with("gemini-3.") || model.starts_with("gemini-3-") {
        Ok(json!({"thinkingLevel":match effort{"low"=>"LOW","medium"=>"MEDIUM",_=>"HIGH"}}))
    } else {
        Ok(
            json!({"thinkingBudget":match effort{"low"=>1024,"medium"=>-1,"high"=>8192,_=>if model.contains("pro"){32768}else{24576}}}),
        )
    }
}
fn messages(prompt: &Value) -> bool {
    prompt.as_array().is_some_and(|a| {
        a.iter().all(|v| {
            v["content"].is_string()
                && (["system", "user", "assistant"].contains(&string(&v["role"]))
                    || v["role"] == "tool" && v["toolName"].is_string())
        })
    })
}
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn base64(s: &str) -> String {
    let s = s.trim();
    let s = if s.starts_with("data:") {
        s.split_once(',').map(|(_, s)| s).unwrap_or(s)
    } else {
        s
    };
    s.chars().filter(|c| !c.is_whitespace()).collect()
}
fn decode_document(value: &str) -> Vec<u8> {
    // Buffer.from(...,"base64") accepts unpadded/base64url input and ignores
    // non-alphabet characters; retain that existing document-text behavior.
    let mut value = value
        .split('=')
        .next()
        .unwrap_or("")
        .chars()
        .filter_map(|c| {
            if c.is_ascii_alphanumeric() || "+/".contains(c) {
                Some(c)
            } else if c == '-' {
                Some('+')
            } else if c == '_' {
                Some('/')
            } else {
                None
            }
        })
        .collect::<String>();
    if value.len() % 4 == 1 {
        value.pop();
    }
    GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::Indifferent),
    )
    .decode(value)
    .unwrap_or_default()
}
pub fn build_text_request(o: &Value) -> Result<Value, GeminiError> {
    let model = string(&o["modelId"]);
    let bare = strip_prefix(model);
    if !(model
        .trim()
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("gemini:"))
        || bare.to_lowercase().starts_with("gemini-"))
    {
        return Err(GeminiError::new(
            "text_model_invocation_invalid",
            format!(
                "text_model_provider_mismatch:gemini:{}:{model}",
                model.split(':').next().unwrap_or("unknown")
            ),
        ));
    }
    let prompt = &o["prompt"];
    let mut system = Vec::new();
    if let Some(s) = o["systemInstruction"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        system.push(s.to_owned())
    }
    let contents = if prompt.is_string() {
        prompt.clone()
    } else if messages(prompt) {
        let mut parts = Vec::new();
        for m in prompt.as_array().unwrap() {
            let content = string(&m["content"]);
            match string(&m["role"]){"system"=>{if !content.trim().is_empty(){system.push(content.into())}continue},"assistant"=>return Err(GeminiError::new("text_model_assistant_turn_unsupported","text_model_assistant_turn_unsupported: This provider flattens the prompt into one turn and cannot carry an assistant turn.")),"tool"=>parts.push(json!({"role":"user","parts":[{"text":format!("<tool_result name=\"{}\">\n{content}\n</tool_result>",escape(string(&m["toolName"])))}]})),_=>parts.push(json!({"role":"user","parts":[{"text":if content.is_empty(){"Continue."}else{content}}]}))}
        }
        if parts.is_empty() {
            parts.push(json!({"role":"user","parts":[{"text":"Continue."}]}))
        }
        parts.into()
    } else {
        let a = prompt.as_array().ok_or_else(|| {
            GeminiError::new("text_model_invocation_invalid", "Gemini prompt is invalid.")
        })?;
        let mut parts = Vec::new();
        for p in a {
            if p["type"] == "text" {
                parts.push(json!({"text":p["text"]}))
            } else if p["type"] == "document"
                && [
                    "application/markdown",
                    "application/svg+xml",
                    "image/svg+xml",
                    "text/markdown",
                    "text/plain",
                    "text/x-markdown",
                ]
                .contains(&string(&p["mimeType"]).trim().to_lowercase().as_str())
            {
                let data = base64(string(&p["data"]));
                let decoded = decode_document(&data);
                let decoded = String::from_utf8_lossy(&decoded).replace('\0', "");
                parts.push(json!({"text":format!("Attached document: {} ({})\n\n{decoded}",p["fileName"].as_str().filter(|s|!s.is_empty()).unwrap_or("attachment"),string(&p["mimeType"]))}))
            } else {
                parts.push(json!({"inlineData":{"mimeType":p["mimeType"],"data":base64(string(&p["data"]))}}))
            }
        }
        json!([{"role":"user","parts":parts}])
    };
    let mut config = json!({"responseMimeType":if o["responseFormat"]=="json"{"application/json"}else{"text/plain"},"temperature":o.get("temperature").filter(|v|!v.is_null()).cloned().unwrap_or(json!(0.1))});
    if !system.is_empty() {
        config["systemInstruction"] = system.join("\n\n").into()
    }
    if o["responseFormat"] == "json" && o["jsonSchema"].is_object() {
        config["responseJsonSchema"] = normalize_response_schema(&o["jsonSchema"]["schema"])
    }
    let thinking = thinking_config(model, o["reasoningEffort"].as_str())?;
    if !thinking.is_null() {
        config["thinkingConfig"] = thinking
    }
    if o["maxOutputTokens"].is_number() {
        config["maxOutputTokens"] = o["maxOutputTokens"].clone()
    }
    Ok(json!({"model":bare,"contents":contents,"config":config}))
}
fn content(v: &Value) -> Result<Value, GeminiError> {
    if v["parts"].is_array() {
        return Ok(v.clone());
    }
    if v.is_null() {
        return Err(GeminiError::new(
            "gemini_request_invalid",
            "ContentUnion is required",
        ));
    }
    let parts = if let Some(s) = v.as_str() {
        json!([{"text":s}])
    } else if let Some(a) = v.as_array() {
        a.iter()
            .map(|v| {
                if v.is_string() {
                    json!({"text":v})
                } else {
                    v.clone()
                }
            })
            .collect::<Vec<_>>()
            .into()
    } else {
        json!([v])
    };
    Ok(json!({"role":"user","parts":parts}))
}
fn contents(v: &Value) -> Result<Value, GeminiError> {
    if v.is_null() || v.as_array().is_some_and(|a| a.is_empty()) {
        return Err(GeminiError::new(
            "gemini_request_invalid",
            "contents are required",
        ));
    }
    if let Some(a) = v.as_array() {
        let is_content = a[0]["parts"].is_array();
        if a.iter().any(|v| v["parts"].is_array() != is_content) {
            return Err(GeminiError::new(
                "gemini_request_invalid",
                "Mixing Content and Parts is not supported",
            ));
        }
        if is_content {
            return Ok(v.clone());
        }
        if a.iter()
            .any(|v| v.get("functionCall").is_some() || v.get("functionResponse").is_some())
        {
            return Err(GeminiError::new(
                "gemini_request_invalid",
                "Function parts require a Content with an explicit role.",
            ));
        }
        return Ok(json!([content(v)?]));
    }
    if v.get("functionCall").is_some() || v.get("functionResponse").is_some() {
        return Err(GeminiError::new(
            "gemini_request_invalid",
            "Function parts require a Content with an explicit role.",
        ));
    }
    Ok(json!([content(v)?]))
}
pub(crate) fn wire_request(
    input: &Value,
    count: bool,
    vertex: bool,
) -> Result<(String, Value), GeminiError> {
    let model = string(&input["model"]);
    if model.is_empty() || model.contains("..") || model.contains(['?', '&', '#']) {
        return Err(GeminiError::new(
            "gemini_request_invalid",
            "invalid model parameter",
        ));
    }
    let model = if vertex {
        if ["models/", "publishers/", "projects/"]
            .iter()
            .any(|prefix| model.starts_with(prefix))
        {
            model.into()
        } else if let Some((publisher, name)) = model.split_once('/') {
            format!("publishers/{publisher}/models/{name}")
        } else {
            format!("publishers/google/models/{model}")
        }
    } else if model.starts_with("models/") || model.starts_with("tunedModels/") {
        model.into()
    } else {
        format!("models/{model}")
    };
    let mut body = json!({"contents":contents(&input["contents"])?});
    if !count {
        let config = &input["config"];
        let mut generation = serde_json::Map::new();
        for key in [
            "temperature",
            "topP",
            "topK",
            "candidateCount",
            "maxOutputTokens",
            "stopSequences",
            "responseLogprobs",
            "logprobs",
            "presencePenalty",
            "frequencyPenalty",
            "seed",
            "responseMimeType",
            "responseSchema",
            "responseJsonSchema",
            "responseModalities",
            "mediaResolution",
            "speechConfig",
            "thinkingConfig",
            "imageConfig",
            "enableEnhancedCivicAnswers",
        ] {
            if let Some(v) = config.get(key).filter(|v| !v.is_null()) {
                generation.insert(key.into(), v.clone());
            }
        }
        for key in [
            "routingConfig",
            "modelSelectionConfig",
            "labels",
            "audioTimestamp",
            "modelArmorConfig",
        ] {
            if !vertex && config.get(key).is_some() {
                return Err(GeminiError::new(
                    "gemini_request_invalid",
                    format!("{key} parameter is not supported in Gemini API."),
                ));
            }
        }
        if vertex {
            if config.get("enableEnhancedCivicAnswers").is_some() {
                return Err(GeminiError::new("gemini_request_invalid","enableEnhancedCivicAnswers parameter is not supported in Gemini Enterprise Agent Platform (previously known as Vertex AI)."));
            }
            for (key, target) in [
                ("routingConfig", "routingConfig"),
                ("modelSelectionConfig", "modelConfig"),
                ("audioTimestamp", "audioTimestamp"),
            ] {
                if let Some(value) = config.get(key).filter(|v| !v.is_null()) {
                    generation.insert(target.into(), value.clone());
                }
            }
            for key in ["labels", "modelArmorConfig"] {
                if let Some(value) = config.get(key).filter(|v| !v.is_null()) {
                    body[key] = value.clone();
                }
            }
        }
        if let Some(system) = config.get("systemInstruction").filter(|v| !v.is_null()) {
            body["systemInstruction"] = content(system)?
        }
        for key in [
            "safetySettings",
            "tools",
            "toolConfig",
            "cachedContent",
            "serviceTier",
        ] {
            if let Some(v) = config.get(key).filter(|v| !v.is_null()) {
                body[key] = v.clone();
            }
        }
        body["generationConfig"] = Value::Object(generation);
    }
    Ok((model, body))
}
