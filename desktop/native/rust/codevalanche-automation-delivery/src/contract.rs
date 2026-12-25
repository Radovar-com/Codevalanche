use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_STATE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_AUTHORITIES: usize = 1_024;
pub const MAX_RETRY_SOURCES_PER_AUTHORITY: usize = 32;
pub const MAX_RETRY_SOURCES_GLOBAL: usize = 1_024;
pub const MAX_PROJECTIONS: usize = 256;
pub const LEASE_DURATION_MS: i64 = 60_000;
pub const MAX_PARKED: usize = 32;
pub const MAX_ANSWERS: usize = 64;
pub const MAX_ANSWER_BYTES: usize = 64 * 1024;
pub const MAX_HEARTBEAT_INTERVAL_MS: i64 = 20_000;
pub const RETRY_SOURCE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthorityError {
    code: &'static str,
    detail: String,
    resume_at_ms: Option<i64>,
}

impl AuthorityError {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
            resume_at_ms: None,
        }
    }

    /// The wall clock is behind the persisted mark; work resumes once it
    /// passes `high_water_ms` again, which the refusal reports to the UI.
    pub fn clock_regressed(high_water_ms: i64) -> Self {
        Self {
            code: "clock_regressed",
            detail: "wall clock moved behind the persisted high-water mark".into(),
            resume_at_ms: Some(high_water_ms),
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn resume_at_ms(&self) -> Option<i64> {
        self.resume_at_ms
    }
}

impl fmt::Display for AuthorityError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for AuthorityError {}

pub type AuthorityResult<T> = Result<T, AuthorityError>;

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct AuthorityIdV1(String);

impl AuthorityIdV1 {
    pub fn parse(value: &str) -> AuthorityResult<Self> {
        let mut parts = value.splitn(3, ':');
        let version = parts.next().unwrap_or_default();
        let digest = parts.next().unwrap_or_default();
        let automation_id = parts.next().unwrap_or_default();
        let digest_valid = digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase());
        let automation_valid = !automation_id.is_empty()
            && automation_id.len() <= 128
            && automation_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'));
        if version != "adv1" || !digest_valid || !automation_valid {
            return Err(AuthorityError::new(
                "authority_id_invalid",
                "expected adv1:<lowercase sha256>:<automation id>",
            ));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for AuthorityIdV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        Self::parse(&value).map_err(serde::de::Error::custom)
    }
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchedulePresetV1 {
    Hourly,
    Daily,
    Weekdays,
    Weekly,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleSpecV1 {
    pub preset: SchedulePresetV1,
    pub hour: u8,
    pub minute: u8,
    pub weekday: Option<u8>,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MisfirePolicyV1 {
    RunOnce,
    Skip,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetryStrategyV1 {
    None,
    Fixed,
    Exponential,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryPolicyV1 {
    pub strategy: RetryStrategyV1,
    pub max_attempts: u16,
    pub base_delay_ms: i64,
    pub max_delay_ms: i64,
    pub retry_canceled: bool,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorityProjectionV1 {
    pub authority_id: AuthorityIdV1,
    pub automation_id: String,
    pub workspace_root_digest: String,
    pub revision: u64,
    pub fingerprint: String,
    pub created_at_ms: i64,
    pub enabled: bool,
    pub time_zone: String,
    pub schedule: Option<ScheduleSpecV1>,
    pub misfire_policy: MisfirePolicyV1,
    pub retry_policy: RetryPolicyV1,
    pub cooldown_until_ms: Option<i64>,
    pub definition_fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpsertModeV1 {
    Disabled,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryKindV1 {
    Scheduled,
    CatchUp,
    Retry,
    Manual,
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DeliveryIdentityV1 {
    Schedule {
        authority_id: AuthorityIdV1,
        scheduled_for_ms: i64,
    },
    Retry {
        authority_id: AuthorityIdV1,
        root_occurrence_id: String,
        source_delivery_id: String,
        source_run_id: String,
        attempt: u16,
    },
    Manual {
        authority_id: AuthorityIdV1,
        invocation_sequence: u64,
        manual_of_run_id: Option<String>,
    },
}

impl DeliveryIdentityV1 {
    pub fn scheduled_for_ms(&self) -> Option<i64> {
        match self {
            Self::Schedule {
                scheduled_for_ms, ..
            } => Some(*scheduled_for_ms),
            _ => None,
        }
    }

    pub fn attempt(&self) -> u16 {
        match self {
            Self::Retry { attempt, .. } => *attempt,
            _ => 1,
        }
    }

    pub fn occurrence_id(&self) -> String {
        match self {
            Self::Schedule {
                authority_id,
                scheduled_for_ms,
            } => format!("sched:{}:{scheduled_for_ms}", authority_id.as_str()),
            Self::Retry {
                root_occurrence_id,
                source_delivery_id,
                attempt,
                ..
            } => format!("retry:{root_occurrence_id}:{source_delivery_id}:{attempt}"),
            Self::Manual {
                authority_id,
                invocation_sequence,
                ..
            } => format!("manual:{}:{invocation_sequence}", authority_id.as_str()),
        }
    }
}

#[cfg_attr(feature = "contract-schema", derive(schemars::JsonSchema))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliveryLeaseV1 {
    pub authority_id: AuthorityIdV1,
    pub claim_id: String,
    pub lease_owner_id: String,
    pub delivery_id: String,
    pub run_id: String,
    #[serde(rename = "deliveryKind")]
    pub kind: DeliveryKindV1,
    pub identity: DeliveryIdentityV1,
    pub root_occurrence_id: String,
    pub definition_fingerprint: String,
    pub retry_policy: RetryPolicyV1,
    pub claimed_at_ms: i64,
    pub heartbeat_at_ms: i64,
    pub lease_expires_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionOutcomeV1 {
    Success,
    NoFindings,
    WaitingReview,
    Failed,
    Canceled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetrySourceV1 {
    pub source_delivery_id: String,
    pub source_run_id: String,
    pub root_occurrence_id: String,
    pub definition_fingerprint: String,
    pub next_attempt: u16,
    pub due_at_ms: i64,
    pub expires_at_ms: i64,
    pub retry_policy: RetryPolicyV1,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorityRecordV1 {
    pub projection: AuthorityProjectionV1,
    pub active: bool,
    pub scheduled_through_ms: Option<i64>,
    /// A due occurrence that could not start because the single install-wide
    /// lease was held by another delivery. The high-water mark above records
    /// that the slot was SEEN; this records that it is still OWED, so a
    /// collision postpones an occurrence instead of destroying it. Absent from
    /// the document whenever nothing is owed, which is the ordinary case.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_occurrence_ms: Option<i64>,
    pub next_manual_sequence: u64,
    pub retry_sources: Vec<RetrySourceV1>,
    pub legacy_running_run_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorityProjectionEventV1 {
    pub projection_id: String,
    pub kind: String,
    pub authority_id: AuthorityIdV1,
    pub delivery_id: Option<String>,
    pub run_id: Option<String>,
    pub scheduled_for_ms: Option<i64>,
    pub skip_reason: Option<String>,
    pub outcome: Option<CompletionOutcomeV1>,
    pub interrupted_by_restart: bool,
    pub completion_source: Option<String>,
    pub occurred_at_ms: i64,
    pub lease: Option<DeliveryLeaseV1>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorityStateV1 {
    pub schema_version: u32,
    pub state_epoch: String,
    pub generation: u64,
    pub projection_generation: u64,
    pub clock_high_water_ms: i64,
    pub authorities: BTreeMap<String, AuthorityRecordV1>,
    pub active: Option<DeliveryLeaseV1>,
    /// Deliveries that wait outside the one working place (`authority/parked.rs`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parked: Vec<ParkedLeaseV1>,
    /// The owner's answers that have not reached their agents yet (`authority/answers.rs`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub answers: Vec<UndeliveredAnswerV1>,
    pub projections: Vec<AuthorityProjectionEventV1>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParkedLeaseV1 {
    pub lease: DeliveryLeaseV1,
    /// The wait is over and its agent works again: no other delivery starts meanwhile.
    pub working: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndeliveredAnswerV1 {
    pub delivery_id: String,
    /// The question it answers, unique within its delivery.
    pub key: String,
    /// The answer as the native owner delivers it; opaque here.
    pub body: String,
    /// Another delivery works in the same folder: it is given after that one ends.
    pub waits: bool,
    /// The last try to give it failed: it is tried again, and stops no other delivery.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stuck: bool,
}

impl AuthorityStateV1 {
    pub fn new(state_epoch: impl Into<String>) -> Self {
        Self {
            schema_version: 1,
            state_epoch: state_epoch.into(),
            generation: 0,
            projection_generation: 0,
            clock_high_water_ms: 0,
            authorities: BTreeMap::new(),
            active: None,
            parked: Vec::new(),
            answers: Vec::new(),
            projections: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedOccurrenceV1 {
    pub authority_id: AuthorityIdV1,
    pub scheduled_for_ms: i64,
    pub skip_reason: String,
}

// A host handles one bounded request at a time, so keeping the lease inline avoids
// allocation without creating an accumulated stack or collection cost.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthorityDecisionV1 {
    Leased(DeliveryLeaseV1),
    Skipped(SkippedOccurrenceV1),
    NoDue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReconcileReceiptV1 {
    pub expired: usize,
    pub retry_expired: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompletionReceiptV1 {
    pub lease: DeliveryLeaseV1,
    pub retry_scheduled_for_ms: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationDeliveryRequestV1 {
    pub protocol_version: u32,
    pub request_id: String,
    pub operation: AutomationDeliveryOperationV1,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AutomationDeliveryOperationV1 {
    UpsertAuthority {
        mode: UpsertModeV1,
        projection: AuthorityProjectionV1,
        legacy_running_run_ids: Vec<String>,
    },
    ActivateAuthority {
        authority_id: AuthorityIdV1,
        fingerprint: String,
        reconciled_legacy_run_ids: Vec<String>,
    },
    DisableAuthority {
        authority_id: AuthorityIdV1,
        fingerprint: String,
    },
    /// The definition is gone: the entry leaves the scheduler, with its unacknowledged events.
    RetireAuthority {
        authority_id: AuthorityIdV1,
        fingerprint: String,
    },
    ClaimDue {
        authority_id: AuthorityIdV1,
        fingerprint: String,
        lease_owner_id: String,
    },
    ClaimManual {
        authority_id: AuthorityIdV1,
        fingerprint: String,
        lease_owner_id: String,
        manual_of_run_id: Option<String>,
    },
    Heartbeat {
        authority_id: AuthorityIdV1,
        claim_id: String,
        lease_owner_id: String,
    },
    Complete {
        authority_id: AuthorityIdV1,
        claim_id: String,
        lease_owner_id: String,
        outcome: CompletionOutcomeV1,
    },
    Cancel {
        authority_id: AuthorityIdV1,
        claim_id: String,
        lease_owner_id: String,
    },
    ReconcileExpired,
    PeekProjection {
        #[serde(default)]
        workspace_root_digests: Option<Vec<String>>,
    },
    AckProjection {
        projection_id: String,
    },
    DefinitionReferences {
        authority_id: AuthorityIdV1,
        definition_fingerprints: Vec<String>,
    },
    RunReferences {
        authority_id: AuthorityIdV1,
        run_ids: Vec<String>,
    },
    ClockDeadlines { authority_id: AuthorityIdV1 },
    Snapshot,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationDeliveryResponseV1 {
    pub protocol_version: u32,
    pub request_id: String,
    #[serde(flatten)]
    pub payload: AutomationDeliveryResponsePayloadV1,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AutomationDeliveryResponsePayloadV1 {
    Result {
        result: Box<AutomationDeliveryResultV1>,
    },
    Refusal {
        code: String,
        #[serde(rename = "resumeAtMs", skip_serializing_if = "Option::is_none")]
        resume_at_ms: Option<i64>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AutomationDeliveryResultV1 {
    ClockDeadlines {
        authority_id: AuthorityIdV1,
        authority_present: bool,
        active_lease: bool,
        retry_deadlines: Vec<crate::RetryClockDeadlineV1>,
        deferred_at_ms: Option<i64>,
        cooldown_until_ms: Option<i64>,
    },
    RunReferences {
        authority_id: AuthorityIdV1,
        state_epoch: String,
        authority_present: bool,
        referenced_run_ids: Vec<String>,
    },
    DefinitionReferences {
        authority_id: AuthorityIdV1,
        store_id: String,
        current_revision: Option<u64>,
        current_definition_fingerprint: Option<String>,
        referenced_fingerprints: Vec<String>,
    },
    AuthorityUpserted {
        authority_id: AuthorityIdV1,
        activation_required: bool,
    },
    AuthorityActivated {
        authority_id: AuthorityIdV1,
    },
    AuthorityDisabled {
        authority_id: AuthorityIdV1,
    },
    AuthorityRetired {
        authority_id: AuthorityIdV1,
        dropped_projections: usize,
    },
    DeliveryClaimed {
        lease: DeliveryLeaseV1,
    },
    OccurrenceSkipped {
        authority_id: AuthorityIdV1,
        scheduled_for_ms: i64,
        skip_reason: String,
    },
    NoDue {
        authority_id: AuthorityIdV1,
    },
    HeartbeatAccepted {
        lease: DeliveryLeaseV1,
    },
    DeliveryCompleted {
        authority_id: AuthorityIdV1,
        delivery_id: String,
        outcome: CompletionOutcomeV1,
        retry_scheduled_for_ms: Option<i64>,
    },
    Reconciled {
        expired: usize,
        retry_expired: usize,
    },
    ProjectionAcknowledged {
        projection_id: String,
    },
    ProjectionPeeked {
        projection: Option<AuthorityProjectionEventV1>,
    },
    AuthoritySnapshot {
        authority_count: usize,
        active_delivery_id: Option<String>,
        retry_source_count: usize,
        unacked_projection_count: usize,
        clock_high_water_ms: i64,
    },
}

impl AutomationDeliveryResponseV1 {
    pub fn result(request_id: impl Into<String>, result: AutomationDeliveryResultV1) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            payload: AutomationDeliveryResponsePayloadV1::Result {
                result: Box::new(result),
            },
        }
    }

    pub fn refusal(request_id: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            payload: AutomationDeliveryResponsePayloadV1::Refusal {
                code: code.into(),
                resume_at_ms: None,
            },
        }
    }

    pub fn refusal_for(request_id: impl Into<String>, error: &AuthorityError) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            payload: AutomationDeliveryResponsePayloadV1::Refusal {
                code: error.code().into(),
                resume_at_ms: error.resume_at_ms(),
            },
        }
    }
}
