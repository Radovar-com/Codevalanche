//! The bulk data plane — protocol v2.
//!
//! The control plane in [`crate`] caps a frame at [`crate::MAX_FRAME_BYTES`]
//! and treats an oversize frame as session-terminal. That is the right posture
//! for a handshake and a health check, and it makes the control plane useless
//! for moving a file: the workspace mutation kernel needs to hand a host a
//! 40 MB source tree diff, and "one JSON line" cannot carry it.
//!
//! The answer is not a bigger cap. A bigger cap moves the denial-of-service
//! threshold without removing it, and it makes peak host memory a function of
//! whatever the client felt like sending. The answer is chunking with a
//! declared size and a declared digest:
//!
//! 1. the sender declares the total byte count and the SHA-256 up front;
//! 2. the receiver decides *then* whether it will accept that much, before a
//!    single byte arrives;
//! 3. chunks arrive in strict sequence, each one well under the frame cap;
//! 4. the receiver refuses the first chunk that would exceed the declared
//!    total — a sender that lies about its size is a protocol violation, not
//!    an allocation request;
//! 5. completion verifies the digest, so a transfer that arrived intact but
//!    wrong is caught here rather than by whatever consumes it.
//!
//! Peak receiver memory is therefore bounded by the declared total, which the
//! receiver approved, plus one chunk. Nothing about that depends on the sender
//! behaving.
//!
//! ## Why this module does not extend `ClientMessage`
//!
//! The control-plane message enum is graded by a TypeScript contract reader and
//! pinned by a completeness test. Bulk frames are a *payload* family that a
//! host embeds in its own message enum when it adopts v2 — keeping them
//! separate means adopting the bulk plane is a decision each host makes, rather
//! than a widening of the contract every existing host already speaks.

use std::collections::BTreeMap;
use std::fmt;

use serde::{de, Deserialize, Deserializer, Serialize};

/// The wire contract version of the bulk plane.
///
/// Separate from [`crate::PROTOCOL_VERSION`] on purpose: a host may speak
/// control-plane v1 and no bulk plane at all, and that combination has to be
/// expressible or every existing host becomes non-conforming the day this
/// lands.
pub const BULK_PROTOCOL_VERSION: u32 = 2;

/// Largest raw payload carried by one chunk.
///
/// Base64 expands by 4/3, so 384 KiB of payload becomes 512 KiB of text. With
/// the surrounding JSON envelope that stays comfortably under the 1 MiB frame
/// cap, which is the property that lets bulk frames travel on the same NDJSON
/// transport as everything else.
pub const MAX_CHUNK_PAYLOAD_BYTES: usize = 384 * 1024;

/// Default ceiling for one transfer. A receiver may lower it; nothing may raise
/// it without the host owner changing this constant, because the ceiling is the
/// only thing standing between a declared size and the host's memory.
pub const DEFAULT_MAX_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;

/// Default ceiling on concurrent in-flight transfers.
pub const DEFAULT_MAX_CONCURRENT_TRANSFERS: usize = 8;

/// A transfer identifier, scoped to one session.
///
/// Restricted to a short ASCII alphabet because it appears in error messages,
/// in logs, and as a map key; an unvalidated id is a way to smuggle control
/// characters into an operator's terminal.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct TransferId(String);

impl TransferId {
    /// Accepts 1..=64 characters from `[A-Za-z0-9._-]`.
    pub fn parse(raw: &str) -> Option<Self> {
        if raw.is_empty() || raw.len() > 64 {
            return None;
        }
        let ok = raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        ok.then(|| Self(raw.to_owned()))
    }

    #[inline]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for TransferId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).ok_or_else(|| {
            de::Error::custom("transfer id must be 1..=64 characters from [A-Za-z0-9._-]")
        })
    }
}

impl fmt::Display for TransferId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Why a bulk transfer was refused.
///
/// Split into per-transfer refusals and session-fatal violations by
/// [`BulkErrorCode::is_session_fatal`]. The distinction matters: a receiver
/// that kills the session because one transfer was too large has turned a
/// recoverable "no" into an outage, and a receiver that keeps the session alive
/// after a framing violation is trusting a peer that has demonstrated it cannot
/// frame correctly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BulkErrorCode {
    /// The declared total exceeds what this receiver will accept.
    TooLarge,
    /// Too many transfers are already in flight.
    TooManyTransfers,
    /// A transfer with this id is already in flight.
    DuplicateTransfer,
    /// No transfer with this id is in flight.
    UnknownTransfer,
    /// The transfer id was syntactically invalid.
    InvalidTransferId,
    /// The declared digest was not 64 lowercase hex characters.
    InvalidDigest,
    /// A chunk arrived with an unexpected sequence number.
    OutOfOrder,
    /// A chunk payload was not valid base64.
    MalformedChunk,
    /// A chunk was larger than the negotiated chunk size.
    ChunkTooLarge,
    /// The chunks together exceed the declared total.
    SizeOverrun,
    /// End arrived before the declared total had been received.
    SizeUnderrun,
    /// The assembled bytes do not hash to the declared digest.
    DigestMismatch,
    /// The sender aborted.
    Aborted,
}

