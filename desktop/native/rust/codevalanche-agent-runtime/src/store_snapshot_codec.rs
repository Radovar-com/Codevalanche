//! Lossless calculated-state transport. Production decoding is called only
//! after the durable writer has authenticated the complete compressed payload.
use crate::{AgentError, AgentResult};
use base64::Engine;
use flate2::{Decompress, FlushDecompress, Status};
use serde_json::Value;
#[cfg(test)]
use {flate2::{write::ZlibEncoder, Compression}, serde_json::json, std::io::Write};

pub(in crate::store) const SCHEMA: &str = "codevalanche-runtime-state@2";
pub(in crate::store) const MAX_RAW_BYTES: u64 = 512 * 1024 * 1024;
pub(in crate::store) const CODEC: &str = "zlib-base64";

#[derive(Clone, Copy, Default)]
pub(in crate::store) struct Metrics {
    pub raw_bytes: u64,
    pub compressed_bytes: u64,
}

fn invalid() -> AgentError {
    AgentError::new(
        409,
        "state_snapshot_codec_invalid",
        "state_snapshot_codec_invalid",
    )
}

#[cfg(test)]
pub(in crate::store) fn encode(payload: Value, metrics: &mut Metrics) -> AgentResult<Value> {
    encode_with_limit(payload, metrics, MAX_RAW_BYTES)
}

#[cfg(test)]
fn encode_with_limit(payload: Value, metrics: &mut Metrics, raw_limit: u64) -> AgentResult<Value> {
    let raw = serde_json::to_vec(&payload).map_err(|_| invalid())?;
    metrics.raw_bytes = raw.len() as u64;
    metrics.compressed_bytes = 0;
    if metrics.raw_bytes > raw_limit {
        return Err(AgentError::new(
            409,
            "state_snapshot_raw_too_large",
            "state_snapshot_raw_too_large",
        ));
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&raw).map_err(|_| invalid())?;
    let compressed = encoder.finish().map_err(|_| invalid())?;
    metrics.compressed_bytes = compressed.len() as u64;
    Ok(
        json!({"schema":SCHEMA,"eventCount":payload["eventCount"],"codec":CODEC,
        "rawBytes":metrics.raw_bytes,"compressedBytes":metrics.compressed_bytes,
        "data":base64::engine::general_purpose::STANDARD.encode(compressed)}),
    )
}

pub(in crate::store) fn metrics(payload: &Value) -> Metrics {
    Metrics {
        raw_bytes: payload["rawBytes"].as_u64().unwrap_or(0),
        compressed_bytes: payload["compressedBytes"].as_u64().unwrap_or(0),
    }
}

pub(in crate::store) fn decode_authenticated(payload: &Value) -> AgentResult<Value> {
    decode_with_limit(payload, MAX_RAW_BYTES)
}

pub(in crate::store) fn decode_with_limit(payload: &Value, raw_limit: u64) -> AgentResult<Value> {
    if payload["schema"] == super::SCHEMA {
        return Ok(payload.clone()); // Compatible, already file-bounded v1 cache.
    }
    if payload["schema"] != SCHEMA
        || payload["codec"] != CODEC
        || payload.as_object().is_none_or(|fields| fields.len() != 6)
    {
        return Err(invalid());
    }
    let size = payload["rawBytes"]
        .as_u64()
        .filter(|n| *n <= raw_limit)
        .ok_or_else(invalid)?;
    let compressed_size = payload["compressedBytes"]
        .as_u64()
        .filter(|n| *n <= super::MAX_BYTES)
        .ok_or_else(invalid)?;
    let data = payload["data"]
        .as_str()
        .filter(|s| s.len() as u64 <= super::MAX_BYTES)
        .ok_or_else(invalid)?;
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| invalid())?;
    if compressed.len() as u64 != compressed_size {
        return Err(invalid());
    }
    // One extra byte detects a false declared size. The bounded allocation is
    // permitted only after HMAC authentication; a complete stream is mandatory.
    let capacity = usize::try_from(size)
        .ok()
        .and_then(|n| n.checked_add(1))
        .ok_or_else(invalid)?;
    let mut raw = Vec::with_capacity(capacity);
    let mut decoder = Decompress::new(true);
    let status = decoder
        .decompress_vec(&compressed, &mut raw, FlushDecompress::Finish)
        .map_err(|_| invalid())?;
    if status != Status::StreamEnd
        || decoder.total_in() != compressed_size
        || raw.len() as u64 != size
    {
        return Err(invalid());
    }
    let decoded: Value = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    if decoded["schema"] != super::SCHEMA || decoded["eventCount"] != payload["eventCount"] {
        return Err(invalid());
    }
    Ok(decoded)
}

