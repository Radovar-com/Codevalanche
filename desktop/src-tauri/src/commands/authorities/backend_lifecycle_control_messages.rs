// Included by backend_lifecycle_control.rs: the closed list of messages the backend may send.
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ControlMessage {
    BrowserHandoff {
        request: crate::proxy::browser_handoff::BrowserHandoffRequest,
    },
    ListUnpublished { protocol_version: u32, generation: String, request_id: uuid::Uuid, after: Option<(String,String)> },
    SettleUnpublished { request: super::update_backend_operations::UnpublishedSettlementRequest },
    WakePromptQueue { protocol_version:u32,generation:String,wake_id:String },
    /// One run's approval, question, end or failure for the paired phones,
    /// with the copy already in the app's language. Closed field list.
    PublishRunNotification {
        protocol_version: u32, generation: String, event: String, event_id: String, run_id: String,
        workspace_id: Option<String>, conversation_id: Option<String>, approval_id: Option<String>,
        title: String, body: String,
        /// A Projects run: the app shell also shows it as a desktop notification.
        #[serde(default)]
        projects_run: bool,
    },
    PrepareTurnCustody { request: super::update::agent_turn_custody_control::PrepareRequest },
    AttachTurnCustody { request: super::update::agent_turn_custody_control::AttachRequest },
    ProveTurnCustody {generation:String,request_id:uuid::Uuid,workspace_root:std::path::PathBuf,turn_id:String,binding:super::agent_turn_custody::CustodyBinding,#[serde(default)]seal_current:bool,#[serde(default)]permit_nonce:Option<String>},
    SpawnProcess { request: super::backend_owned_process::NativeSpawnRequest },
    ProcessIo { request: super::backend_owned_process::NativeIoRequest },
    CancelProcess { request: super::backend_owned_process::NativeCancelRequest },
    SettleContained { request: super::update_backend_operations::ContainedSettlementRequest },
    SettleCurrent { request: super::update_backend_operations::ContainedSettlementRequest },
    Operation {
        request: OperationRequest,
    },
    SealPrefixCacheCutover { request: PrefixCacheQuiescenceReceipt },
    AdmitPrefixCacheWriter { request: PrefixCacheWriterAdmission },
    SettlePrefixCacheLease { request: super::update_backend_operations::PrefixCacheLeaseSettlement },
    ValidateExecution {
        protocol_version: u32,
        generation: String,
        operation_id: String,
        permit_nonce: String,
        run_id: String,
        request_sha256: String,
        validation_challenge: String,
    },
}
