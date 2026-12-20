//! One round lease per Projects operation
//! (`readCodevalancheProjectsLocalRoundAcquisitionId`, `managedLocalRoundLease.ts`,
//! and the marker it trusts, `codevalancheProjectsInputOrigin.ts` /
//! `codevalancheProjectsInputMarker.ts`).
//!
//! A run whose input carries a Projects marker that the Projects owner vouches
//! for acquires its round under an id derived from the operation and the run,
//! so a retried operation names the same lease in the engine's registry. Any
//! other run draws a fresh id. The data never attests its own origin: with no
//! verifier installed, or one that does not vouch, the id is not derived.
use codevalanche_ai_connections::trim_ecma;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// The Projects owner's attestation of a candidate (Node: the verifier the
/// server composition registers): the run, the parsed marker, the input.
pub type Verifier = Arc<dyn Fn(&str, &Value, &Value) -> bool + Send + Sync>;

const MARKER_KEYS: [&str; 14] = [
    "v", "operationId", "effectId", "assignmentId", "assignmentRevision", "controllerTerm", "recipientGeneration", "planHash", "tenantId", "principalId",
    "projectId", "sourceRunId", "targetSnapshotRef", "threadId",
];

fn is_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        // zod 4 measures a string in code points, not UTF-16 units.
        (1..=512).contains(&id.chars().count()) && trim_ecma(id) == id
    })
}
/// `z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)`.
fn is_revision(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n))
}

/// `parseCodevalancheProjectsInputMarker`: the strict shape, nothing more.
pub fn parse_marker(value: &Value) -> Option<&serde_json::Map<String, Value>> {
    let marker = value.as_object()?;
    let exact = marker.len() == MARKER_KEYS.len() && MARKER_KEYS.iter().all(|key| marker.contains_key(*key));
    let plan = marker["planHash"].as_str().is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    (exact
        && marker["v"].as_f64() == Some(1.0)
        && ["operationId", "effectId", "assignmentId", "tenantId", "principalId", "projectId", "sourceRunId", "targetSnapshotRef", "threadId"].iter().all(|key| is_id(&marker[*key]))
        && ["assignmentRevision", "controllerTerm", "recipientGeneration"].iter().all(|key| is_revision(&marker[*key]))
        && plan)
        .then_some(marker)
}

/// `readCodevalancheProjectsLocalRoundAcquisitionId`: `None` leaves the
/// caller to draw a fresh id.
pub fn acquisition_id(run_id: Option<&str>, input: &Value, verifier: Option<&Verifier>) -> Option<String> {
    let run_id = run_id.filter(|id| !id.is_empty())?;
    // `isVerifiedCodevalancheProjectsInput`: fail closed.
    input.as_object()?;
    let marker = parse_marker(&input["projectsInput"])?;
    let marker_value = Value::Object(marker.clone());
    if !verifier?(run_id, &marker_value, input) {
        return None;
    }
    let seed = serde_json::to_string(&serde_json::json!(["projects-local-round:v1", marker["operationId"], run_id])).ok()?;
    let digest: String = Sha256::digest(seed.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("{}-{}-{}-{}-{}", &digest[0..8], &digest[8..12], &digest[12..16], &digest[16..20], &digest[20..32]))
}
