use super::*;

#[test]
fn pdf_tool_result_preserves_the_read_and_the_follow_up() {
    let read = json!({
        "model": "m", "max_tokens": 64,
        "messages": [
            {"role":"user", "content":"Read sample.pdf"},
            {"role":"assistant", "content":[
                {"type":"tool_use", "name":"Read", "id":"read_pdf", "input":{"file_path":"sample.pdf"}}
            ]},
            {"role":"user", "content":[
                {"type":"tool_result", "tool_use_id":"read_pdf", "content":[
                    {"type":"text", "text":"File opened."},
                    {"type":"document", "source":{
                        "type":"base64", "media_type":"application/pdf", "data":"JVBERi0="
                    }},
                    {"type":"text", "text":"End of result."}
                ]}
            ]}
        ]
    });
    let follow_up = json!({"role":"user", "content":"Just say hello."});
    let mut resumed = read.clone();
    resumed["messages"].as_array_mut().unwrap().push(follow_up.clone());
    for vision in [false, true] {
        let replay = translate_messages_request_with_vision(&resumed, vision).expect("resume after Read");
        let messages = replay["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[1]["tool_calls"][0]["id"], "read_pdf");
        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["tool_call_id"], "read_pdf");
        let result = messages[2]["content"].as_str().unwrap();
        assert!(result.starts_with("File opened.\n[PDF content unavailable"));
        assert!(result.ends_with("]\nEnd of result."));
        assert!(!replay.to_string().contains("JVBERi0="));
        assert_eq!(messages[3], follow_up);
        let first = translate_messages_request_with_vision(&read, vision).expect("original Read");
        assert_eq!(first["messages"].as_array().unwrap().as_slice(), &messages[..3]);
    }
}

#[test]
fn pdf_tool_result_keeps_other_document_refusals() {
    let pdf = json!({"type":"document", "source":{
        "type":"base64", "media_type":"application/pdf", "data":"JVBERi0="
    }});
    let mut body = json!({"model":"m", "messages":[{"role":"user", "content":[pdf.clone()]}]});
    assert!(translate_messages_request(&body).unwrap_err().contains("unsupported document"));
    body["messages"][0]["content"] = json!([{"type":"tool_result", "tool_use_id":"read_pdf",
        "content":[pdf.clone()]}]);
    body["system"] = json!([pdf]);
    assert!(translate_messages_request(&body).unwrap_err().contains("document content block in system"));
    body.as_object_mut().unwrap().remove("system");
    body["messages"][0]["role"] = json!("assistant");
    assert!(translate_messages_request(&body).unwrap_err().contains("document content block in tool_result"));
    body["messages"][0]["role"] = json!("user");
    for source in [
        json!({"type":"base64", "media_type":"application/octet-stream", "data":"JVBERi0="}),
        json!({"type":"base64", "media_type":"application/pdf", "data":""}),
        json!({"type":"text", "media_type":"application/pdf", "data":"JVBERi0="}),
    ] {
        body["messages"][0]["content"][0]["content"][0]["source"] = source;
        let error = translate_messages_request_with_vision(&body, true).unwrap_err();
        assert!(error.contains("unsupported document"));
    }
}
