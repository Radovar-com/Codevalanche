//! A run's observation is accepted only against the instance held by its request lease.
//!
//! D10 (round 2): the observation names a PLAN and a CAPACITY, not a process. A
//! reload of the same model with the same window (`contextWindowTokens`) whose
//! plan (`planVersion`, the receipt's `planId`) is the observed one, or whose
//! plan moved but whose CAPACITY did not, is the same instance for the run. So
//! an idle eviction or another conversation's switch between two requests of
//! one run is waited out and re-admitted, also when the reload stepped GPU
//! layers down on a busier card (Q2: `planId` hashes the launched placement).
//! A capacity change, a plan this control plane never published, or a
//! different control plane (`engineGeneration`) is refused, typed.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::VecDeque;

pub(crate) const HEADER: &str = "X-Codevalanche-Instance-Binding";
pub(crate) const CHANGED: &str = "local_engine_instance_changed";
const INVALID: &str = "local_engine_instance_binding_invalid";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InstanceBinding {
    engine_generation: u64,
    model_generation: u64,
    plan_version: String,
    context_window_tokens: u64,
}

/// What the held instance means for a bound request.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Admission {
    /// Loaded with the plan and capacity the run observed: the same load, or a
    /// reload that produced the identical plan.
    Current,
    /// Not loaded for this tag (idle eviction, a Stop, another conversation's
    /// switch, a load in progress): reload it, then admit again.
    Reload,
}

pub(crate) fn parse(header: &str) -> Result<InstanceBinding, &'static str> {
    if header.len() > 512 {
        return Err(INVALID);
    }
    let binding: InstanceBinding = serde_json::from_str(header).map_err(|_| INVALID)?;
    if binding.engine_generation == 0 || binding.model_generation == 0 || binding.context_window_tokens == 0
        || binding.plan_version.len() != 64 || !binding.plan_version.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err(INVALID);
    }
    Ok(binding)
}

/// What a run's observation binds: the admitted window, KV format, batch and
/// ubatch, and the artifact, runtime-descriptor and template digests. NOT the
/// GPU layer count or the device: the placement a reload settles on may differ
/// with the card's load while the context the run relies on does not. `None`
/// when the receipt does not state its capacity.
pub(crate) fn capacity_identity(receipt: &Value) -> Option<String> {
    let accepted = &receipt["accepted"];
    let canonical = json!({
        "contextPerSlot": accepted["contextPerSlot"].as_u64().filter(|tokens| *tokens > 0)?,
        "kvCacheType": accepted["kvCacheType"].as_str()?,
        "batchSize": accepted["batchSize"].as_u64()?,
        "ubatchSize": accepted["ubatchSize"],
        "artifactSha256": receipt["artifactSha256"].as_str()?,
        "runtimeDescriptorSha256": receipt["runtimeDescriptorSha256"].as_str()?,
        "templateSha256": receipt["templateSha256"],
    });
    Some(codevalanche_sha256::sha256_hex(canonical.to_string().as_bytes()))
}

/// The capacity of each plan this control plane published, newest last. A
/// binding names its plan by `planVersion`; this is how a later reload's plan
/// is compared with it. Bounded: a plan older than the last
/// [`PublishedCapacities::LIMIT`] loads is unknown, and an unknown plan is
/// refused. Process-local, like the engine generation a binding must match.
#[derive(Default)]
pub(crate) struct PublishedCapacities(VecDeque<(String, String)>);

impl PublishedCapacities {
    pub(crate) const LIMIT: usize = 32;

    /// Called with every receipt the runtime commits as ready.
    pub(crate) fn remember(&mut self, receipt: &Value) {
        let (Some(plan), Some(capacity)) = (receipt["planId"].as_str(), capacity_identity(receipt)) else { return };
        self.0.retain(|(known, _)| known != plan);
        if self.0.len() == Self::LIMIT {
            self.0.pop_front();
        }
        self.0.push_back((plan.to_owned(), capacity));
    }

    pub(crate) fn of(&self, plan: &str) -> Option<String> {
        self.0.iter().find(|(known, _)| known == plan).map(|(_, capacity)| capacity.clone())
    }
}

#[cfg(test)]
pub(crate) fn admit(binding: &InstanceBinding, expected_tag: &str, snapshot: &Value,
    published: impl FnOnce(&str) -> Option<String>) -> Result<Admission, &'static str> {
    admit_live(
        binding, snapshot["generation"].as_u64(),
        snapshot["modelReady"] == true && snapshot["tag"].as_str() == Some(expected_tag),
        snapshot["contextWindowTokens"].as_u64(), snapshot["planVersion"].as_str(),
        &snapshot["executionReceipt"], published,
    )
}

/// Borrow the committed facts while the request holds its lease. The
/// receipt is consulted for capacity only if the plan actually moved.
pub(crate) fn admit_live(
    binding: &InstanceBinding,
    generation: Option<u64>,
    ready_for_tag: bool,
    window: Option<u64>,
    plan_version: Option<&str>,
    receipt: &Value,
    published: impl FnOnce(&str) -> Option<String>,
) -> Result<Admission, &'static str> {
    if generation != Some(binding.engine_generation) {
        return Err(CHANGED);
    }
    if !ready_for_tag {
        return Ok(Admission::Reload);
    }
    // `modelGeneration` may have moved (a reload); the window may not.
    if window != Some(binding.context_window_tokens) {
        return Err(CHANGED);
    }
    if plan_version == Some(binding.plan_version.as_str()) {
        return Ok(Admission::Current);
    }
    // The plan moved. The same capacity (only the placement differs) is the
    // same instance; anything else, or a plan never published, is a change.
    match (published(&binding.plan_version), capacity_identity(receipt)) {
        (Some(observed), Some(current)) if observed == current => Ok(Admission::Current),
        _ => Err(CHANGED),
    }
}