impl BulkErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::TooManyTransfers => "too_many_transfers",
            Self::DuplicateTransfer => "duplicate_transfer",
            Self::UnknownTransfer => "unknown_transfer",
            Self::InvalidTransferId => "invalid_transfer_id",
            Self::InvalidDigest => "invalid_digest",
            Self::OutOfOrder => "out_of_order",
            Self::MalformedChunk => "malformed_chunk",
            Self::ChunkTooLarge => "chunk_too_large",
            Self::SizeOverrun => "size_overrun",
            Self::SizeUnderrun => "size_underrun",
            Self::DigestMismatch => "digest_mismatch",
            Self::Aborted => "aborted",
        }
    }

    /// True when the peer has violated framing rather than merely asked for
    /// something this receiver will not do.
    ///
    /// A peer that overruns its own declared size, or sends chunks out of
    /// order, is not making a request the receiver can decline — it is emitting
    /// frames that mean nothing. Continuing to parse its stream is how a
    /// desynchronized session starts acting on garbage.
    pub const fn is_session_fatal(self) -> bool {
        matches!(
            self,
            Self::OutOfOrder | Self::SizeOverrun | Self::ChunkTooLarge
        )
    }
}

impl fmt::Display for BulkErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One frame of the bulk plane, sender to receiver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BulkFrame {
    /// Declares a transfer. Nothing is allocated until the receiver accepts.
    BulkBegin {
        transfer: TransferId,
        /// Opaque application label, e.g. `"workspace-diff"`. Never
        /// interpreted here; carried so the receiving application can route.
        kind: String,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
        sha256: String,
        #[serde(rename = "chunkBytes")]
        chunk_bytes: u32,
    },
    /// One chunk. `seq` starts at 0 and increases by exactly one.
    BulkChunk {
        transfer: TransferId,
        seq: u32,
        /// Standard base64 with padding.
        data: String,
    },
    /// Ends a transfer. The receiver verifies size and digest.
    BulkEnd { transfer: TransferId },
    /// The sender gives up. The receiver drops the partial buffer.
    BulkAbort {
        transfer: TransferId,
        reason: String,
    },
}

impl BulkFrame {
    pub fn transfer(&self) -> &TransferId {
        match self {
            Self::BulkBegin { transfer, .. }
            | Self::BulkChunk { transfer, .. }
            | Self::BulkEnd { transfer }
            | Self::BulkAbort { transfer, .. } => transfer,
        }
    }

    pub const fn wire_name(&self) -> &'static str {
        match self {
            Self::BulkBegin { .. } => "bulk_begin",
            Self::BulkChunk { .. } => "bulk_chunk",
            Self::BulkEnd { .. } => "bulk_end",
            Self::BulkAbort { .. } => "bulk_abort",
        }
    }
}

/// The receiver's answer to a frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BulkAck {
    /// The transfer is accepted; send chunks.
    BulkAccepted {
        transfer: TransferId,
        #[serde(rename = "chunkBytes")]
        chunk_bytes: u32,
    },
    /// A chunk landed. `receivedBytes` lets a sender resume reasoning about
    /// progress without keeping its own count authoritative.
    BulkProgress {
        transfer: TransferId,
        seq: u32,
        #[serde(rename = "receivedBytes")]
        received_bytes: u64,
    },
    /// The transfer completed and verified.
    BulkCompleted {
        transfer: TransferId,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
        sha256: String,
    },
    /// The transfer was refused.
    BulkRefused {
        transfer: TransferId,
        code: BulkErrorCode,
        detail: String,
    },
}

/// What the receiver decided, for the host to act on.
#[derive(Debug, Clone, PartialEq)]
pub enum BulkOutcome {
    /// Send this ack and continue.
    Ack(BulkAck),
    /// The transfer completed; here are its bytes and its label.
    Completed {
        transfer: TransferId,
        kind: String,
        bytes: Vec<u8>,
        ack: BulkAck,
    },
    /// The peer violated framing. Send the ack, then terminate the session.
    Fatal { ack: BulkAck, code: BulkErrorCode },
}

