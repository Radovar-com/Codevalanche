//! Public GET /update/status only. Transfer state has its own representation.
use crate::feed;
use serde::Serialize;
use serde_json::Value;

pub(super) const AVAILABLE: &str = "update_available";
pub(super) const MANUAL: &str = "manual_check_only";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBadge {
    pub app_name: String,
    pub current_version: String,
    pub latest_version: String,
    pub current_commit: String,
    pub latest_commit: String,
    pub update_source: String,
    pub releases_url: String,
    pub available: bool,
    pub auto_update_enabled: bool,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_label: Option<String>,
}

#[derive(Serialize)]
pub struct UpdateStatusReply {
    pub ok: bool,
    pub status: UpdateBadge,
}

pub(super) fn badge(config: &super::UpdateConfig, source: &Value) -> UpdateBadge {
    let latest = source["latestVersion"]
        .as_str()
        .unwrap_or(&config.current_version);
    let latest_commit = source["latestCommit"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&config.current_commit);
    let difference = feed::compare_versions(&config.current_version, latest);
    let available = difference > 0
        || (difference == 0
            && config.current_commit != "unknown"
            && latest_commit != "unknown"
            && latest_commit != config.current_commit);
    UpdateBadge {
        app_name: source["appName"].as_str().unwrap_or(&config.app_name).to_owned(),
        current_version: config.current_version.clone(),
        latest_version: latest.to_owned(),
        current_commit: config.current_commit.clone(),
        latest_commit: latest_commit.to_owned(),
        update_source: source["updateSource"].as_str().unwrap_or("manual-release").to_owned(),
        releases_url: source["releasesUrl"].as_str().unwrap_or(&config.releases_url).to_owned(),
        available,
        auto_update_enabled: false,
        status: if available { AVAILABLE } else { MANUAL },
        download_url: source["downloadUrl"].as_str().map(str::to_owned),
        build_label: config.build_label.clone(),
    }
}
