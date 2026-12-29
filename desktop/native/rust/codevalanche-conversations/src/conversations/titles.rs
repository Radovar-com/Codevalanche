use super::*;
pub fn title_from_prompt(prompt: &str) -> Option<String> {
    let first = prompt
        .lines()
        .map(messages::trim_js_str)
        .find(|s| !s.is_empty())?;
    // Masked before it is cut to a title: half a key has no shape to know it by.
    let first = crate::copies::text(first);
    let cleaned = first
        .trim_start_matches(|c: char| {
            c == '-' || c == '*' || c == '#' || c == '>' || messages::js_whitespace(c)
        })
        .replace('`', "");
    let mut words = cleaned
        .split(messages::js_whitespace)
        .filter(|s| !s.is_empty())
        .take(9)
        .collect::<Vec<_>>()
        .join(" ");
    if words.encode_utf16().count() > 64 {
        let mut units = 0;
        let mut end = 0;
        for (i, ch) in words.char_indices() {
            if units + ch.len_utf16() > 61 {
                break;
            }
            units += ch.len_utf16();
            end = i + ch.len_utf8();
        }
        words = format!("{}...", messages::trim_js_str(&words[..end]));
    }
    let title = words
        .trim_end_matches(['.', ',', ';', ':', '!', '?', '-'])
        .trim_matches(messages::js_whitespace);
    (!title.is_empty()).then(|| title.into())
}
fn retitle(
    ctx: &Context,
    wid: &str,
    cid: &str,
    title: JsString,
    source: &str,
) -> Result<Option<String>> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let title = title.trim().slice(0, 120);
    if title.is_empty() || messages::deletions(&root)?.contains(cid) {
        return Ok(None);
    }
    let replace = |r: &Summary| {
        r.id == cid
            && r.rest["deletedAt"].is_null()
            && r.rest["archived"] != true
            && metadata_null(r, "internalVoiceParentConversationId")
            && (r.rest["titleSource"] == "default"
                || (source == "generated" && r.rest["titleSource"] == "prompt"
                    && !cid.starts_with(RESUME_PREFIX)))
    };
    if !read(&root, wid)?.iter().any(replace) {
        return Ok(None);
    }
    mutate(ctx, wid, |rows, _| {
        if let Some(r) = rows.iter_mut().find(|r| replace(r)) {
            r.title = title;
            r.rest.insert("titleSource".into(), json!(source));
            r.rest.insert("updatedAt".into(), json!(ctx.now()?));
            Ok(Some(serde_json::to_string(r)?))
        } else {
            Ok(None)
        }
    })
}
pub fn auto_title(ctx: &Context, wid: &str, cid: &str, prompt: &str) -> Result<Option<String>> {
    if cid.trim().is_empty() {
        return Ok(None);
    }
    let Some(title) = title_from_prompt(prompt) else {
        return Ok(None);
    };
    retitle(ctx, wid, cid, title.into(), "prompt")
}
pub fn apply_generated_title(
    ctx: &Context,
    wid: &str,
    cid: &str,
    title: &JsString,
) -> Result<Option<String>> {
    retitle(ctx, wid, cid, title.clone(), "generated")
}
pub fn create_internal_voice(
    ctx: &Context,
    wid: &str,
    cid: &str,
    parent: &str,
    model: &str,
) -> Result<String> {
    if !cid.strip_prefix("cwv_").is_some_and(|s| {
        s.len() == 36
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    }) {
        return Err(messages::fail("voice_dialogue_conversation_invalid"));
    }
    mutate(ctx, wid, |rows, _| {
        if let Some(found) = rows.iter().find(|r| r.id == cid) {
            if found.rest["internalVoiceParentConversationId"] != parent
                || found.rest["modelId"] != model
            {
                return Err(messages::fail("voice_dialogue_conversation_conflict"));
            }
            return Ok(serde_json::to_string(found)?);
        }
        if !rows.iter().any(|r| {
            r.id == parent
                && metadata_null(r, "internalVoiceParentConversationId")
                && r.rest["deletedAt"].is_null()
        }) {
            return Err(messages::fail("voice_dialogue_parent_missing"));
        }
        let mut row = build(
            ctx,
            wid,
            cid.into(),
            "Voice dialogue".into(),
            &json!({"titleSource":"user","modelId":model}),
        )?;
        row.rest
            .insert("internalVoiceParentConversationId".into(), json!(parent));
        let raw = serde_json::to_string(&row)?;
        rows.push(row);
        Ok(raw)
    })
}
