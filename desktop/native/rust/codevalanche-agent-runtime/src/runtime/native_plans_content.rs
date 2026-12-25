//! Wire content for already materialized attachments. Attachment authorization
//! and provider policy remain in the native plan.
use super::{fail, AgentResult, NativeAttachment};
use base64::Engine;
use serde_json::{json, Value};

fn quote_path(path: &str) -> String {
    if path.chars().any(char::is_whitespace) {
        format!("\"{path}\"")
    } else {
        path.into()
    }
}
pub fn codex_input(prompt: &str, answer: Option<&str>, attachments: &[NativeAttachment]) -> Value {
    if let Some(answer) = answer {
        return json!([{"type":"text","text":answer,"text_elements":[]}]);
    }
    let references = attachments
        .iter()
        .filter(|a| a.kind != "image")
        .map(|a| quote_path(&a.workspace_relative_path))
        .collect::<Vec<_>>()
        .join(" ");
    let text = [prompt, &references]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut items = Vec::with_capacity(attachments.len() + 1);
    if !text.is_empty() {
        let mut input = json!({"type":"text","text":null,"text_elements":[]});
        input["text"] = Value::String(text);
        items.push(input)
    }
    for a in attachments {
        if a.kind == super::paths::HISTORICAL_IMAGE_PATH {
            continue; // Already present in the text, without a native image or mention.
        }
        items.push(if a.kind == "image" {
            json!({"type":"localImage","path":a.absolute_path})
        } else {
            json!({"type":"mention","name":a.file_name,"path":a.absolute_path})
        });
    }
    Value::Array(items)
}
pub fn claude_content(prompt: &str, attachments: &[NativeAttachment]) -> AgentResult<Value> {
    if attachments.is_empty() {
        return Ok(json!(prompt));
    }
    claude_blocks(prompt, attachments, 24 * 1024 * 1024)
}

fn claude_blocks(
    prompt: &str,
    attachments: &[NativeAttachment],
    mut remaining: usize,
) -> AgentResult<Value> {
    let mut images = vec![];
    let mut mentions = vec![];
    for a in attachments {
        if a.kind == "image"
            && ["image/png", "image/jpeg", "image/webp"]
                .contains(&a.mime_type.trim().to_lowercase().as_str())
        {
            let bytes = a
                .bytes
                .as_ref()
                .ok_or_else(|| fail("claude_attachment_bytes_unavailable"))?;
            // Padded Base64 emits four bytes for each group of up to three.
            // Check before allocating, including the final incomplete group.
            if bytes.len() <= (remaining / 4) * 3 {
                let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                remaining -= data.len();
                let mut image = json!({"type":"image","source":{"type":"base64","media_type":a.mime_type,"data":null}});
                image["source"]["data"] = Value::String(data);
                images.push(image);
                continue;
            }
        }
        // Claude expands @ references before the request reaches the model.
        let path = quote_path(&a.workspace_relative_path);
        mentions.push(if a.kind == super::paths::IMAGE_AS_FILE || a.kind == super::paths::HISTORICAL_IMAGE_PATH {
            path
        } else {
            format!("@{path}")
        });
    }
    let mentions = mentions.join(" ");
    let text = [
        if prompt.trim().is_empty() { "" } else { prompt },
        &mentions,
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");
    if images.is_empty() {
        Ok(Value::String(text))
    } else {
        if !text.is_empty() {
            let mut input = json!({"type":"text","text":null});
            input["text"] = Value::String(text);
            images.insert(0, input)
        }
        Ok(Value::Array(images))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn picture(name: &str, bytes: &[u8]) -> NativeAttachment {
        NativeAttachment {
            kind: "image".into(),
            file_name: name.into(),
            absolute_path: name.into(),
            workspace_relative_path: name.into(),
            mime_type: "image/png".into(),
            bytes: Some(bytes.to_vec()),
        }
    }

    #[test]
    fn claude_keeps_picture_files_out_of_mentions() {
        let mut note = picture("note.txt", b"note");
        note.kind = "document".into();
        note.mime_type = "text/plain".into();
        note.bytes = None;
        let mut files = super::super::paths::as_files(vec![picture("one.png", b"a"), picture("two files.png", b"b"), note]);
        let prompt = super::super::paths::with_picture_note("Check".into(), &files);
        let text = format!("{prompt}\n\none.png \"two files.png\" @note.txt");
        assert!(prompt.contains("cannot see pictures"));
        assert_eq!(claude_content(&prompt, &files).unwrap(), json!(text));
        files.push(picture("live.png", b"abc"));
        let mixed = claude_content(&prompt, &files).unwrap();
        assert_eq!(mixed[0]["text"], text);
        assert_eq!(mixed[1]["source"]["data"], "YWJj");
        assert_eq!(mixed.as_array().unwrap().len(), 2);
    }

    #[test]
    fn padded_image_budget_preserves_exact_fit_and_skips_oversize_before_small_file() {
        let files = [
            picture("one.png", b"foo"),
            picture("too big.png", b"abcd"),
            picture("last.png", b"!"),
        ];
        let parts = claude_blocks("check", &files, 8).unwrap();
        assert_eq!(
            parts,
            json!([
                {"type":"text","text":"check\n\n@\"too big.png\""},
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"Zm9v"}},
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"IQ=="}}
            ])
        );
        assert_eq!(
            claude_blocks("", &files[..1], 3).unwrap(),
            json!("@one.png")
        );
        let mut missing = picture("lost.png", b"");
        missing.bytes = None;
        assert!(claude_blocks("check", &[missing], 0).is_err());
    }
}
