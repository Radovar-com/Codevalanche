//! Public activity rows in the order used by the desktop and the retained renderer.
use codevalanche_desktop_host_domain::accounts::ApplicationLabel;
use serde::Serialize;

#[derive(Serialize)]
pub struct DisplayTarget {
    pub id: String,
    pub title: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeActivity {
    pub session_id: String,
    pub workspace_id: String,
    pub source: String,
    pub status: String,
    pub url: String,
    pub title: String,
    pub last_tool: String,
    pub app: ApplicationLabel,
    pub control_tier: String,
    pub target: Option<DisplayTarget>,
    pub action: Action,
    pub pending_decision: Pending,
    pub failure: Option<String>,
    pub started_at: Timestamp,
    pub updated_at: String,
}

type Action = serde_json::Value;
type Pending = serde_json::Value;
type Timestamp = serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserActivity {
    pub session_id: String,
    pub workspace_id: String,
    pub status: String,
    pub url: String,
    pub title: String,
    pub screenshot_path: Option<String>,
    pub last_tool: String,
    pub started_at: String,
    pub updated_at: String,
}