#[cfg(test)]
mod compression_tests {
    use super::*;

    fn logical() -> Value {
        json!({"schema":super::super::SCHEMA,"eventCount":7,
            "runs":["exact\\ud800 and \\udc00", "repeatable-state ".repeat(512)],
            "ids":{"fixture":9007199254740991u64}})
    }
    fn packed() -> Value {
        encode(logical(), &mut Metrics::default()).unwrap()
    }
    fn replace_stream(payload: &mut Value, bytes: &[u8]) {
        payload["data"] = json!(base64::engine::general_purpose::STANDARD.encode(bytes));
        payload["compressedBytes"] = json!(bytes.len());
    }

    #[test]
    fn lossless_transport_preserves_all_state_and_reports_exact_sizes() {
        let mut metrics = Metrics::default();
        let packed = encode(logical(), &mut metrics).unwrap();
        assert_eq!(decode_authenticated(&packed).unwrap(), logical());
        assert_eq!(
            metrics.raw_bytes,
            serde_json::to_vec(&logical()).unwrap().len() as u64
        );
        let compressed = base64::engine::general_purpose::STANDARD
            .decode(packed["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(metrics.compressed_bytes, compressed.len() as u64);
        assert!(metrics.compressed_bytes * 8 < metrics.raw_bytes);
    }

    #[test]
    fn raw_and_decompression_limits_reject_before_unbounded_allocation() {
        let mut metrics = Metrics::default();
        assert!(encode_with_limit(logical(), &mut metrics, 128).is_err());
        assert!(metrics.raw_bytes > 128);
        let mut payload = packed();
        let actual = payload["rawBytes"].as_u64().unwrap();
        assert!(decode_with_limit(&payload, actual - 1).is_err());
        payload["rawBytes"] = json!(MAX_RAW_BYTES + 1);
        assert!(decode_authenticated(&payload).is_err());
        payload["rawBytes"] = json!(actual - 1);
        assert!(decode_authenticated(&payload).is_err());
        payload["rawBytes"] = json!(actual + 1);
        assert!(decode_authenticated(&payload).is_err());
    }

    #[test]
    fn truncated_tampered_and_trailing_streams_are_rejected() {
        let original = packed();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(original["data"].as_str().unwrap())
            .unwrap();
        for cut in [1, bytes.len() / 2, bytes.len() - 1] {
            let mut payload = original.clone();
            replace_stream(&mut payload, &bytes[..cut]);
            assert!(decode_authenticated(&payload).is_err());
        }
        let mut changed = bytes.clone();
        changed[0] ^= 1;
        let mut payload = original.clone();
        replace_stream(&mut payload, &changed);
        assert!(decode_authenticated(&payload).is_err());
        changed = bytes;
        changed.extend_from_slice(b"trailing-data");
        replace_stream(&mut payload, &changed);
        assert!(decode_authenticated(&payload).is_err());
    }

    #[test]
    fn codec_schema_count_and_compressed_size_must_match_authenticated_body() {
        let original = packed();
        for (field, wrong) in [
            ("codec", json!("future-codec")),
            ("schema", json!("future-schema")),
            ("eventCount", json!(8)),
            ("compressedBytes", json!(0)),
            ("data", json!("not base64")),
        ] {
            let mut payload = original.clone();
            payload[field] = wrong;
            assert!(decode_authenticated(&payload).is_err());
        }
        let mut body = logical();
        body["schema"] = json!("future-schema");
        assert!(decode_authenticated(&encode(body, &mut Metrics::default()).unwrap()).is_err());
        assert_eq!(
            decode_authenticated(&logical()).unwrap(),
            logical(),
            "legacy v1 remains compatible"
        );
    }
}
