//! The capability contract, exported from the Rust match that enforces it.
//!
//! `required_capability` is a `match` on purpose (an incomplete table fails
//! open; an incomplete match does not compile), so its answers are not a list
//! anyone can read. This export ASKS it: for every `HostRequest` branch the
//! derived schema names, it builds an instance from that schema alone, lets
//! Serde -- the real type -- accept it, and records what `required_capability`
//! answers. The capability names, their order and which of them mutate come
//! from `KernelCapability::ALL`, `as_str` and `is_mutating`; the API version
//! from `HOST_API_VERSION`. Nothing here lists a tag or a capability by hand.
//!
//! A branch for which no schema-derived instance is accepted by Serde is a
//! refusal, never a guess.

use super::*;
use codevalanche_host_api::{required_capability, KernelCapability};

pub(super) const ARTIFACT: &str = "lib/generated/contracts/host-api-capabilities/capabilities.json";

/// How the synthesizer fills what the schema leaves open. Tried in order; the
/// first instance Serde accepts as the branch's own tag wins.
#[derive(Clone, Copy)]
struct Fill {
    text: &'static str,
    integer: i64,
    one_item: bool,
}

const FILLS: [Fill; 8] = [
    Fill { text: "", integer: 0, one_item: false },
    Fill { text: "x", integer: 0, one_item: false },
    Fill { text: "", integer: 1, one_item: false },
    Fill { text: "x", integer: 1, one_item: false },
    Fill { text: "", integer: 0, one_item: true },
    Fill { text: "x", integer: 0, one_item: true },
    Fill { text: "", integer: 1, one_item: true },
    Fill { text: "x", integer: 1, one_item: true },
];

fn instance(schema: &Value, defs: &Defs, fill: Fill, depth: usize) -> Result<Value, String> {
    if depth > 64 {
        return Err("the schema recurses past 64 levels".into());
    }
    if schema == &Value::Bool(true) {
        return Ok(Value::Null);
    }
    let schema = resolve(schema, defs);
    if let Some(members) = schema["oneOf"].as_array().or_else(|| schema["anyOf"].as_array()) {
        let first = members.first().ok_or("an empty oneOf")?;
        return instance(first, defs, fill, depth + 1);
    }
    if let Some(value) = schema.get("const") {
        return Ok(value.clone());
    }
    if let Some(first) = schema["enum"].as_array().and_then(|values| values.first()) {
        return Ok(first.clone());
    }
    let mut object = Map::new();
    let mut merged = false;
    for part in schema["allOf"].as_array().into_iter().flatten() {
        match instance(part, defs, fill, depth + 1)? {
            Value::Object(fields) => object.extend(fields),
            other => return Ok(other),
        }
        merged = true;
    }
    match types_of(schema).into_iter().find(|kind| *kind != "null") {
        Some("string") => Ok(json!(fill.text)),
        Some("integer") | Some("number") => {
            let minimum = schema["minimum"].as_i64().unwrap_or(i64::MIN);
            Ok(json!(fill.integer.max(minimum)))
        }
        Some("boolean") => Ok(json!(false)),
        Some("array") => Ok(if fill.one_item {
            json!([instance(&schema["items"], defs, fill, depth + 1)?])
        } else {
            json!([])
        }),
        Some("object") => {
            for name in schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                object.insert(name.to_owned(), instance(&schema["properties"][name], defs, fill, depth + 1)?);
            }
            Ok(Value::Object(object))
        }
        None if merged => Ok(Value::Object(object)),
        None if types_of(schema).contains(&"null") => Ok(Value::Null),
        other => Err(format!("no instance for a {other:?} schema")),
    }
}

/// `HostRequest` is `rename_all_fields = "camelCase"`, which schemars 0.8.22
/// drops (see the parity probe), so a variant's own field names may be exported
/// in Rust spelling. The serde rule is applied here, to the variant's own fields
/// only; nested types carry their own attributes, which schemars does read.
fn camel_case_fields(instance: &Value) -> Value {
    let Value::Object(fields) = instance else { return instance.clone() };
    let camel = |name: &str| {
        let mut out = String::new();
        let mut upper = false;
        for character in name.chars() {
            if character == '_' {
                upper = true;
            } else if upper {
                out.extend(character.to_uppercase());
                upper = false;
            } else {
                out.push(character);
            }
        }
        out
    };
    Value::Object(fields.iter().map(|(name, value)| (camel(name), value.clone())).collect())
}