/// The strict check of one header against one snapshot: the instance is the
/// current one with the observed plan and capacity. A model that must first be
/// reloaded is not current.
#[cfg(test)]
pub(crate) fn validate(header: &str, expected_tag: &str, snapshot: &Value) -> Result<(), &'static str> {
    match admit(&parse(header)?, expected_tag, snapshot, |_| None)? {
        Admission::Current => Ok(()),
        Admission::Reload => Err(CHANGED),
    }
}

#[cfg(test)]
mod lot_c {
    use super::*;
    use serde_json::json;
    fn snapshot() -> Value { json!({"modelReady":true,"tag":"fixture","generation":4,"modelGeneration":7,"planVersion":"a".repeat(64),"contextWindowTokens":32768}) }
    fn header() -> String { json!({"engineGeneration":4,"modelGeneration":7,"planVersion":"a".repeat(64),"contextWindowTokens":32768}).to_string() }
    #[test]
    fn current_instance_accepts_concurrent_requests_without_consuming_the_observation() {
        for _ in 0..2 { assert!(validate(&header(), "fixture", &snapshot()).is_ok()); }
    }
    #[test]
    fn a_plan_capacity_or_control_plane_change_never_reuses_context() {
        for (field, value) in [("planVersion",json!("b".repeat(64))),("contextWindowTokens",json!(16384)),("generation",json!(5))] {
            let mut current=snapshot(); current[field]=value;
            assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &current, |_| None), Err(CHANGED), "{field}");
        }
    }
    #[test]
    fn a_reload_with_the_same_plan_and_window_is_the_same_instance_for_the_run() {
        // D10: an idle eviction then a reload moved only modelGeneration.
        let mut reloaded = snapshot(); reloaded["modelGeneration"] = json!(9);
        assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &reloaded, |_| None), Ok(Admission::Current));
        // Evicted, stopped, switched away or still loading: reload first.
        for (field, value) in [("modelReady",json!(false)),("tag",json!("switched"))] {
            let mut current=snapshot(); current[field]=value;
            assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &current, |_| None), Ok(Admission::Reload), "{field}");
            assert_eq!(validate(&header(), "fixture", &current), Err(CHANGED), "{field}");
        }
    }
    fn receipt(plan: char, layers: u64, device: &str) -> Value {
        json!({"planId":plan.to_string().repeat(64),"artifactSha256":"1".repeat(64),"runtimeDescriptorSha256":"2".repeat(64),"templateSha256":null,
            "accepted":{"contextPerSlot":32768,"kvCacheType":"q8_0","batchSize":512,"gpuLayers":layers,"device":device}})
    }
    #[test]
    fn a_moved_plan_with_the_observed_capacity_is_the_same_instance() {
        // Q2: the reload on a busier card launched fewer GPU layers on another
        // device, so the receipt's planId moved. The capacity did not.
        let mut published = PublishedCapacities::default();
        published.remember(&receipt('a', 48, "Vulkan0"));
        let mut reloaded = snapshot(); reloaded["planVersion"] = json!("b".repeat(64));
        reloaded["executionReceipt"] = receipt('b', 30, "Vulkan1");
        assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &reloaded, |plan| published.of(plan)), Ok(Admission::Current));
        // Every capacity fact is bound; a plan never published is unknown.
        for (field, value) in [("contextPerSlot",json!(16384)),("kvCacheType",json!("f16")),("batchSize",json!(256)),("ubatchSize",json!(128))] {
            let mut changed = reloaded.clone(); changed["executionReceipt"]["accepted"][field] = value;
            assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &changed, |plan| published.of(plan)), Err(CHANGED), "{field}");
        }
        for field in ["artifactSha256","runtimeDescriptorSha256","templateSha256"] {
            let mut changed = reloaded.clone(); changed["executionReceipt"][field] = json!("3".repeat(64));
            assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &changed, |plan| published.of(plan)), Err(CHANGED), "{field}");
        }
        assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &reloaded, |_| None), Err(CHANGED));
        let mut unstated = reloaded.clone(); unstated["executionReceipt"] = Value::Null;
        assert_eq!(admit(&parse(&header()).unwrap(), "fixture", &unstated, |plan| published.of(plan)), Err(CHANGED));
    }
    #[test]
    fn published_capacities_are_bounded_and_forget_the_oldest_plan() {
        let mut published = PublishedCapacities::default();
        let plan = |index: usize| { let mut receipt = receipt('a', 48, "Vulkan0"); receipt["planId"] = json!(format!("{index:064x}")); receipt };
        for index in 0..=PublishedCapacities::LIMIT { published.remember(&plan(index)); }
        assert_eq!(published.0.len(), PublishedCapacities::LIMIT);
        assert_eq!(published.of(&format!("{:064x}", 0)), None, "the oldest plan is unknown");
        assert!(published.of(&format!("{:064x}", PublishedCapacities::LIMIT)).is_some());
        published.remember(&json!({"planId":"c".repeat(64)}));
        assert_eq!(published.of(&"c".repeat(64)), None, "a receipt without its capacity is not remembered");
    }
    #[test]
    fn missing_and_malformed_facts_are_refused() {
        assert!(validate("{}", "fixture", &snapshot()).is_err());
        assert!(validate(&header(), "fixture", &json!({})).is_err());
        assert!(validate(&"x".repeat(513), "fixture", &snapshot()).is_err());
    }
}
