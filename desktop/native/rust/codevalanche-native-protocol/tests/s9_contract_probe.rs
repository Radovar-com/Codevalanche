//! Executes the original Tauri adapters and Serde bulk owner against one TS corpus.
#![allow(dead_code)]
#[path = "../../../../src-tauri/src/commands/cli_update.rs"]
mod cli_update;
#[path = "../../../../src-tauri/src/commands/validation.rs"]
mod validation;

use codevalanche_native_protocol::bulk::{
    plan_transfer, BulkAck, BulkFrame, BulkLimits, BulkReceiver, TransferId,
};
use serde_json::{json, Value};

#[test]
fn s9_cross_side_corpus() {
    let Ok(input) = std::env::var("CODEVALANCHE_S9_CORPUS_IN") else {
        // Cargo fleet invocation also exercises a real transfer. The Node lane
        // supplies the larger cross-language corpus and requires its receipt.
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        for frame in plan_transfer(
            TransferId::parse("fleet-smoke").unwrap(),
            "kernel-request",
            b"wire",
            2,
        ) {
            let outcome = receiver.accept(frame);
            assert!(!outcome.is_fatal());
            assert!(!matches!(outcome.ack(), BulkAck::BulkRefused { .. }));
        }
        assert_eq!(receiver.in_flight(), 0);
        return;
    };
    let corpus: Value = serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
    let mut progress = Vec::new();
    for case in corpus["progress"].as_array().unwrap() {
        let accepted = cli_update::validate_progress_frame(&case["value"]).is_ok();
        assert_eq!(
            accepted,
            case["accepted"].as_bool().unwrap(),
            "progress {}",
            case["name"]
        );
        progress.push(accepted);
    }
    for case in corpus["responses"].as_array().unwrap() {
        assert_eq!(
            cli_update::validate_response(case["path"].as_str().unwrap(), &case["value"]).is_ok(),
            case["accepted"].as_bool().unwrap(),
            "response {}",
            case["name"]
        );
    }
    for case in corpus["acks"].as_array().unwrap() {
        assert_eq!(
            serde_json::from_value::<BulkAck>(case["value"].clone()).is_ok(),
            case["accepted"].as_bool().unwrap(),
            "ack {}",
            case["name"]
        );
    }
    for case in corpus["routes"].as_array().unwrap() {
        assert_eq!(
            cli_update::wire::validate_route_document(&case["value"]),
            case["accepted"].as_bool().unwrap(),
            "route {}",
            case["name"]
        );
    }
    let mut transfers = Vec::new();
    for case in corpus["transfers"].as_array().unwrap() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let mut acks = Vec::new();
        for raw in case["frames"].as_array().unwrap() {
            let frame: BulkFrame = serde_json::from_value(raw.clone()).unwrap();
            let outcome = receiver.accept(frame);
            acks.push(serde_json::to_value(outcome.ack()).unwrap());
            assert!(!outcome.is_fatal());
        }
        transfers.push(acks);
    }
    let mut refusals = Vec::new();
    for case in corpus["refusals"].as_array().unwrap() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let mut last = None;
        for raw in case["frames"].as_array().unwrap() {
            let outcome = receiver.accept(serde_json::from_value(raw.clone()).unwrap());
            last = Some((
                serde_json::to_value(outcome.ack()).unwrap(),
                outcome.is_fatal(),
            ));
        }
        let (ack, fatal) = last.unwrap();
        assert_eq!(ack["code"], case["code"]);
        assert_eq!(fatal, case["fatal"].as_bool().unwrap());
        assert_eq!(
            receiver.in_flight(),
            case["inFlight"].as_u64().unwrap() as usize
        );
        refusals.push(ack);
    }
    let payload = "\0Română 🦀\r\n".as_bytes();
    let rust_frames = plan_transfer(
        TransferId::parse("rust-transfer").unwrap(),
        "kernel-request",
        payload,
        393216,
    );
    let result = json!({ "progress": progress, "transfers": transfers, "refusals": refusals, "rustFrames": rust_frames,
        "version": codevalanche_native_protocol::BULK_PROTOCOL_VERSION,
        "chunkBytes": codevalanche_native_protocol::MAX_CHUNK_PAYLOAD_BYTES,
        "maxTransferBytes": codevalanche_native_protocol::bulk::DEFAULT_MAX_TRANSFER_BYTES,
        "frameBytes": codevalanche_native_protocol::MAX_FRAME_BYTES });
    std::fs::write(
        std::env::var("CODEVALANCHE_S9_CORPUS_OUT").unwrap(),
        result.to_string(),
    )
    .unwrap();
}