impl BulkOutcome {
    pub fn ack(&self) -> &BulkAck {
        match self {
            Self::Ack(ack) | Self::Completed { ack, .. } | Self::Fatal { ack, .. } => ack,
        }
    }

    #[inline]
    pub const fn is_fatal(&self) -> bool {
        matches!(self, Self::Fatal { .. })
    }
}

/// Receiver bounds. Every field is a ceiling the receiver imposes on the peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkLimits {
    pub max_transfer_bytes: u64,
    pub max_concurrent_transfers: usize,
    pub max_chunk_payload_bytes: usize,
}

impl BulkLimits {
    pub const DEFAULT: Self = Self {
        max_transfer_bytes: DEFAULT_MAX_TRANSFER_BYTES,
        max_concurrent_transfers: DEFAULT_MAX_CONCURRENT_TRANSFERS,
        max_chunk_payload_bytes: MAX_CHUNK_PAYLOAD_BYTES,
    };

    /// A tiny envelope so tests prove the ceilings are enforced.
    pub const TINY: Self = Self {
        max_transfer_bytes: 1024,
        max_concurrent_transfers: 2,
        max_chunk_payload_bytes: 64,
    };
}

impl Default for BulkLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

#[derive(Debug)]
struct InFlight {
    kind: String,
    total_bytes: u64,
    sha256: String,
    chunk_bytes: u32,
    next_seq: u32,
    buffer: Vec<u8>,
}

/// Assembles chunked transfers, refusing anything that does not match what was
/// declared.
#[derive(Debug)]
pub struct BulkReceiver {
    limits: BulkLimits,
    transfers: BTreeMap<TransferId, InFlight>,
}

impl BulkReceiver {
    pub fn new(limits: BulkLimits) -> Self {
        Self {
            limits,
            transfers: BTreeMap::new(),
        }
    }

    #[inline]
    pub fn in_flight(&self) -> usize {
        self.transfers.len()
    }

    /// Bytes currently buffered across all in-flight transfers.
    pub fn buffered_bytes(&self) -> u64 {
        self.transfers
            .values()
            .map(|entry| entry.buffer.len() as u64)
            .sum()
    }

    /// Processes one frame.
    pub fn accept(&mut self, frame: BulkFrame) -> BulkOutcome {
        match frame {
            BulkFrame::BulkBegin {
                transfer,
                kind,
                total_bytes,
                sha256,
                chunk_bytes,
            } => self.begin(transfer, kind, total_bytes, sha256, chunk_bytes),
            BulkFrame::BulkChunk {
                transfer,
                seq,
                data,
            } => self.chunk(transfer, seq, &data),
            BulkFrame::BulkEnd { transfer } => self.end(transfer),
            BulkFrame::BulkAbort { transfer, reason } => {
                self.transfers.remove(&transfer);
                BulkOutcome::Ack(BulkAck::BulkRefused {
                    transfer,
                    code: BulkErrorCode::Aborted,
                    detail: truncate(&reason, 200),
                })
            }
        }
    }

    fn begin(
        &mut self,
        transfer: TransferId,
        kind: String,
        total_bytes: u64,
        sha256: String,
        chunk_bytes: u32,
    ) -> BulkOutcome {
        if !is_sha256_hex(&sha256) {
            return refuse(
                transfer,
                BulkErrorCode::InvalidDigest,
                "digest must be 64 lowercase hex characters",
            );
        }
        if total_bytes > self.limits.max_transfer_bytes {
            return refuse(
                transfer,
                BulkErrorCode::TooLarge,
                format!(
                    "declared {total_bytes} bytes, this receiver accepts at most {}",
                    self.limits.max_transfer_bytes
                ),
            );
        }
        if self.transfers.contains_key(&transfer) {
            return refuse(
                transfer,
                BulkErrorCode::DuplicateTransfer,
                "a transfer with this id is already in flight",
            );
        }
        if self.transfers.len() >= self.limits.max_concurrent_transfers {
            return refuse(
                transfer,
                BulkErrorCode::TooManyTransfers,
                format!("{} transfers are already in flight", self.transfers.len()),
            );
        }
        let negotiated = chunk_bytes
            .min(u32::try_from(self.limits.max_chunk_payload_bytes).unwrap_or(u32::MAX))
            .max(1);
        // `total_bytes` was just checked against the ceiling the receiver
        // chose, so reserving it is bounded by a number this side approved.
        let capacity = usize::try_from(total_bytes).unwrap_or(usize::MAX);
        self.transfers.insert(
            transfer.clone(),
            InFlight {
                kind,
                total_bytes,
                sha256,
                chunk_bytes: negotiated,
                next_seq: 0,
                buffer: Vec::with_capacity(capacity),
            },
        );
        BulkOutcome::Ack(BulkAck::BulkAccepted {
            transfer,
            chunk_bytes: negotiated,
        })
    }

