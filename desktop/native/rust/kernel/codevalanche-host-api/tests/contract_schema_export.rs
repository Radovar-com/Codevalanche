//! Canonical exporter for the P1 generated-contract pilot.
//!
//! The JSON Schema for `HostRequest::TextSearch` and `HostResponse::Matches` is
//! DERIVED from the Serde DTOs in `src/request.rs` and `src/response.rs`; there
//! is no second list of fields anywhere. This test extracts exactly the
//! `type=textSearch` and `result=matches` branches plus the local definitions
//! they reach, and refuses everything it cannot account for: a missing or
//! ambiguous branch, a `$ref` that is external or dangling, an opaque schema,
//! and a serialize-direction shape whose wire presence the generator cannot
//! know.
//!
//! Two modes, one code path:
//! - `CODEVALANCHE_CONTRACT_SCHEMA_OUT=<file>` writes the export there (the
//!   generator's write mode, which never lets cargo choose a repository path);
//! - otherwise the export is compared byte-for-byte with the committed artifact,
//!   and a difference is drift.
//!
//! Run: `cargo test --offline --features contract-schema --test contract_schema_export`
//! from `desktop/native/rust/kernel` (the generator does exactly that).

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use codevalanche_host_api::{HostRequest, HostResponse, HOST_API_VERSION};
use serde_json::{json, Map, Value};

const ARTIFACT: &str = "lib/generated/contracts/host-api/text-search.schema.json";
const OUT_ENV: &str = "CODEVALANCHE_CONTRACT_SCHEMA_OUT";
const GENERATOR: &str = "node scripts/contracts/generate-host-api-contracts.mjs";
const LOCAL_REF: &str = "#/definitions/";

#[path = "contract_schema_export/selected.rs"]
mod selected;
#[path = "contract_schema_export/capabilities.rs"]
mod capabilities;

struct Branch {
    name: &'static str,
    source: &'static str,
    tag: &'static str,
    value: &'static str,
    /// `deserialize`: what the Rust side accepts (the client emits it).
    /// `serialize`: what the Rust side writes (the client receives it).
    direction: &'static str,
}

const REQUEST: Branch = Branch {
    name: "HostApiTextSearchRequest",
    source: "HostRequest::TextSearch",
    tag: "type",
    value: "textSearch",
    direction: "deserialize",
};

const RESPONSE: Branch = Branch {
    name: "HostApiMatchesResponse",
    source: "HostResponse::Matches",
    tag: "result",
    value: "matches",
    direction: "serialize",
};

fn repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../..");
    root.canonicalize().expect("repository root")
}

fn tag_values(member: &Value, tag: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut scan = |schema: &Value| {
        if let Some(values) = schema["properties"][tag]["enum"].as_array() {
            found.extend(values.iter().filter_map(Value::as_str).map(str::to_owned));
        }
        if let Some(value) = schema["properties"][tag]["const"].as_str() {
            found.push(value.to_owned());
        }
    };
    scan(member);
    for part in member["allOf"].as_array().into_iter().flatten() {
        scan(part);
    }
    found
}

fn collect_refs(schema: &Value, refs: &mut BTreeSet<String>) -> Result<(), String> {
    match schema {
        Value::Bool(_) => Err("opaque schema: a boolean schema admits anything".into()),
        Value::Object(map) => {
            if map.is_empty() {
                return Err("opaque schema: an empty schema admits anything".into());
            }
            if let Some(reference) = map.get("$ref") {
                let reference = reference.as_str().ok_or("a $ref that is not a string")?;
                let name = reference
                    .strip_prefix(LOCAL_REF)
                    .filter(|name| !name.is_empty() && !name.contains('/'))
                    .ok_or_else(|| format!("external or non-local $ref refused: {reference}"))?;
                refs.insert(name.to_owned());
            }
            for (key, value) in map {
                match key.as_str() {
                    "properties" | "definitions" => {
                        for child in
                            value.as_object().ok_or("properties is not an object")?.values()
                        {
                            collect_refs(child, refs)?;
                        }
                    }
                    "items" | "additionalProperties" | "not" if value.is_object() => {
                        collect_refs(value, refs)?
                    }
                    "oneOf" | "anyOf" | "allOf" => {
                        for child in value.as_array().ok_or("a combinator that is not an array")? {
                            collect_refs(child, refs)?;
                        }
                    }
                    _ => {}
                }
            }
            Ok(())
        }
        _ => Err("a schema that is neither an object nor a boolean".into()),
    }
}

