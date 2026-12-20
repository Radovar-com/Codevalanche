//! Replays tests/fixtures/fn7-l7d/android-proto-node.json (scripts/fn7/android-proto-oracle.mjs):
//! protobufjs read a proto shaped like the emulator's, checked and encoded requests, and decoded replies;
//! the native codec must make the same bytes and the same objects.
use codevalanche_device_preview::android::proto::{decode, encode, verify, Schema};
use serde_json::Value;

const FIXTURE: &str = include_str!("../../../../../tests/fixtures/fn7-l7d/android-proto-node.json");
const PACKAGE: &str = "android.emulation.control";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}
/// protobufjs hands 64-bit numbers back as `Long` objects; they compare by their `low`/`high` words there, as numbers here.
fn without_longs(value: &Value) -> Value {
    match value {
        Value::Object(map) if map.contains_key("low") && map.contains_key("high") => Value::Null,
        Value::Object(map) => Value::Object(map.iter().filter(|(_, v)| !matches!(v, Value::Object(m) if m.contains_key("low") && m.contains_key("high"))).map(|(k, v)| (k.clone(), without_longs(v))).collect()),
        Value::Array(list) => Value::Array(list.iter().map(without_longs).collect()),
        // JSON has one number kind: 0.0 from the codec and 0 from the fixture are the same value.
        Value::Number(n) => n.as_f64().and_then(serde_json::Number::from_f64).map_or_else(|| value.clone(), Value::Number),
        other => other.clone(),
    }
}
fn comparable(value: Value) -> Value {
    // Everything's 64-bit fields are not compared as objects; drop them on both sides.
    let mut value = without_longs(&value);
    if let Some(map) = value.as_object_mut() {
        for key in ["i64", "u64", "s64", "x64", "sx64", "timestampUs"] {
            map.remove(key);
        }
    }
    value
}

#[test]
fn requests_are_checked_and_encoded_as_protobufjs_does() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let schema = Schema::parse(fixture["proto"].as_str().unwrap()).unwrap();
    for entry in fixture["requests"].as_array().unwrap() {
        let method = entry["method"].as_str().unwrap();
        let (request, response) = schema.method(PACKAGE, method).unwrap_or_else(|| panic!("{method}"));
        assert_eq!(request, entry["requestType"].as_str().unwrap(), "{method}");
        assert_eq!(response, entry["responseType"].as_str().unwrap(), "{method}");
        let accepted = verify(&schema, &request, &entry["request"]);
        assert_eq!(accepted, entry["verifies"].as_bool().unwrap(), "{method} {}", entry["request"]);
        if accepted {
            assert_eq!(hex(&encode(&schema, &request, &entry["request"])), entry["hex"].as_str().unwrap(), "{method} {}", entry["request"]);
        }
    }
}

#[test]
fn every_scalar_kind_round_trips_as_protobufjs_does() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let schema = Schema::parse(fixture["proto"].as_str().unwrap()).unwrap();
    let name = format!("{PACKAGE}.Everything");
    for entry in fixture["messages"].as_array().unwrap() {
        // `raw` is a Buffer in Node's request (printed as {type, data}); hand the same bytes in as an array.
        let mut sent = entry["request"].clone();
        if let Some(raw) = sent.get("raw").filter(|raw| raw.is_object()) {
            sent["raw"] = raw["data"].clone();
        }
        let accepted = verify(&schema, &name, &sent);
        assert_eq!(accepted, entry["verifies"].as_bool().unwrap(), "{}", entry["request"]);
        if !accepted {
            continue;
        }
        let want_hex = entry["hex"].as_str().unwrap();
        assert_eq!(hex(&encode(&schema, &name, &sent)), want_hex, "{}", entry["request"]);
        let decoded = decode(&schema, &name, &unhex(want_hex)).unwrap();
        let mut want = entry["object"].clone();
        if let Some(raw) = want.get("raw").and_then(|raw| raw.get("base64")).cloned() {
            want["raw"] = raw;
        }
        assert_eq!(comparable(Value::Object(decoded)), comparable(want), "{}", entry["request"]);
    }
}

#[test]
fn replies_decode_as_protobufjs_does_and_damaged_ones_fail() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let schema = Schema::parse(fixture["proto"].as_str().unwrap()).unwrap();
    let image = format!("{PACKAGE}.Image");
    for entry in fixture["replies"].as_array().unwrap() {
        let decoded = decode(&schema, &image, &unhex(entry["hex"].as_str().unwrap())).unwrap();
        let mut want = entry["object"].clone();
        if let Some(raw) = want.get("image").and_then(|raw| raw.get("base64")).cloned() {
            want["image"] = raw;
        }
        assert_eq!(comparable(Value::Object(decoded)), comparable(want), "{}", entry["hex"]);
    }
    for entry in fixture["broken"].as_array().unwrap() {
        assert_eq!(decode(&schema, &image, &unhex(entry["hex"].as_str().unwrap())).is_ok(), entry["decodes"].as_bool().unwrap(), "{}", entry["note"]);
    }
}