    fn chunk(&mut self, transfer: TransferId, seq: u32, data: &str) -> BulkOutcome {
        let Some(entry) = self.transfers.get_mut(&transfer) else {
            return refuse(
                transfer,
                BulkErrorCode::UnknownTransfer,
                "no transfer with this id is in flight",
            );
        };
        if seq != entry.next_seq {
            let expected = entry.next_seq;
            self.transfers.remove(&transfer);
            return fatal(
                transfer,
                BulkErrorCode::OutOfOrder,
                format!("expected chunk {expected}, received {seq}"),
            );
        }
        let decoded = match base64_decode(data) {
            Ok(bytes) => bytes,
            Err(detail) => {
                self.transfers.remove(&transfer);
                return refuse(transfer, BulkErrorCode::MalformedChunk, detail);
            }
        };
        if decoded.len() > entry.chunk_bytes as usize {
            let limit = entry.chunk_bytes;
            let got = decoded.len();
            self.transfers.remove(&transfer);
            return fatal(
                transfer,
                BulkErrorCode::ChunkTooLarge,
                format!("chunk carries {got} bytes, negotiated maximum is {limit}"),
            );
        }
        let would_be = entry.buffer.len() as u64 + decoded.len() as u64;
        if would_be > entry.total_bytes {
            let declared = entry.total_bytes;
            self.transfers.remove(&transfer);
            return fatal(
                transfer,
                BulkErrorCode::SizeOverrun,
                format!("chunks total {would_be} bytes, {declared} were declared"),
            );
        }
        entry.buffer.extend_from_slice(&decoded);
        entry.next_seq = entry.next_seq.saturating_add(1);
        let received_bytes = entry.buffer.len() as u64;
        BulkOutcome::Ack(BulkAck::BulkProgress {
            transfer,
            seq,
            received_bytes,
        })
    }

    fn end(&mut self, transfer: TransferId) -> BulkOutcome {
        let Some(entry) = self.transfers.remove(&transfer) else {
            return refuse(
                transfer,
                BulkErrorCode::UnknownTransfer,
                "no transfer with this id is in flight",
            );
        };
        let received = entry.buffer.len() as u64;
        if received != entry.total_bytes {
            return refuse(
                transfer,
                BulkErrorCode::SizeUnderrun,
                format!(
                    "received {received} bytes, {} were declared",
                    entry.total_bytes
                ),
            );
        }
        let digest = codevalanche_sha256::sha256_hex(&entry.buffer);
        if digest != entry.sha256 {
            return refuse(
                transfer,
                BulkErrorCode::DigestMismatch,
                format!(
                    "assembled bytes hash to {digest}, {} was declared",
                    entry.sha256
                ),
            );
        }
        let ack = BulkAck::BulkCompleted {
            transfer: transfer.clone(),
            total_bytes: entry.total_bytes,
            sha256: digest,
        };
        BulkOutcome::Completed {
            transfer,
            kind: entry.kind,
            bytes: entry.buffer,
            ack,
        }
    }

    /// Drops an in-flight transfer without an ack. Used when the session ends.
    pub fn forget(&mut self, transfer: &TransferId) -> bool {
        self.transfers.remove(transfer).is_some()
    }
}

fn refuse(transfer: TransferId, code: BulkErrorCode, detail: impl Into<String>) -> BulkOutcome {
    BulkOutcome::Ack(BulkAck::BulkRefused {
        transfer,
        code,
        detail: detail.into(),
    })
}

fn fatal(transfer: TransferId, code: BulkErrorCode, detail: impl Into<String>) -> BulkOutcome {
    BulkOutcome::Fatal {
        ack: BulkAck::BulkRefused {
            transfer,
            code,
            detail: detail.into(),
        },
        code,
    }
}

