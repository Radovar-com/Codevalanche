use super::*;
/// A zod string's `.min`/`.max`: zod 4 counts code points, not UTF-16 units.
fn text(v: &Value, min: usize, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| (min..=max).contains(&s.chars().count()))
}
fn hex(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn integer(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= 9007199254740991.0 && n.fract() == 0.0)
        .map(|n| n as u64)
}
pub(super) fn extra(m: &mut Message) -> Result<()> {
    if m.steer_segment_lead.is_none() {
        m.steer_segment_lead = m
            .extra
            .get("steerSegmentLead")
            .and_then(Value::as_str)
            .map(JsString::from);
    }
    if let Some(lead) = &m.steer_segment_lead {
        if let Ok(text) = String::from_utf16(lead.units()) {
            m.extra
                .insert("steerSegmentLead".into(), Value::String(text));
        } else {
            m.extra.remove("steerSegmentLead");
        }
    }
    if m.extra
        .get("hasRuntimeGeneratedNormalSuccessReceipt")
        .is_some_and(|v| !v.is_boolean())
    {
        return Err(fail("conversation_message_invalid"));
    }
    if let Some(p) = m.extra.get("runtimeProvenance") {
        let object = p
            .as_object()
            .ok_or_else(|| fail("conversation_message_provenance_invalid"))?;
        if object.keys().any(|k| {
            ![
                "v",
                "kind",
                "runId",
                "role",
                "projectionCompleted",
                "nativeSettlement",
            ]
            .contains(&k.as_str())
        }) || !text(&p["runId"], 1, 160)
            || object.get("projectionCompleted").is_some_and(|v| v != true)
        {
            return Err(fail("conversation_message_provenance_invalid"));
        }
        if let Some(s) = object.get("nativeSettlement") {
            let object = s
                .as_object()
                .ok_or_else(|| fail("conversation_message_provenance_invalid"))?;
            if object.len() != 3
                || object.keys().any(|k| {
                    !["binding", "terminalSequence", "terminalEventSha256"].contains(&k.as_str())
                })
                || integer(&s["terminalSequence"]).is_none_or(|n| n == 0 || n > 9007199254740991)
                || !hex(&s["terminalEventSha256"])
            {
                return Err(fail("conversation_message_provenance_invalid"));
            }
            binding(&s["binding"])?;
        }
        let mut normalized = Map::new();
        for key in [
            "v",
            "kind",
            "runId",
            "role",
            "projectionCompleted",
            "nativeSettlement",
        ] {
            if let Some(value) = p.get(key) {
                let value = if key == "nativeSettlement" {
                    let mut b = Map::new();
                    for key in [
                        "generation",
                        "operationId",
                        "journalLogId",
                        "runId",
                        "tenantId",
                        "userId",
                        "workspaceId",
                        "conversationId",
                        "origin",
                        "admissionRequestId",
                        "requestSha256",
                    ] {
                        b.insert(key.into(), value["binding"][key].clone());
                    }
                    serde_json::json!({"binding":b,"terminalSequence":integer(&value["terminalSequence"]).unwrap(),"terminalEventSha256":value["terminalEventSha256"]})
                } else {
                    value.clone()
                };
                normalized.insert(key.into(), value);
            }
        }
        m.extra
            .insert("runtimeProvenance".into(), Value::Object(normalized));
    }
    if let Some(attachments) = m.extra.get_mut("attachments") {
        let list = attachments
            .as_array_mut()
            .filter(|a| a.len() <= 12)
            .ok_or_else(|| fail("conversation_message_attachment_invalid"))?;
        for attachment in list {
            let raw = attachment
                .as_object()
                .ok_or_else(|| fail("conversation_message_attachment_invalid"))?;
            for (k, min, max) in [("id", 1, 160), ("fileName", 1, 240), ("mimeType", 1, 160)] {
                if !text(&attachment[k], min, max) {
                    return Err(fail("conversation_message_attachment_invalid"));
                }
            }
            if !matches!(attachment["kind"].as_str(), Some("image" | "document"))
                || integer(&attachment["sizeBytes"]).is_none_or(|n| n > 9007199254740991)
            {
                return Err(fail("conversation_message_attachment_invalid"));
            }
            for (k, max) in [("batchId", 96), ("sourcePath", 1024)] {
                if raw.get(k).is_some_and(|v| !text(v, 1, max)) {
                    return Err(fail("conversation_message_attachment_invalid"));
                }
            }
            if raw
                .get("origin")
                .is_some_and(|v| !matches!(v.as_str(), Some("user" | "agent")))
                || raw.get("generatedImageId").is_some_and(|v| !hex(v))
            {
                return Err(fail("conversation_message_attachment_invalid"));
            }
            let mut normalized = Map::new();
            for k in [
                "id",
                "batchId",
                "fileName",
                "mimeType",
                "sizeBytes",
                "kind",
                "origin",
                "sourcePath",
                "generatedImageId",
            ] {
                if let Some(v) = raw.get(k) {
                    normalized.insert(
                        k.into(),
                        if k == "sizeBytes" {
                            serde_json::json!(integer(v).unwrap())
                        } else {
                            v.clone()
                        },
                    );
                }
            }
            *attachment = Value::Object(normalized);
        }
    }
    if m.extra.get("steerSegments").is_some_and(|v| {
        v.as_array().is_none_or(|a| {
            a.len() > 200
                || a.iter().any(|mark| {
                    mark.as_object().is_none_or(|o| {
                        o.len() != 2 || o.keys().any(|k| k != "steerMessageId" && k != "at")
                    }) || !text(&mark["steerMessageId"], 1, 400)
                        || integer(&mark["at"]).is_none()
                })
        })
    }) {
        m.extra.remove("steerSegments");
    }
    if let Some(Value::Array(marks)) = m.extra.get_mut("steerSegments") {
        for mark in marks {
            let at = integer(&mark["at"]).unwrap();
            *mark = serde_json::json!({"steerMessageId":mark["steerMessageId"],"at":at});
        }
    }
    let raw = std::mem::take(&mut m.extra);
    for k in [
        "hasRuntimeGeneratedNormalSuccessReceipt",
        "runtimeProvenance",
        "attachments",
        "statusLabel",
        "steerSegments",
        "steerSegmentLead",
        "promptOrigin",
        "promptBodyKind",
        "queueRowId",
        "status",
    ] {
        if let Some(v) = raw.get(k) {
            m.extra.insert(k.into(), v.clone());
        }
    }
    Ok(())
}
fn binding(v: &Value) -> Result<()> {
    let o = v
        .as_object()
        .ok_or_else(|| fail("conversation_message_provenance_invalid"))?;
    const KEYS: &[&str] = &[
        "generation",
        "operationId",
        "journalLogId",
        "runId",
        "tenantId",
        "userId",
        "workspaceId",
        "conversationId",
        "origin",
        "admissionRequestId",
        "requestSha256",
    ];
    if o.len() != KEYS.len()
        || o.keys().any(|k| !KEYS.contains(&k.as_str()))
        || v["generation"]
            .as_str()
            .is_none_or(|s| uuid::Uuid::parse_str(s).is_err())
        || !hex(&v["requestSha256"])
        || !matches!(
            v["origin"].as_str(),
            Some(
                "studio"
                    | "mobile"
                    | "automation"
                    | "queue"
                    | "quota_resume"
                    | "approval"
                    | "question"
                    | "peer"
                    | "terminal"
                    | "projection_repair"
            )
        )
    {
        return Err(fail("conversation_message_provenance_invalid"));
    }
    for k in [
        "operationId",
        "journalLogId",
        "runId",
        "tenantId",
        "userId",
        "workspaceId",
        "conversationId",
        "admissionRequestId",
    ] {
        if !text(&v[k], 1, 256)
            || v[k]
                .as_str()
                .is_some_and(|s| s.trim() != s || s.chars().any(|c| c < ' ' || c == '\u{7f}'))
        {
            return Err(fail("conversation_message_provenance_invalid"));
        }
    }
    Ok(())
}