fn require_every_property(name: &str, schema: &Value) -> Result<(), String> {
    if let Some(properties) = schema["properties"].as_object() {
        let required: BTreeSet<&str> = schema["required"]
            .as_array()
            .map(|list| list.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for property in properties.keys() {
            if !required.contains(property.as_str()) {
                return Err(format!(
                    "{name}.{property} is optional in a serialize-direction contract; this \
                     schema generator cannot tell skip_serializing_if from a default, so the \
                     wire presence of the field is unknown"
                ));
            }
        }
    }
    Ok(())
}

fn extract(
    root: &Value,
    branch: &Branch,
    definitions: &mut BTreeMap<String, Value>,
) -> Result<(), String> {
    let members = root["oneOf"].as_array().ok_or("the root is not a tagged oneOf")?;
    let mut matching = members
        .iter()
        .filter(|member| tag_values(member, branch.tag).iter().any(|v| v == branch.value));
    let member =
        matching.next().ok_or_else(|| format!("no {}={} branch", branch.tag, branch.value))?;
    if matching.next().is_some() {
        return Err(format!("ambiguous: more than one {}={} branch", branch.tag, branch.value));
    }
    if member["properties"][branch.tag]["enum"] != json!([branch.value]) {
        return Err(format!("{}: the tag is not a direct single-value enum", branch.name));
    }
    let required = member["required"].as_array().ok_or("a branch without required")?;
    if !required.iter().any(|entry| entry == branch.tag) {
        return Err(format!("{}: the tag is not required", branch.name));
    }

    let local = root["definitions"].as_object().cloned().unwrap_or_default();
    let mut reached = BTreeMap::new();
    let mut pending = BTreeSet::new();
    collect_refs(member, &mut pending)?;
    while let Some(name) = pending.pop_first() {
        if reached.contains_key(&name) {
            continue;
        }
        let schema =
            local.get(&name).ok_or_else(|| format!("$ref to a missing definition: {name}"))?;
        collect_refs(schema, &mut pending)?;
        reached.insert(name, schema.clone());
    }
    if branch.direction == "serialize" {
        require_every_property(branch.name, member)?;
        for (name, schema) in &reached {
            require_every_property(name, schema)?;
        }
    }
    reached.insert(branch.name.to_owned(), member.clone());
    for (name, schema) in reached {
        match definitions.get(&name) {
            Some(existing) if *existing != schema => {
                return Err(format!(
                    "definition {name} differs between the request and response roots"
                ))
            }
            _ => {
                definitions.insert(name, schema);
            }
        }
    }
    Ok(())
}

fn export_document(request: &Value, response: &Value) -> Result<Value, String> {
    let mut definitions = BTreeMap::new();
    extract(request, &REQUEST, &mut definitions)?;
    extract(response, &RESPONSE, &mut definitions)?;
    let branch = |b: &Branch| json!({"source": b.source, "tag": b.tag, "value": b.value, "direction": b.direction});
    Ok(json!({
        "$schema": request["$schema"],
        "title": "CodevalancheHostApiTextSearchContract",
        "x-codevalanche-export": {
            "format": "codevalanche.host-api-contract-export@1",
            "crate": "codevalanche-host-api",
            "hostApiVersion": HOST_API_VERSION,
            "schemaGenerator": "schemars 0.8.22 (draft-07, default settings)",
            "roots": { REQUEST.name: branch(&REQUEST), RESPONSE.name: branch(&RESPONSE) },
        },
        "definitions": definitions,
    }))
}

/// Sorted keys, two-space indentation, integral floats written as integers,
/// one trailing newline: the same bytes `JSON.stringify` produces for the
/// key-sorted value, so either language can recompute and compare them.
fn canonical(value: &Value) -> String {
    fn indent(depth: usize, out: &mut String) {
        out.extend(std::iter::repeat_n(' ', depth * 2));
    }
    fn write(value: &Value, depth: usize, out: &mut String) {
        match value {
            Value::Object(map) if map.is_empty() => out.push_str("{}"),
            Value::Array(items) if items.is_empty() => out.push_str("[]"),
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                out.push_str("{\n");
                for (index, key) in keys.iter().enumerate() {
                    indent(depth + 1, out);
                    out.push_str(&serde_json::to_string(key).expect("key"));
                    out.push_str(": ");
                    write(&map[*key], depth + 1, out);
                    out.push_str(if index + 1 < keys.len() { ",\n" } else { "\n" });
                }
                indent(depth, out);
                out.push('}');
            }
            Value::Array(items) => {
                out.push_str("[\n");
                for (index, item) in items.iter().enumerate() {
                    indent(depth + 1, out);
                    write(item, depth + 1, out);
                    out.push_str(if index + 1 < items.len() { ",\n" } else { "\n" });
                }
                indent(depth, out);
                out.push(']');
            }
            Value::Number(number) => match number.as_f64() {
                Some(float)
                    if number.is_f64()
                        && float.fract() == 0.0
                        && float.abs() < 9.007_199_254_740_992e15 =>
                {
                    out.push_str(&(float as i64).to_string())
                }
                _ => out.push_str(&number.to_string()),
            },
            other => out.push_str(&serde_json::to_string(other).expect("scalar")),
        }
    }
    let mut out = String::new();
    write(value, 0, &mut out);
    out.push('\n');
    out
}

