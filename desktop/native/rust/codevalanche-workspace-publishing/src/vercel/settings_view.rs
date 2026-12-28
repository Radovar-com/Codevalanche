//! Public GET reply.
use serde::Serialize;

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct VercelResources {
    pub scopes: Vec<String>,
    pub projects: Vec<String>,
}

/// Where the open folder publishes. The revision only recognises the
/// destination the person reviewed; it confers no authority.
#[derive(Serialize)]
pub struct VercelLinkView {
    pub project: String,
    pub scope: String,
    pub revision: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VercelSettingsReply {
    pub ok: bool,
    pub installed: bool,
    pub encryption_available: bool,
    pub authenticated: bool,
    #[serde(flatten)]
    pub resources: VercelResources,
    pub link: Option<VercelLinkView>,
}
