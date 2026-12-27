//! Service-owned ordered subtrees. These are HTTP read projections, not
//! replacements for the SDK, installation or action data structures.
use crate::android::contracts::{Status, ERROR_CODES};
use serde_json::{json, Value};

fn object(fields: Value) -> Value {
    let keys: Vec<_> = fields.as_object().unwrap().keys().collect();
    json!({"type":"object", "properties":fields, "required":keys})
}
fn list(item: Value) -> Value {
    json!({"type":"array","items":item})
}

pub(super) fn status() -> Value {
    let text = json!({"type":"string"});
    let count = json!({"type":"integer"});
    let flag = json!({"type":"boolean"});
    let phases = [
        Status::idle(),
        Status::starting(""),
        Status::running("", "", ""),
        Status::error("boot"),
        Status::installing("download", 0, 0),
    ];
    let mut schema = object(json!({
        "phase":{"enum":phases.iter().map(Status::phase).collect::<Vec<_>>()},
        "agentUsing":flag, "agentSeq":count, "mobileProject":flag
    }));
    let properties = schema["properties"].as_object_mut().unwrap();
    properties.insert("sdkRoot".into(), text.clone());
    properties.insert("images".into(), list(object(json!({"id":text,"api":{"type":"number"},"abi":text}))));
    properties.insert("error".into(), json!({"enum":ERROR_CODES}));
    properties.insert("step".into(), json!({"enum":["device","download","verify","extract"]}));
    properties.insert("downloaded".into(), count.clone());
    properties.insert("total".into(), count);
    properties.insert("device".into(), text.clone());
    properties.insert("imageId".into(), text);
    schema
}

pub(super) fn plan() -> Value {
    let text = json!({"type":"string"});
    let size = json!({"type":"integer"});
    let package = object(json!({
        "id":text,"name":text,"bytes":size,"url":text,"algorithm":{"enum":["sha1","sha256"]},
        "sha":text,"licence":text,"licenceId":text,"packageXml":text
    }));
    let licence = object(json!({"hash":text,"text":text,"id":text}));
    let mut schema = object(json!({
        "id":text,"root":text,"packages":list(package),"licences":list(licence),
        "downloadBytes":size,"requiredBytes":size
    }));
    // Optional on older installation plans.
    schema["properties"]["availableBytes"] = size.clone();
    schema["properties"]["java"] = object(json!({
        "available":{"type":"boolean"},"version":{"anyOf":[size,{"type":"null"}]},"minimumVersion":size
    }));
    schema
}

pub(super) fn result() -> Value {
    // The portable frame is the only result data the pane consumes.
    // Other actions may return unrelated acknowledgements or log data.
    let mut schema = object(json!({}));
    schema["properties"]["dataBase64"] = json!({"type":"string"});
    schema
}
