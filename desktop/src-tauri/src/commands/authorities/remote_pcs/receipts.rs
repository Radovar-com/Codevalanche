//! Display receipts only. All decisions stay in the local store and bridge.
use serde::Serialize;

#[derive(Serialize)]
pub struct PcChanged {
    pub ok: bool,
}

#[derive(Serialize)]
pub struct PcForgotten {
    pub ok: bool,
    pub confirmed: bool,
}

pub type KindLabel = &'static str;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcWaitingCommand {
    pub command_id: String,
    pub kind: KindLabel,
}

#[derive(Serialize)]
pub struct PcPending {
    pub ok: bool,
    pub commands: Vec<PcWaitingCommand>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcSent {
    pub ok: bool,
    pub command_id: String,
    pub replayed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PcWriteFault {
    PcCommandRefused,
    PcCommandUnsent,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcUnsent {
    pub ok: bool,
    pub error: PcWriteFault,
    pub command_id: String,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PairedPcReach {
    WaitingForApproval {
        #[serde(skip_serializing_if = "Option::is_none")]
        match_number: Option<String>,
    },
    Connected { route: KindLabel },
    Reconnecting { lost_at: u64 },
    Offline { last_seen_at: Option<u64> },
    Removed,
    NotApproved,
    UpdateHost,
    ClockSkew,
    TurnedOffOnHost,
}

#[derive(Serialize)]
pub struct PairedPcDisplay {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub state: PairedPcReach,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load: Option<serde_json::Value>,
}

#[derive(Serialize)]
pub struct PcList {
    pub ok: bool,
    pub enabled: bool,
    pub pcs: Vec<PairedPcDisplay>,
}

#[derive(Serialize)]
pub struct PcChecked {
    pub ok: bool,
    pub pc: Option<PairedPcDisplay>,
}

#[derive(Serialize)]
pub(super) struct PcWorkspace {
    pub id: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PcRole {
    User,
    Assistant,
}

#[derive(Serialize)]
pub struct PcMessage {
    pub id: String,
    pub role: PcRole,
    pub body: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcConversation {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub messages: Vec<PcMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PcConversations {
    pub ok: bool,
    pub workspaces: Vec<PcWorkspace>,
    pub conversations: Vec<PcConversation>,
    pub read_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PcEnd {
    Finished,
    Failed,
    Cancelled,
}

pub type ApprovalCard = serde_json::Value;
pub type QuestionCard = serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcFollow {
    pub ok: bool,
    pub run_id: String,
    pub answer: String,
    pub approval: Option<ApprovalCard>,
    pub question: Option<QuestionCard>,
    pub ended: Option<PcEnd>,
}

pub type PlaceReason = &'static str;

#[derive(Serialize)]
pub enum LocalPlace {
    #[serde(rename = "thisPc")]
    Here,
}

#[derive(Serialize)]
pub enum RemotePlace {
    #[serde(rename = "otherPc")]
    There,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcLocalStart {
    pub ok: bool,
    pub ran_on: LocalPlace,
    pub reason: PlaceReason,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcRemoteStart {
    pub ok: bool,
    pub ran_on: RemotePlace,
    pub reason: PlaceReason,
    pub pc_id: String,
    pub name: String,
    pub command_id: String,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}