fn truncate(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &text[..end])
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Splits a payload into the frame sequence that transports it.
///
/// Returned as a `Vec` rather than an iterator because the caller almost always
/// needs the count up front to report progress, and a transfer whose size is
/// unknown until it is consumed cannot declare a total — which is the property
/// the receiver's bound depends on.
pub fn plan_transfer(
    transfer: TransferId,
    kind: &str,
    payload: &[u8],
    chunk_bytes: usize,
) -> Vec<BulkFrame> {
    let chunk = chunk_bytes.clamp(1, MAX_CHUNK_PAYLOAD_BYTES);
    let mut frames = Vec::with_capacity(payload.len().div_ceil(chunk) + 2);
    frames.push(BulkFrame::BulkBegin {
        transfer: transfer.clone(),
        kind: kind.to_owned(),
        total_bytes: payload.len() as u64,
        sha256: codevalanche_sha256::sha256_hex(payload),
        chunk_bytes: u32::try_from(chunk).unwrap_or(u32::MAX),
    });
    for (index, slice) in payload.chunks(chunk).enumerate() {
        frames.push(BulkFrame::BulkChunk {
            transfer: transfer.clone(),
            seq: u32::try_from(index).unwrap_or(u32::MAX),
            data: base64_encode(slice),
        });
    }
    frames.push(BulkFrame::BulkEnd { transfer });
    frames
}

// ---------------------------------------------------------------------------
// Base64
// ---------------------------------------------------------------------------
//
// Written here rather than depended on. This crate is the wire contract; a
// third-party codec in it is a supply-chain surface on the path every byte
// takes. `codevalanche-fs-journal` carries its own copy for the same reason — the
// duplication is 60 lines and is deliberate, because the alternative is a
// shared crate that exists only to hold them.

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with `=` padding.
#[expect(
    clippy::indexing_slicing,
    reason = "chunks(3) is nonempty; every alphabet index is masked to six bits for a 64-byte table"
)]
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Standard base64, refusing any character outside the alphabet and any
/// padding that is not at the very end.
pub fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err(format!(
            "base64 length {} is not a multiple of 4",
            bytes.len()
        ));
    }
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let quanta = bytes.len() / 4;
    let mut out = Vec::with_capacity(quanta * 3);
    for (index, &[b0, b1, b2, b3]) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let is_last = index + 1 == quanta;
        let pad = if is_last {
            usize::from(b3 == b'=') + usize::from(b2 == b'=')
        } else {
            0
        };
        if !is_last && [b0, b1, b2, b3].contains(&b'=') {
            return Err("base64 padding appears before the final quantum".to_owned());
        }
        if pad == 2 && b2 != b'=' {
            return Err("base64 padding is malformed".to_owned());
        }
        let value = |byte: u8| -> Result<u32, String> {
            match byte {
                b'A'..=b'Z' => Ok(u32::from(byte - b'A')),
                b'a'..=b'z' => Ok(u32::from(byte - b'a') + 26),
                b'0'..=b'9' => Ok(u32::from(byte - b'0') + 52),
                b'+' => Ok(62),
                b'/' => Ok(63),
                other => Err(format!("base64 contains byte 0x{other:02x}")),
            }
        };
        let c0 = value(b0)?;
        let c1 = value(b1)?;
        let c2 = if pad >= 2 { 0 } else { value(b2)? };
        let c3 = if pad >= 1 { 0 } else { value(b3)? };
        if (pad == 2 && c1 & 0x0f != 0) || (pad == 1 && c2 & 0x03 != 0) {
            return Err("base64 padding has nonzero unused bits".to_owned());
        }
        let triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        let [_, high, middle, low] = triple.to_be_bytes();
        out.push(high);
        if pad < 2 {
            out.push(middle);
        }
        if pad < 1 {
            out.push(low);
        }
    }
    Ok(out)
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation,
    reason = "tests assert fixture setup and intentionally bounded byte patterns"
)]
mod tests {
    use super::*;

    fn id(raw: &str) -> TransferId {
        TransferId::parse(raw).expect("valid transfer id")
    }

    fn drive(receiver: &mut BulkReceiver, frames: Vec<BulkFrame>) -> Vec<BulkOutcome> {
        frames
            .into_iter()
            .map(|frame| receiver.accept(frame))
            .collect()
    }

    #[test]
    fn transfer_ids_reject_control_characters_and_overlong_input() {
        assert!(TransferId::parse("t-1").is_some());
        assert!(TransferId::parse("").is_none());
        assert!(TransferId::parse("a/b").is_none());
        assert!(TransferId::parse("a\nb").is_none());
        assert!(TransferId::parse(&"a".repeat(65)).is_none());
        assert!(TransferId::parse(&"a".repeat(64)).is_some());
    }

    #[test]
    fn transfer_id_validation_cannot_be_bypassed_by_deserialization() {
        for invalid in [r#"""#, r#""a/b""#, r#""a\nb""#] {
            assert!(
                serde_json::from_str::<TransferId>(invalid).is_err(),
                "wire value {invalid} bypassed TransferId::parse"
            );
        }
    }