fn derived_roots() -> (Value, Value) {
    let request = serde_json::to_value(schemars::schema_for!(HostRequest)).expect("request schema");
    let response =
        serde_json::to_value(schemars::schema_for!(HostResponse)).expect("response schema");
    (request, response)
}

// ---------------------------------------------------------------------------
// Serde parity probe
// ---------------------------------------------------------------------------
//
// A schema generator reads Serde attributes through its own parser, and that
// parser can be wrong: schemars 0.8.22 drops `rename_all_fields` (it is not in
// its SERDE_KEYWORDS list), which once produced `max_matches` where Serde reads
// `maxMatches`. So the export is not trusted on its word. From the exported
// schema alone this probe builds a minimal instance per oneOf choice and asks
// Serde -- the real types -- about every property the schema names: wrong type,
// null, negative integer, absence, and an unknown sibling. Any disagreement is a
// refusal to export.

type Defs = Map<String, Value>;

fn resolve<'a>(schema: &'a Value, defs: &'a Defs) -> &'a Value {
    match schema["$ref"].as_str().and_then(|r| r.strip_prefix(LOCAL_REF)) {
        Some(name) => resolve(&defs[name], defs),
        None => schema,
    }
}

fn types_of(schema: &Value) -> Vec<&str> {
    match &schema["type"] {
        Value::String(single) => vec![single.as_str()],
        Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

/// Every oneOf reachable from `schema`, by instance path, with its arity.
fn choice_sites(schema: &Value, defs: &Defs, path: &str, sites: &mut BTreeMap<String, usize>) {
    let schema = resolve(schema, defs);
    if let Some(members) = schema["oneOf"].as_array() {
        sites.insert(path.to_owned(), members.len());
        for member in members {
            choice_sites(member, defs, path, sites);
        }
    }
    if let Some(properties) = schema["properties"].as_object() {
        for (name, child) in properties {
            choice_sites(child, defs, &format!("{path}/{name}"), sites);
        }
    }
    if schema["items"].is_object() {
        choice_sites(&schema["items"], defs, &format!("{path}/0"), sites);
    }
}

/// A probe instance with every property present and every array holding one
/// element, so optional nested item schemas are exercised as well.
fn minimal(schema: &Value, defs: &Defs, path: &str, choice: &BTreeMap<String, usize>) -> Value {
    let schema = resolve(schema, defs);
    if let Some(members) = schema["oneOf"].as_array() {
        return minimal(&members[choice[path]], defs, path, choice);
    }
    if let Some(first) = schema["enum"].as_array().and_then(|values| values.first()) {
        return first.clone();
    }
    match types_of(schema).into_iter().find(|kind| *kind != "null") {
        Some("string") => json!(""),
        Some("integer") => json!(0),
        Some("boolean") => json!(false),
        Some("array") => json!([minimal(&schema["items"], defs, &format!("{path}/0"), choice)]),
        Some("object") => {
            let mut object = Map::new();
            for (name, child) in schema["properties"].as_object().into_iter().flatten() {
                object.insert(
                    name.to_owned(),
                    minimal(child, defs, &format!("{path}/{name}"), choice),
                );
            }
            Value::Object(object)
        }
        other => panic!("probe: no minimal instance for {other:?} at {path}"),
    }
}

/// (object path, object schema) for every object the instance contains.
fn objects<'a>(
    schema: &'a Value,
    defs: &'a Defs,
    path: &str,
    choice: &BTreeMap<String, usize>,
    out: &mut Vec<(String, &'a Value)>,
) {
    let schema = resolve(schema, defs);
    if let Some(members) = schema["oneOf"].as_array() {
        return objects(&members[choice[path]], defs, path, choice, out);
    }
    if let Some(properties) = schema["properties"].as_object() {
        out.push((path.to_owned(), schema));
        for (name, child) in properties {
            objects(child, defs, &format!("{path}/{name}"), choice, out);
        }
    }
    if schema["items"].is_object() {
        objects(&schema["items"], defs, &format!("{path}/0"), choice, out);
    }
}

fn wrong_type(schema: &Value, defs: &Defs) -> Value {
    let schema = resolve(schema, defs);
    if schema["enum"].is_array() {
        return json!("__contract_probe_not_a_member__");
    }
    match types_of(schema).into_iter().find(|kind| *kind != "null") {
        Some("string") => json!(0),
        _ => json!("__contract_probe_wrong_type__"),
    }
}

fn serde_accepts(branch: &Branch, instance: &Value) -> bool {
    if branch.direction == "deserialize" {
        return serde_json::from_value::<HostRequest>(instance.clone())
            .ok()
            .and_then(|value| serde_json::to_value(value).ok())
            .is_some_and(|value| value[branch.tag] == branch.value);
    }
    let mut frame = instance.clone();
    frame["id"] = json!(1);
    frame["status"] = json!("ok");
    serde_json::from_value::<codevalanche_host_api::ResponseEnvelope>(frame)
        .ok()
        .and_then(|value| serde_json::to_value(value).ok())
        .is_some_and(|value| value[branch.tag] == branch.value)
}

fn with(instance: &Value, path: &str, name: &str, value: Option<Value>) -> Value {
    let mut copy = instance.clone();
    let object = copy.pointer_mut(path).and_then(Value::as_object_mut).expect("probe path");
    match value {
        Some(value) => object.insert(name.to_owned(), value),
        None => object.remove(name),
    };
    copy
}

fn probe_serde_parity(document: &Value, branch: &Branch) -> Result<usize, String> {
    let defs = document["definitions"].as_object().cloned().unwrap_or_default();
    let root = &defs[branch.name];
    let mut sites = BTreeMap::new();
    choice_sites(root, &defs, "", &mut sites);
    let combinations: usize = sites.values().product();
    let mut checks = 0;
    for mut index in 0..combinations {
        let mut choice = BTreeMap::new();
        for (site, arity) in &sites {
            choice.insert(site.clone(), index % arity);
            index /= arity;
        }
        let base = minimal(root, &defs, "", &choice);
        if !serde_accepts(branch, &base) {
            return Err(format!("{}: Serde refuses the minimal instance {base}", branch.name));
        }
        let mut slots = Vec::new();
        objects(root, &defs, "", &choice, &mut slots);
        for (path, object) in slots {
            let required: BTreeSet<&str> = object["required"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let closed = object["additionalProperties"] == json!(false);
            let extra = with(&base, &path, "__contract_probe_extra__", Some(json!(1)));
            if serde_accepts(branch, &extra) == closed {
                return Err(format!(
                    "{}{path}: unknown-field policy differs from Serde",
                    branch.name
                ));
            }
            for (name, child) in object["properties"].as_object().into_iter().flatten() {
                let at = format!("{}{path}/{name}", branch.name);
                let hint = "the schema names a field Serde does not read; schemars 0.8 ignores \
                            serde(rename_all_fields), restate it on the variant with \
                            #[cfg_attr(feature = \"contract-schema\", schemars(rename_all = \"camelCase\"))]";
                if serde_accepts(branch, &with(&base, &path, name, Some(wrong_type(child, &defs))))
                {
                    return Err(format!("{at}: Serde ignores a wrongly typed value; {hint}"));
                }
                let nullable = types_of(resolve(child, &defs)).contains(&"null");
                if serde_accepts(branch, &with(&base, &path, name, Some(Value::Null))) != nullable {
                    return Err(format!(
                        "{at}: null is {} by Serde",
                        if nullable { "refused" } else { "accepted" }
                    ));
                }
                if types_of(resolve(child, &defs)).contains(&"integer") {
                    let negative_allowed = resolve(child, &defs)["minimum"].as_f64().unwrap_or(f64::NEG_INFINITY) < 0.0;
                    if serde_accepts(branch, &with(&base, &path, name, Some(json!(-1)))) != negative_allowed {
                        return Err(format!("{at}: signed integer policy differs from Serde"));
                    }
                }
                let absence_accepted = serde_accepts(branch, &with(&base, &path, name, None));
                if absence_accepted == required.contains(name.as_str()) {
                    return Err(format!("{at}: required/defaulted policy differs from Serde"));
                }
                checks += 1;
            }
        }
    }
    Ok(checks)
}

#[test]
fn every_exported_property_is_read_by_serde_exactly_as_the_schema_says() {
    let (request, response) = derived_roots();
    let document = export_document(&request, &response).expect("export refused");
    let request_checks = probe_serde_parity(&document, &REQUEST).expect("request parity");
    let response_checks = probe_serde_parity(&document, &RESPONSE).expect("response parity");
    // TextSearch: subject, needle, maxMatches, wholeWord, type + literal (text,
    // caseInsensitive, kind) and regex (pattern, caseInsensitive, multiLine,
    // kind). Matches: result, matches, truncated, steps + the eight WireMatch
    // fields. A count that shrinks means a branch stopped being probed.
    assert!(request_checks >= 14, "request probed {request_checks} properties");
    assert!(response_checks >= 12, "response probed {response_checks} properties");
}

#[test]
fn the_text_search_contract_is_exported_from_the_serde_owner() {
    let (request, response) = derived_roots();
    let document = export_document(&request, &response).expect("export refused");
    // Never write or bless an export Serde disagrees with.
    probe_serde_parity(&document, &REQUEST).expect("request parity: export refused");
    probe_serde_parity(&document, &RESPONSE).expect("response parity: export refused");
    let exported = canonical(&document);
    // The export belongs to the default profile only; the other profiles write their own.
    if matches!(std::env::var("CODEVALANCHE_CONTRACT_SCHEMA_PROFILE").as_deref(), Err(_) | Ok("text-search")) {
        if let Some(out) = std::env::var_os(OUT_ENV) {
            std::fs::write(&out, exported.as_bytes()).expect("write export");
            return;
        }
    }
    let artifact = repo_root().join(ARTIFACT);
    let committed = std::fs::read_to_string(&artifact)
        .unwrap_or_else(|error| panic!("{}: {error}; run {GENERATOR}", artifact.display()));
    assert!(
        committed == exported,
        "{ARTIFACT} drifted from the Serde DTOs in codevalanche-host-api; run {GENERATOR} and \
         review the regenerated contract"
    );
}

#[test]
fn two_exports_from_the_same_types_are_byte_identical() {
    let (request, response) = derived_roots();
    let first = canonical(&export_document(&request, &response).expect("first"));
    let (request, response) = derived_roots();
    let second = canonical(&export_document(&request, &response).expect("second"));
    assert_eq!(first, second);
}

fn synthetic_root(members: Value, definitions: Value) -> Value {
    json!({ "$schema": "http://json-schema.org/draft-07/schema#", "oneOf": members, "definitions": definitions })
}

fn tagged(value: &str, extra: Value) -> Value {
    let mut properties = Map::new();
    properties.insert("type".into(), json!({ "type": "string", "enum": [value] }));
    if let Value::Object(extra) = extra {
        properties.extend(extra);
    }
    json!({ "type": "object", "required": ["type"], "properties": properties })
}

fn refusal(root: Value) -> String {
    let mut definitions = BTreeMap::new();
    extract(&root, &REQUEST, &mut definitions).expect_err("the exporter must refuse")
}

#[test]
fn the_exporter_refuses_a_missing_branch() {
    let message = refusal(synthetic_root(json!([tagged("textDiff", json!({}))]), json!({})));
    assert!(message.contains("no type=textSearch"), "{message}");
}

#[test]
fn the_exporter_refuses_an_ambiguous_branch() {
    let both = json!([tagged("textSearch", json!({})), tagged("textSearch", json!({}))]);
    let message = refusal(synthetic_root(both, json!({})));
    assert!(message.contains("ambiguous"), "{message}");
}

#[test]
fn the_exporter_refuses_an_external_reference() {
    let member =
        tagged("textSearch", json!({ "needle": { "$ref": "https://example.invalid/n.json" } }));
    let message = refusal(synthetic_root(json!([member]), json!({})));
    assert!(message.contains("external or non-local $ref"), "{message}");
}

#[test]
fn the_exporter_refuses_a_dangling_reference() {
    let member = tagged("textSearch", json!({ "needle": { "$ref": "#/definitions/Gone" } }));
    let message = refusal(synthetic_root(json!([member]), json!({})));
    assert!(message.contains("missing definition: Gone"), "{message}");
}

#[test]
fn the_exporter_refuses_an_opaque_schema() {
    let member = tagged("textSearch", json!({ "payload": true }));
    let message = refusal(synthetic_root(json!([member]), json!({})));
    assert!(message.contains("opaque"), "{message}");
}

#[test]
fn the_exporter_refuses_an_optional_field_in_a_serialize_contract() {
    let member = json!({
        "type": "object",
        "required": ["result"],
        "properties": { "result": { "type": "string", "enum": ["matches"] }, "steps": { "type": "integer" } }
    });
    let mut definitions = BTreeMap::new();
    let message = extract(&synthetic_root(json!([member]), json!({})), &RESPONSE, &mut definitions)
        .expect_err("optional serialize field");
    assert!(message.contains("serialize-direction"), "{message}");
}

#[test]
fn canonical_json_matches_the_javascript_spelling() {
    let value = json!({ "b": [1, 0.0, 2.5, "é\n"], "a": {}, "c": [] });
    assert_eq!(
        canonical(&value),
        "{\n  \"a\": {},\n  \"b\": [\n    1,\n    0,\n    2.5,\n    \"é\\n\"\n  ],\n  \"c\": []\n}\n"
    );
}

#[test]
fn parity_probe_populates_optional_nested_arrays_before_probing_their_fields() {
    let schema = json!({"type":"object","properties":{"optional":{"type":"array","items":{"type":"object","properties":{"field":{"type":"string"}},"required":["field"],"additionalProperties":false}}},"additionalProperties":false});
    let instance = minimal(&schema, &Map::new(), "", &BTreeMap::new());
    assert_eq!(instance.pointer("/optional/0/field"), Some(&json!("")), "optional nested data must exist when the parity probe visits it");
}