fn accepted(tag: &str, schema: &Value, defs: &Defs) -> Result<HostRequest, String> {
    for fill in FILLS {
        let Ok(candidate) = instance(schema, defs, fill, 0) else { continue };
        for spelling in [candidate.clone(), camel_case_fields(&candidate)] {
            if let Ok(request) = serde_json::from_value::<HostRequest>(spelling) {
                let echoed = serde_json::to_value(&request).map_err(|error| error.to_string())?;
                if echoed["type"] == tag {
                    return Ok(request);
                }
            }
        }
    }
    Err(format!("type={tag}: Serde accepted no instance built from the derived schema"))
}

pub(super) fn export(request_root: &Value) -> Result<Value, String> {
    let empty = Map::new();
    let defs = request_root["definitions"].as_object().unwrap_or(&empty);
    let members = request_root["oneOf"].as_array().ok_or("HostRequest is not a oneOf")?;
    let mut required = Map::new();
    for member in members {
        let tags = tag_values(member, "type");
        let [tag] = tags.as_slice() else {
            return Err(format!("a HostRequest branch names {} tags: {tags:?}", tags.len()));
        };
        let request = accepted(tag, member, defs)?;
        let capability = required_capability(&request).as_str();
        if required.insert(tag.clone(), json!(capability)).is_some() {
            return Err(format!("type={tag} is named by two branches"));
        }
    }
    let names: Vec<&str> = KernelCapability::ALL.iter().map(|capability| capability.as_str()).collect();
    for (tag, capability) in &required {
        if !names.contains(&capability.as_str().unwrap_or_default()) {
            return Err(format!("type={tag} requires {capability}, which KernelCapability::ALL omits"));
        }
    }
    let mutating: Vec<&str> =
        KernelCapability::ALL.iter().filter(|capability| capability.is_mutating()).map(|capability| capability.as_str()).collect();
    Ok(json!({
        "format": "codevalanche.host-api-capabilities@1",
        "crate": "codevalanche-host-api",
        "source": "capability::required_capability, KernelCapability::{ALL, as_str, is_mutating}, HOST_API_VERSION",
        "hostApiVersion": HOST_API_VERSION,
        "capabilities": names,
        "mutating": mutating,
        "requiredCapability": required,
    }))
}

#[test]
fn every_host_request_branch_maps_to_the_capability_the_rust_match_answers() {
    let (request, _) = derived_roots();
    let document = export(&request).expect("capability export refused");
    let branches = request["oneOf"].as_array().expect("oneOf").len();
    assert_eq!(document["requiredCapability"].as_object().expect("map").len(), branches);
    // The probe really calls the match: a write request answers workspace_write.
    assert_eq!(document["requiredCapability"]["fsWriteAtomic"], json!("workspace_write"));
    assert_eq!(document["requiredCapability"]["textSearch"], json!("text_compute"));
    let exported = canonical(&document);
    if std::env::var("CODEVALANCHE_CONTRACT_SCHEMA_PROFILE").as_deref() == Ok("capabilities") {
        if let Some(out) = std::env::var_os(OUT_ENV) {
            std::fs::write(&out, exported.as_bytes()).expect("write export");
            return;
        }
    }
    let artifact = repo_root().join(ARTIFACT);
    let committed = std::fs::read_to_string(&artifact)
        .unwrap_or_else(|error| panic!("{}: {error}; run {GENERATOR} --profile capabilities", artifact.display()));
    assert!(
        committed.replace("\r\n", "\n") == exported,
        "{ARTIFACT} drifted from capability::required_capability; run {GENERATOR} --profile capabilities"
    );
}

#[test]
fn the_capability_synthesizer_refuses_a_schema_it_cannot_fill() {
    let defs = Map::new();
    let unknown = json!({ "type": "object", "required": ["a"], "properties": { "a": { "type": "weird" } } });
    assert!(instance(&unknown, &defs, FILLS[0], 0).is_err());
    assert!(accepted("noSuchRequest", &json!({ "type": "object" }), &defs).is_err());
}