    #[test]
    fn base64_round_trips_every_length_class() {
        for len in 0..=200usize {
            let bytes: Vec<u8> = (0..len).map(|i| (i * 31 % 256) as u8).collect();
            let encoded = base64_encode(&bytes);
            assert_eq!(encoded.len() % 4, 0);
            assert_eq!(base64_decode(&encoded).expect("decode"), bytes, "len {len}");
        }
    }

    #[test]
    fn base64_refuses_nonzero_bits_that_would_be_discarded() {
        for encoded in ["Zh==", "Zv==", "Zm9=", "Zm/=", "AAABZh=="] {
            assert!(base64_decode(encoded).is_err(), "accepted {encoded}");
        }
        assert_eq!(base64_decode("Zg=="), Ok(b"f".to_vec()));
        assert_eq!(base64_decode("Zm8="), Ok(b"fo".to_vec()));
    }

    #[test]
    fn base64_refuses_malformed_input() {
        assert!(base64_decode("A").is_err());
        assert!(base64_decode("AAAA=AAA").is_err());
        assert!(base64_decode("A!AA").is_err());
        assert!(base64_decode("A=AA").is_err());
        assert!(base64_decode("====").is_err());
    }

    #[test]
    fn a_planned_transfer_round_trips_through_the_receiver() {
        let payload: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
        let frames = plan_transfer(id("t1"), "workspace-diff", &payload, 700);
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let outcomes = drive(&mut receiver, frames);

        assert!(matches!(outcomes[0].ack(), BulkAck::BulkAccepted { .. }));
        let last = outcomes.last().expect("outcomes");
        match last {
            BulkOutcome::Completed {
                kind, bytes, ack, ..
            } => {
                assert_eq!(kind, "workspace-diff");
                assert_eq!(bytes, &payload);
                assert!(matches!(ack, BulkAck::BulkCompleted { .. }));
            }
            other => panic!("expected completion, got {other:?}"),
        }
        assert_eq!(
            receiver.in_flight(),
            0,
            "a completed transfer must be dropped"
        );
    }

    #[test]
    fn an_empty_payload_completes() {
        let frames = plan_transfer(id("empty"), "nothing", b"", 64);
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let outcomes = drive(&mut receiver, frames);
        match outcomes.last().expect("outcomes") {
            BulkOutcome::Completed { bytes, .. } => assert!(bytes.is_empty()),
            other => panic!("expected completion, got {other:?}"),
        }
    }

    #[test]
    fn a_declared_size_over_the_ceiling_is_refused_before_any_byte_arrives() {
        let mut receiver = BulkReceiver::new(BulkLimits::TINY);
        let outcome = receiver.accept(BulkFrame::BulkBegin {
            transfer: id("big"),
            kind: "x".to_owned(),
            total_bytes: 1_000_000,
            sha256: "a".repeat(64),
            chunk_bytes: 64,
        });
        match outcome.ack() {
            BulkAck::BulkRefused { code, .. } => assert_eq!(*code, BulkErrorCode::TooLarge),
            other => panic!("expected refusal, got {other:?}"),
        }
        assert!(
            !outcome.is_fatal(),
            "declining a size is not a framing violation"
        );
        assert_eq!(receiver.in_flight(), 0);
        assert_eq!(receiver.buffered_bytes(), 0);
    }

