//! The Rust text-delta encoder against the Node specification: the vectors
//! in fixtures/text_delta_node_vectors.json are generated and checked by
//! tests/phone-text-delta-cross-check.test.mjs (Node, opus/text-delta-17d);
//! here the same script must produce the same bytes.
use codevalanche_phone_bridge::events::text_delta::{read_phone_text_delta_query, TextDeltaProducer, TextDeltaRequest};
use codevalanche_phone_bridge::policy::js::Query;
use serde_json::{json, Value};
use std::time::Duration;

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/text_delta_node_vectors.json")).unwrap()
}

#[test]
fn every_encoder_answer_equals_node_byte_for_byte() {
    let vectors = vectors();
    let producer = TextDeltaProducer::new(Duration::ZERO);
    let steps = vectors["steps"].as_array().unwrap();
    assert!(steps.len() >= 20);
    for (index, step) in steps.iter().enumerate() {
        let request = TextDeltaRequest { base: step["base"].as_str().map(str::to_owned) };
        let status = step["status"].as_u64().unwrap() as u16;
        let out = producer.encode(step["client"].as_str().unwrap(), &request, status, step["text"].as_str().unwrap().to_owned());
        assert_eq!(out, step["expected"].as_str().unwrap(), "step {index}");
    }
}

#[test]
fn the_phone_query_reader_agrees_with_node() {
    for case in vectors()["queries"].as_array().unwrap() {
        let query = case["query"].as_str().unwrap();
        let rust = match read_phone_text_delta_query(&Query::parse(query)) {
            Ok(None) => json!({ "ok": true, "request": null }),
            Ok(Some(request)) => json!({ "ok": true, "request": { "base": request.base } }),
            Err(()) => json!({ "ok": false }),
        };
        assert_eq!(rust, case["expected"], "{query}");
    }
}
