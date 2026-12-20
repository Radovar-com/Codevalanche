use crate::{policy, Result, Utf16String};
use serde_json::{json, value::RawValue, Value};
use std::collections::HashMap;
type Fields = HashMap<String, Box<RawValue>>;
pub(crate) struct Message {
    pub value: Value,
    pub dialog: Option<Utf16String>,
    pub log: Option<Utf16String>,
}
fn field(fields: &Fields, key: &str) -> Value {
    fields
        .get(key)
        .and_then(|v| serde_json::from_str(v.get()).ok())
        .unwrap_or(Value::Null)
}
fn raw_text(fields: &Fields, key: &str) -> Option<Utf16String> {
    fields
        .get(key)
        .and_then(|r| Utf16String::from_json(r.get()))
}
fn encoded(raw: &RawValue) -> Result<Value> {
    if let Some(s) = Utf16String::from_json(raw.get()) {
        return Ok(json!(policy::encode_utf16(&s)));
    }
    match raw.get().as_bytes().first() {
        Some(b'[') => {
            let a: Vec<Box<RawValue>> = serde_json::from_str(raw.get())?;
            Ok(Value::Array(
                a.iter().map(|v| encoded(v)).collect::<Result<Vec<_>>>()?,
            ))
        }
        Some(b'{') => {
            let fields: Fields = serde_json::from_str(raw.get())?;
            let mut v = json!({});
            for (k, value) in fields {
                v[k] = encoded(&value)?
            }
            Ok(v)
        }
        _ => Ok(serde_json::from_str(raw.get())?),
    }
}
/// Protocol metadata is decoded before page-controlled text. Events that the
/// owner does not consume never deserialize their arbitrary title/URL payload.
/// Console arguments stay injectively encoded until the UTF16 diagnostic path.
fn frame_tree(raw: &RawValue) -> Result<Value> {
    let tree: Fields = serde_json::from_str(raw.get())?;
    let frame: Fields = tree
        .get("frame")
        .map(|r| serde_json::from_str(r.get()))
        .transpose()?
        .unwrap_or_default();
    let mut out = json!({"frame":{"id":field(&frame,"id"),"loaderId":field(&frame,"loaderId")}});
    if frame.contains_key("parentId") {
        out["frame"]["parentId"] = field(&frame, "parentId")
    }
    if let Some(children) = tree.get("childFrames") {
        let children: Vec<Box<RawValue>> = serde_json::from_str(children.get())?;
        out["childFrames"] = Value::Array(
            children
                .iter()
                .map(|r| frame_tree(r))
                .collect::<Result<Vec<_>>>()?,
        );
    }
    Ok(out)
}
fn response(fields: &Fields) -> Result<Option<Value>> {
    let Some(raw) = fields.get("result") else {
        return Ok(None);
    };
    let result: Fields = serde_json::from_str(raw.get())?;
    if let Some(details) = result.get("exceptionDetails") {
        let details: Fields = serde_json::from_str(details.get())?;
        let exception: Fields = details
            .get("exception")
            .map(|r| serde_json::from_str(r.get()))
            .transpose()?
            .unwrap_or_default();
        // Only internal engine prose is projected here. Page data returned by
        // successful evaluations continues through its lossless APIs.
        let description = raw_text(&exception, "description")
            .or_else(|| raw_text(&exception, "value"))
            .or_else(|| raw_text(&details, "text"))
            .map(|s| s.to_url_input())
            .unwrap_or_default();
        return Ok(Some(
            json!({"id":field(fields,"id"),"sessionId":field(fields,"sessionId"),"result":{"result":{},"exceptionDetails":{"exception":{"description":description}}}}),
        ));
    }
    let mut sanitized = None;
    if let Some(entries) = result.get("entries") {
        let entries: Vec<Box<RawValue>> = serde_json::from_str(entries.get())?;
        let mut kept = vec![];
        for entry in entries {
            let entry: Fields = serde_json::from_str(entry.get())?;
            kept.push(json!({"id":field(&entry,"id"),"url":field(&entry,"url")}));
        }
        sanitized = Some(json!({"currentIndex":field(&result,"currentIndex"),"entries":kept}));
    } else if let Some(tree) = result.get("frameTree") {
        sanitized = Some(json!({"frameTree":frame_tree(tree)?}));
    } else if let Some(node) = result.get("node") {
        let node: Fields = serde_json::from_str(node.get())?;
        sanitized = Some(
            json!({"node":{"nodeName":field(&node,"nodeName"),"nodeId":field(&node,"nodeId"),"backendNodeId":field(&node,"backendNodeId"),"frameId":field(&node,"frameId")}}),
        );
    } else if let Some(object) = result.get("object") {
        let remote: Fields = serde_json::from_str(object.get())?;
        if remote.contains_key("objectId") {
            sanitized = Some(
                json!({"object":{"objectId":field(&remote,"objectId"),"type":field(&remote,"type"),"subtype":field(&remote,"subtype")}}),
            );
        }
    } else if let Some(inner) = result.get("result") {
        if inner.get().starts_with('[') {
            let properties: Vec<Box<RawValue>> = serde_json::from_str(inner.get())?;
            let mut kept = vec![];
            for property in properties {
                let property: Fields = serde_json::from_str(property.get())?;
                let name = field(&property, "name");
                if !name.is_string() {
                    continue;
                }
                let value: Fields = property
                    .get("value")
                    .map(|v| serde_json::from_str(v.get()))
                    .transpose()?
                    .unwrap_or_default();
                kept.push(json!({"name":name,"value":{"objectId":field(&value,"objectId"),"value":field(&value,"value"),"type":field(&value,"type")}}));
            }
            sanitized = Some(json!({"result":kept}));
        } else if inner.get().starts_with('{') {
            let remote: Fields = serde_json::from_str(inner.get())?;
            if remote.contains_key("objectId") {
                let mut value = json!({"result":{"objectId":field(&remote,"objectId"),"type":field(&remote,"type"),"subtype":field(&remote,"subtype")}});
                if result.contains_key("exceptionDetails") {
                    value["exceptionDetails"] = json!({})
                }
                sanitized = Some(value)
            }
        }
    }
    Ok(sanitized.map(|result|json!({"id":field(fields,"id"),"sessionId":field(fields,"sessionId"),"result":result})))
}
pub(crate) fn decode(bytes: &[u8]) -> Result<Message> {
    let fields: Fields = serde_json::from_slice(bytes)?;
    if !fields.contains_key("method") {
        if let Some(value) = response(&fields)? {
            return Ok(Message {
                value,
                dialog: None,
                log: None,
            });
        }
    }
    let method = field(&fields, "method");
    let method_name = method.as_str().unwrap_or("");
    let mut base = json!({"method":method,"sessionId":field(&fields,"sessionId")});
    let known = matches!(
        method_name,
        "Page.frameStoppedLoading"
            | "Page.domContentEventFired"
            | "Page.loadEventFired"
            | "Page.frameStartedNavigating"
            | "Page.frameNavigated"
            | "Page.navigatedWithinDocument"
            | "Page.lifecycleEvent"
            | "Page.windowOpen"
            | "Target.attachedToTarget"
            | "Target.detachedFromTarget"
            | "Fetch.requestPaused"
            | "Page.javascriptDialogOpening"
            | "Runtime.consoleAPICalled"
            | "Log.entryAdded"
            | "Network.responseReceived"
            | "Network.requestWillBeSent"
            | "Network.loadingFinished"
            | "Network.loadingFailed"
            | "Browser.downloadWillBegin"
            | "Browser.downloadProgress"
            | "Input.dragIntercepted"
    );
    if !method_name.is_empty() && !known {
        return Ok(Message {
            value: base,
            dialog: None,
            log: None,
        });
    }
    if method_name == "Runtime.consoleAPICalled" {
        if let Some(params) = fields.get("params") {
            base["params"] = encoded(params)?;
        }
        return Ok(Message {
            value: base,
            dialog: None,
            log: None,
        });
    }
    if matches!(
        method_name,
        "Page.javascriptDialogOpening" | "Log.entryAdded" | "Target.attachedToTarget"
    ) {
        let params: Fields = fields
            .get("params")
            .map(|r| serde_json::from_str(r.get()))
            .transpose()?
            .unwrap_or_default();
        if method_name == "Page.javascriptDialogOpening" {
            base["params"] = json!({"type":field(&params,"type")});
            return Ok(Message {
                value: base,
                dialog: raw_text(&params, "message"),
                log: None,
            });
        }
        if method_name == "Log.entryAdded" {
            let entry: Fields = params
                .get("entry")
                .map(|r| serde_json::from_str(r.get()))
                .transpose()?
                .unwrap_or_default();
            base["params"] = json!({"entry":{"level":field(&entry,"level")}});
            return Ok(Message {
                value: base,
                dialog: None,
                log: raw_text(&entry, "text"),
            });
        }
        let info: Fields = params
            .get("targetInfo")
            .map(|r| serde_json::from_str(r.get()))
            .transpose()?
            .unwrap_or_default();
        base["params"] = json!({"sessionId":field(&params,"sessionId"),"waitingForDebugger":field(&params,"waitingForDebugger"),"targetInfo":{"targetId":field(&info,"targetId"),"type":field(&info,"type"),"url":field(&info,"url"),"openerId":field(&info,"openerId")}});
        return Ok(Message {
            value: base,
            dialog: None,
            log: None,
        });
    }
    Ok(Message {
        value: serde_json::from_slice(bytes)?,
        dialog: None,
        log: None,
    })
}