    #[test]
    fn a_bad_digest_declaration_is_refused() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        for bad in ["", "xyz", &"A".repeat(64), &"a".repeat(63), &"a".repeat(65)] {
            let outcome = receiver.accept(BulkFrame::BulkBegin {
                transfer: id("t"),
                kind: "x".to_owned(),
                total_bytes: 4,
                sha256: bad.to_owned(),
                chunk_bytes: 64,
            });
            match outcome.ack() {
                BulkAck::BulkRefused { code, .. } => {
                    assert_eq!(*code, BulkErrorCode::InvalidDigest, "for {bad:?}")
                }
                other => panic!("expected refusal for {bad:?}, got {other:?}"),
            }
        }
    }

    #[test]
    fn an_out_of_order_chunk_is_session_fatal() {
        let payload = vec![7u8; 300];
        let mut frames = plan_transfer(id("t"), "x", &payload, 100);
        // Swap the second and third chunks.
        frames.swap(1, 2);
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let outcomes = drive(&mut receiver, frames);
        let violation = outcomes
            .iter()
            .find(|outcome| outcome.is_fatal())
            .expect("fatal");
        match violation {
            BulkOutcome::Fatal { code, .. } => {
                assert_eq!(*code, BulkErrorCode::OutOfOrder);
                assert!(code.is_session_fatal());
            }
            other => panic!("expected fatal, got {other:?}"),
        }
        assert_eq!(
            receiver.in_flight(),
            0,
            "a violating transfer must be dropped"
        );
    }

    #[test]
    fn overrunning_the_declared_size_is_session_fatal_and_frees_the_buffer() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        receiver.accept(BulkFrame::BulkBegin {
            transfer: id("t"),
            kind: "x".to_owned(),
            total_bytes: 4,
            sha256: codevalanche_sha256::sha256_hex(b"abcd"),
            chunk_bytes: 1024,
        });
        let outcome = receiver.accept(BulkFrame::BulkChunk {
            transfer: id("t"),
            seq: 0,
            data: base64_encode(b"abcdefgh"),
        });
        match &outcome {
            BulkOutcome::Fatal { code, .. } => assert_eq!(*code, BulkErrorCode::SizeOverrun),
            other => panic!("expected fatal, got {other:?}"),
        }
        assert_eq!(receiver.buffered_bytes(), 0);
    }

    #[test]
    fn ending_early_is_an_underrun_refusal_not_a_fatal() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        receiver.accept(BulkFrame::BulkBegin {
            transfer: id("t"),
            kind: "x".to_owned(),
            total_bytes: 8,
            sha256: codevalanche_sha256::sha256_hex(b"abcdefgh"),
            chunk_bytes: 1024,
        });
        receiver.accept(BulkFrame::BulkChunk {
            transfer: id("t"),
            seq: 0,
            data: base64_encode(b"abcd"),
        });
        let outcome = receiver.accept(BulkFrame::BulkEnd { transfer: id("t") });
        assert!(!outcome.is_fatal());
        match outcome.ack() {
            BulkAck::BulkRefused { code, .. } => assert_eq!(*code, BulkErrorCode::SizeUnderrun),
            other => panic!("expected refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_digest_that_does_not_match_the_bytes_is_caught_at_completion() {
        let payload = b"the quick brown fox".to_vec();
        let mut frames = plan_transfer(id("t"), "x", &payload, 8);
        if let BulkFrame::BulkBegin { sha256, .. } = &mut frames[0] {
            *sha256 = codevalanche_sha256::sha256_hex(b"something else entirely");
        }
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let outcomes = drive(&mut receiver, frames);
        match outcomes.last().expect("outcomes").ack() {
            BulkAck::BulkRefused { code, .. } => assert_eq!(*code, BulkErrorCode::DigestMismatch),
            other => panic!("expected digest refusal, got {other:?}"),
        }
    }

    #[test]
    fn chunks_for_an_unknown_transfer_are_refused_without_allocating() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        let outcome = receiver.accept(BulkFrame::BulkChunk {
            transfer: id("ghost"),
            seq: 0,
            data: base64_encode(b"data"),
        });
        assert!(!outcome.is_fatal());
        match outcome.ack() {
            BulkAck::BulkRefused { code, .. } => assert_eq!(*code, BulkErrorCode::UnknownTransfer),
            other => panic!("expected refusal, got {other:?}"),
        }
        assert_eq!(receiver.buffered_bytes(), 0);
    }

    #[test]
    fn concurrency_is_capped_and_a_duplicate_id_is_refused() {
        let mut receiver = BulkReceiver::new(BulkLimits::TINY);
        let begin = |name: &str| BulkFrame::BulkBegin {
            transfer: id(name),
            kind: "x".to_owned(),
            total_bytes: 4,
            sha256: codevalanche_sha256::sha256_hex(b"abcd"),
            chunk_bytes: 64,
        };
        assert!(matches!(
            receiver.accept(begin("a")).ack(),
            BulkAck::BulkAccepted { .. }
        ));
        assert!(matches!(
            receiver.accept(begin("b")).ack(),
            BulkAck::BulkAccepted { .. }
        ));
        match receiver.accept(begin("c")).ack() {
            BulkAck::BulkRefused { code, .. } => assert_eq!(*code, BulkErrorCode::TooManyTransfers),
            other => panic!("expected cap refusal, got {other:?}"),
        }
        match receiver.accept(begin("a")).ack() {
            BulkAck::BulkRefused { code, .. } => {
                assert_eq!(*code, BulkErrorCode::DuplicateTransfer)
            }
            other => panic!("expected duplicate refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_chunk_larger_than_negotiated_is_fatal() {
        let mut receiver = BulkReceiver::new(BulkLimits::TINY);
        let payload = vec![1u8; 512];
        // TINY caps the transfer at 1024 bytes and the chunk at 64.
        receiver.accept(BulkFrame::BulkBegin {
            transfer: id("t"),
            kind: "x".to_owned(),
            total_bytes: payload.len() as u64,
            sha256: codevalanche_sha256::sha256_hex(&payload),
            chunk_bytes: 4096,
        });
        let outcome = receiver.accept(BulkFrame::BulkChunk {
            transfer: id("t"),
            seq: 0,
            data: base64_encode(&payload[..128]),
        });
        match &outcome {
            BulkOutcome::Fatal { code, .. } => assert_eq!(*code, BulkErrorCode::ChunkTooLarge),
            other => panic!("expected fatal, got {other:?}"),
        }
    }

    #[test]
    fn every_chunk_frame_fits_inside_the_control_plane_frame_budget() {
        let payload = vec![0xABu8; MAX_CHUNK_PAYLOAD_BYTES * 2 + 17];
        let frames = plan_transfer(id("t"), "big", &payload, MAX_CHUNK_PAYLOAD_BYTES);
        for frame in &frames {
            let line = serde_json::to_string(frame).expect("serialize");
            assert!(
                line.len() < crate::MAX_FRAME_BYTES,
                "{} frame is {} bytes (plus a newline), budget is {}",
                frame.wire_name(),
                line.len(),
                crate::MAX_FRAME_BYTES
            );
        }
    }

    #[test]
    fn frames_and_acks_round_trip_through_json() {
        let frames = plan_transfer(id("t"), "kind", b"hello world", 4);
        for frame in frames {
            let json = serde_json::to_string(&frame).expect("serialize");
            let back: BulkFrame = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(back, frame);
        }
        let acks = [
            BulkAck::BulkAccepted {
                transfer: id("t"),
                chunk_bytes: 64,
            },
            BulkAck::BulkProgress {
                transfer: id("t"),
                seq: 3,
                received_bytes: 12,
            },
            BulkAck::BulkCompleted {
                transfer: id("t"),
                total_bytes: 12,
                sha256: codevalanche_sha256::sha256_hex(b"hello world"),
            },
            BulkAck::BulkRefused {
                transfer: id("t"),
                code: BulkErrorCode::TooLarge,
                detail: "no".to_owned(),
            },
        ];
        for ack in acks {
            let json = serde_json::to_string(&ack).expect("serialize");
            let back: BulkAck = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(back, ack);
        }
    }

    #[test]
    fn aborting_drops_the_buffer_and_reports_the_reason_truncated() {
        let mut receiver = BulkReceiver::new(BulkLimits::DEFAULT);
        receiver.accept(BulkFrame::BulkBegin {
            transfer: id("t"),
            kind: "x".to_owned(),
            total_bytes: 8,
            sha256: codevalanche_sha256::sha256_hex(b"abcdefgh"),
            chunk_bytes: 1024,
        });
        receiver.accept(BulkFrame::BulkChunk {
            transfer: id("t"),
            seq: 0,
            data: base64_encode(b"abcd"),
        });
        assert_eq!(receiver.buffered_bytes(), 4);
        let outcome = receiver.accept(BulkFrame::BulkAbort {
            transfer: id("t"),
            reason: "z".repeat(500),
        });
        match outcome.ack() {
            BulkAck::BulkRefused { code, detail, .. } => {
                assert_eq!(*code, BulkErrorCode::Aborted);
                assert!(
                    detail.len() <= 204,
                    "reason must be truncated, got {}",
                    detail.len()
                );
            }
            other => panic!("expected abort refusal, got {other:?}"),
        }
        assert_eq!(receiver.buffered_bytes(), 0);
        assert_eq!(receiver.in_flight(), 0);
    }

    #[test]
    fn session_fatal_classification_is_explicit_and_stable() {
        for code in [
            BulkErrorCode::OutOfOrder,
            BulkErrorCode::SizeOverrun,
            BulkErrorCode::ChunkTooLarge,
        ] {
            assert!(code.is_session_fatal(), "{code} must be fatal");
        }
        for code in [
            BulkErrorCode::TooLarge,
            BulkErrorCode::TooManyTransfers,
            BulkErrorCode::DuplicateTransfer,
            BulkErrorCode::UnknownTransfer,
            BulkErrorCode::InvalidTransferId,
            BulkErrorCode::InvalidDigest,
            BulkErrorCode::MalformedChunk,
            BulkErrorCode::SizeUnderrun,
            BulkErrorCode::DigestMismatch,
            BulkErrorCode::Aborted,
        ] {
            assert!(!code.is_session_fatal(), "{code} must be recoverable");
        }
    }
}
