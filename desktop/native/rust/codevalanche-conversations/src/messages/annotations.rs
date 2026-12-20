use super::*;
pub(super) fn read_lead<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<JsString>, D::Error> {
    let raw = Box::<serde_json::value::RawValue>::deserialize(d)?;
    if raw.get().starts_with('"') {
        serde_json::from_str(raw.get())
            .map(Some)
            .map_err(serde::de::Error::custom)
    } else {
        Ok(None)
    }
}
pub(super) fn carry(winner: &mut Message, loser: &Message) {
    if winner
        .extra
        .get("steerSegments")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return;
    }
    let Some(raw) = loser
        .extra
        .get("steerSegments")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    else {
        return;
    };
    let lead = loser
        .steer_segment_lead
        .clone()
        .or_else(|| {
            loser
                .extra
                .get("steerSegmentLead")
                .and_then(Value::as_str)
                .map(JsString::from)
        })
        .unwrap_or_default();
    let mut streamed = lead.clone();
    streamed.push(&loser.body);
    let mut marks = Vec::<(String, usize)>::new();
    let mut seen = BTreeSet::new();
    let mut previous = 0;
    for mark in raw {
        let raw_id = trim_js_str(mark["steerMessageId"].as_str().unwrap_or(""));
        let id = raw_id.strip_prefix("message:").unwrap_or(raw_id);
        let Some(at) = mark["at"].as_u64().and_then(|n| usize::try_from(n).ok()) else {
            continue;
        };
        if !id.starts_with("desktop-run-steer:")
            || seen.contains(id)
            || at < previous
            || at > streamed.len()
        {
            continue;
        }
        seen.insert(id.to_string());
        previous = at;
        marks.push((id.into(), at));
    }
    let Some(through) = marks.last().map(|m| m.1) else {
        return;
    };
    let prefix = streamed.slice(0, through);
    let mut carried_lead = None;
    let carried = if lead.is_empty() && winner.body.units().starts_with(prefix.units()) {
        true
    } else if lead.is_empty() {
        let shift = prefix.len() - prefix.trim_start().len();
        if shift > 0
            && winner
                .body
                .units()
                .starts_with(prefix.slice(shift, prefix.len()).units())
        {
            for (_, at) in &mut marks {
                *at = at.saturating_sub(shift);
            }
            true
        } else {
            false
        }
    } else {
        false
    };
    if !carried {
        let tail = streamed.trim_end();
        let final_text = winner.body.trim();
        if final_text.is_empty()
            || !tail.units().ends_with(final_text.units())
            || tail.len() - final_text.len() < through
        {
            return;
        }
        carried_lead = Some(prefix);
    }
    winner.extra.insert(
        "steerSegments".into(),
        Value::Array(
            marks
                .into_iter()
                .map(|(id, at)| serde_json::json!({"steerMessageId":id,"at":at}))
                .collect(),
        ),
    );
    if let Some(lead) = carried_lead.filter(|s| !s.is_empty()) {
        if let Ok(text) = String::from_utf16(lead.units()) {
            winner
                .extra
                .insert("steerSegmentLead".into(), Value::String(text));
        }
        winner.steer_segment_lead = Some(lead);
    }
}
